#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 0 || ${GITHUB_REF-} != refs/heads/main || ${GITHUB_EVENT_NAME-} != workflow_dispatch ||
	${GITHUB_RUN_ATTEMPT-} != 1 || ! ${GITHUB_SHA-} =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ||
	! ${OWNER_CLIENT_SECRET-} =~ ^[[:graph:]]+$ ]]; then
	echo "Invalid canary invocation or missing owner credential." >&2
	exit 1
fi

body=$(mktemp)
trap 'rm -f "$body"' EXIT

if ! status=$(printf 'Authorization: Bearer %s\n' "$OWNER_CLIENT_SECRET" |
	curl --disable --silent --proto '=https' --noproxy '*' --retry 0 --max-redirs 0 \
		--connect-timeout 5 --max-time 35 --max-filesize 4096 \
		--request POST --header @- --header "If-Match: \"$GITHUB_SHA\"" \
		--output "$body" --write-out '%{http_code}' \
		'https://think.h82.dev/owner/fallback-canary'); then
	echo "Canary transport failed. Treat the invocation as consumed." >&2
	exit 1
fi

if [[ $status != 200 ]]; then
	[[ $status =~ ^[1-5][0-9]{2}$ ]] || status=unknown
	echo "Canary failed with HTTP $status." >&2
	exit 1
fi

if ! evidence=$(jq -ces --arg sha "$GITHUB_SHA" '
	def count: type == "number" and . == floor and . >= 0 and . < 9007199254740991;
	select(length == 1) | .[0]
	| select(.release == $sha and .verdict == "passed")
	| select(.usage.model | test("^@cf/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$"))
	| select(.usage.input | count and . > 0)
	| select(.usage.cached | count)
	| select(.usage.output | count and . > 0)
	| select(.usage.output <= (if .usage.model == "@cf/zai-org/glm-5.3" then 512 else 64 end))
	| select(.usage.cached <= .usage.input)
	| select(.usage.costUsd | type == "number" and . >= 0)
	| select(.status.tokens == (.usage.input + .usage.output))
	| select(.status.costUsd | test("^\\$[0-9]+\\.[0-9]{4}$"))
	| select(.budgetDenied == {primary: 0, fallback: 0})
	| {release, verdict, usage: (.usage | {model, input, cached, output, costUsd}),
		status: (.status | {tokens, costUsd}), budgetDenied}
' "$body" 2>/dev/null); then
	echo "Invalid canary evidence. Treat the invocation as consumed." >&2
	exit 1
fi
printf '%s\n' "$evidence"
if [[ -n ${GITHUB_STEP_SUMMARY-} ]]; then
	printf '%s\n\n%s\n%s\n%s\n' '### Workers AI fallback canary' '```json' "$evidence" '```' >> "$GITHUB_STEP_SUMMARY"
fi
