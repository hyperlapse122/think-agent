#!/usr/bin/env bash
set -euo pipefail

infra=$(cd "$(dirname "$0")/.." && pwd)
mock=$(mktemp -d)
trap 'rm -rf "$mock"' EXIT
export PATH="$mock:$PATH"
export GITHUB_SHA=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
export GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch GITHUB_RUN_ATTEMPT=1
export OWNER_CLIENT_SECRET=owner-test
export CALLS="$mock/calls" GITHUB_STEP_SUMMARY="$mock/summary"
export STATUS=200 RESPONSE
RESPONSE=$(jq -nc --arg release "$GITHUB_SHA" '{
	release: $release, verdict: "passed",
	usage: {model: "@cf/zai-org/glm-5.3", input: 30, cached: 0, output: 100, costUsd: 0.0013},
	status: {tokens: 130, costUsd: "$0.0013"}, budgetDenied: {primary: 0, fallback: 0},
	answer: "private data"
}')
cat >"$mock/curl" <<'CURL'
#!/usr/bin/env bash
set -euo pipefail
output=${24}
expected=(
	--disable --silent --proto '=https' --noproxy '*' --retry 0 --max-redirs 0
	--connect-timeout 5 --max-time 35 --max-filesize 4096
	--request POST --header @- --header "If-Match: \"$GITHUB_SHA\""
	--output "$output" --write-out '%{http_code}'
	'https://think.h82.dev/owner/fallback-canary'
)
[[ $# == "${#expected[@]}" ]]
for arg in "${expected[@]}"; do
	[[ $1 == "$arg" ]]
	shift
done
read -r auth
[[ $auth == "Authorization: Bearer $OWNER_CLIENT_SECRET" ]]
printf '.\n' >> "$CALLS"
printf '%s' "$RESPONSE" > "$output"
printf '%s' "$STATUS"
CURL
chmod +x "$mock/curl"

check_failure() {
	local before=$1 expected=$2
	shift 2
	local output
	if output=$("$@" bash "$infra/scripts/fallback-canary.sh" 2>&1); then
		echo "Expected canary failure" >&2
		exit 1
	fi
	[[ $output == "$expected" ]]
	[[ $(wc -l <"$CALLS") == "$before" ]]
}

evidence=$(bash "$infra/scripts/fallback-canary.sh")
[[ $evidence != *private* && $(cat "$GITHUB_STEP_SUMMARY") != *private* ]]
jq -e '.verdict == "passed" and (.status.tokens == 130)' <<<"$evidence" >/dev/null
[[ $(wc -l <"$CALLS") == 1 ]]

check_failure 1 "Invalid canary invocation or missing owner credential." env GITHUB_REF=refs/heads/feature
check_failure 1 "Invalid canary invocation or missing owner credential." env GITHUB_RUN_ATTEMPT=2
check_failure 1 "Invalid canary invocation or missing owner credential." env GITHUB_EVENT_NAME=push
check_failure 1 "Invalid canary invocation or missing owner credential." env OWNER_CLIENT_SECRET=
check_failure 1 "Invalid canary invocation or missing owner credential." env GITHUB_SHA="${GITHUB_SHA%?}"
check_failure 1 "Invalid canary invocation or missing owner credential." env GITHUB_SHA="${GITHUB_SHA^^}"
check_failure 2 "Canary failed with HTTP 307." env STATUS=307
check_failure 3 "Canary failed with HTTP 412." env STATUS=412
check_failure 4 "Invalid canary evidence. Treat the invocation as consumed." env RESPONSE="private invalid evidence"
check_failure 5 "Invalid canary evidence. Treat the invocation as consumed." env RESPONSE="$(jq -c '.status.tokens = 33' <<<"$RESPONSE")"
