#!/usr/bin/env bash
set -euo pipefail
origin=${1:?Expected Worker HTTPS origin}
origin=${origin%/}
expected=${2:?Expected release SHA}
: "${OWNER_CLIENT_SECRET:?Expected owner client secret}"
: "${TELEGRAM_BOT_TOKEN:?Expected Telegram bot token}"

fallback=disabled
if [[ -n ${ASSISTANT_FALLBACK_ROUTES-} ]]; then
	if ! fallback=$(
		cd "$(dirname "${BASH_SOURCE[0]}")/../../apps/agent" &&
			node --input-type=module <<'NODE'
import { readSettings } from "./settings.ts";
import { deploymentDiagnosticFallbacks } from "./src/fallback-routes.ts";

const routes = deploymentDiagnosticFallbacks(readSettings(process.env));
console.log(routes.length > 0 ? "ok" : "disabled");
NODE
	) 2>/dev/null; then
		echo "Invalid deployment fallback configuration" >&2
		exit 1
	fi
elif [[ -n ${ASSISTANT_FALLBACK_MODEL-} ]]; then
	fallback=ok
fi

webhook="$origin/messengers/telegram/webhook"
deadline=$((SECONDS + 90))
until curl -qfs --max-time 5 "$origin/healthz" |
	jq -e --arg sha "$expected" '. == {release: $sha}' >/dev/null &&
	[[ $(curl -qs --max-time 5 -o /dev/null -w '%{http_code}' -X POST "$webhook") == 401 ]]; do
	if ((SECONDS >= deadline)); then
		echo "Worker release or webhook verification failed" >&2
		exit 1
	fi
	sleep 2
done
echo "Worker release $expected verified. Unauthenticated webhook rejected."

# Telegram keeps the last error after delivery recovers. Require a recent error and a backlog.
recent_error_cutoff=$(($(date +%s) - 300))
if ! telegram=$(
	printf 'url = "https://api.telegram.org/bot%s/getWebhookInfo"\n' "$TELEGRAM_BOT_TOKEN" |
		curl -qfs --max-time 10 --config - |
		jq -er --arg webhook "$webhook" --argjson cutoff "$recent_error_cutoff" '
			select(.ok == true and .result.url == $webhook) | .result
			| select((.pending_update_count | type) == "number"
				and ((.last_error_date // 0) | type) == "number")
			| if .pending_update_count > 0 and (.last_error_date // 0) >= $cutoff
				then "delivery-error" else "ok" end
		' 2>/dev/null
); then
	echo "Telegram did not confirm the deployed webhook URL" >&2
	exit 1
fi
if [[ $telegram == delivery-error ]]; then
	echo "Telegram reports a recent webhook delivery error with pending updates" >&2
	exit 1
fi
echo "Telegram confirmed the deployed webhook URL."

check_readiness() {
	local start=$SECONDS attempt=0 remaining result readiness reason=skew_deadline
	local deadline=$((start + 35)) worker_skew=0 object_skew=0 stats
	while true; do
		remaining=$((deadline - SECONDS))
		((remaining > 0)) || break
		((attempt += 1))
		if ! result=$(
			printf 'Authorization: Bearer %s\n' "$OWNER_CLIENT_SECRET" |
				curl -qs --proto '=https' --max-time "$remaining" --header @- \
					--header "If-Match: \"$expected\"" -X GET -w '\n%{http_code}' "$origin/owner/smoke" |
				tr '\000' '\001'
		); then
			reason=transport
			break
		fi
		((SECONDS < deadline)) || { reason=deadline; break; }
		case $result in
			$'\n412') ((worker_skew += 1)) ;;
			*$'\n200')
				if ! readiness=$(jq -ers --arg sha "$expected" '
					select(length == 1) | .[0]
					| select(. == {release: $sha, readiness: "ready"} or . == {release: $sha, readiness: "skew"})
					| .readiness
				' <<<"${result%$'\n'*}" 2>/dev/null); then
					reason=malformed
					break
				fi
				if [[ $readiness == ready ]]; then
					if ((SECONDS < deadline)); then reason=ready; else reason=deadline; fi
					break
				fi
				((object_skew += 1))
				;;
			*$'\n401'|*$'\n403') reason=auth; break ;;
			*$'\n503') reason=unavailable; break ;;
			*$'\n412') reason=malformed; break ;;
			*) reason=http; break ;;
		esac
		((SECONDS + 2 < deadline)) || break
		sleep 2
	done
	stats="elapsed=$((SECONDS - start))s attempts=$attempt worker_skew=$worker_skew object_skew=$object_skew"
	if [[ $reason == ready ]]; then
		echo "Smoke object readiness verified ($stats)"
		return 0
	fi
	echo "Smoke object readiness verification failed (reason=$reason $stats)" >&2
	return 1
}

check_readiness

# Only the empty If-Match rejection precedes all dependency calls.
deadline=$((SECONDS + 35))
for attempt in {1..6}; do
	remaining=$((deadline - SECONDS))
	if ((remaining <= 0)); then
		echo "Worker release mismatch (HTTP 412)" >&2
		exit 1
	fi
	if ((remaining > 25)); then
		remaining=25
	fi
	# Keep the owner credential out of curl's arguments and send it only over HTTPS.
	if ! result=$(
		printf 'Authorization: Bearer %s\n' "$OWNER_CLIENT_SECRET" |
			curl -qs --proto '=https' --max-time "$remaining" --header @- \
				--header "If-Match: \"$expected\"" -X POST -w '\n%{http_code}' "$origin/owner/smoke" |
			tr '\000' '\001'
	); then
		echo "Could not reach the Worker smoke probe" >&2
		exit 1
	fi

	status=${result##*$'\n'}
	body=${result%$'\n'*}
	if [[ $status != 412 || -n $body ]]; then
		break
	fi
	if ((attempt == 6 || SECONDS + 2 >= deadline)); then
		echo "Worker release mismatch (HTTP 412)" >&2
		exit 1
	fi
	sleep 2
done

if ! jq -er --arg sha "$expected" '
	select(.release == $sha) | .checks
	| select((.memory == "ok" or .memory == "disabled" or .memory == "failed")
		and (.gateway == "ok" or .gateway == "failed")
		and (.search == "ok" or .search == "failed"))
	| "Memory: \(.memory). Primary model gateway: \(.gateway). Primary search: \(.search)."
' <<<"$body" 2>/dev/null; then
	echo "Invalid Worker smoke response (HTTP $status)" >&2
	exit 1
fi

memory=ok
if [[ ${MEMORY_ENABLED-} == false ]]; then
	memory=disabled
fi
if [[ $status != 200 ]] || ! jq -e --arg memory "$memory" \
	'.checks == {memory: $memory, gateway: "ok", search: "ok"}' <<<"$body" >/dev/null; then
	echo "Worker dependency verification failed" >&2
	exit 1
fi

check_fixture() {
	local fixture=$1 label=$2 result verdict evidence
	local deadline=$((SECONDS + 35)) attempt remaining status
	for attempt in {1..3}; do
		remaining=$((deadline - SECONDS))
		if ((remaining <= 0)); then
			echo "$label release mismatch (HTTP 412)" >&2
			return 1
		fi
		# Bash drops NUL bytes, which could make a nonempty rejection look empty.
		if ! result=$(
			printf 'Authorization: Bearer %s\n' "$OWNER_CLIENT_SECRET" |
				curl -qs --proto '=https' --max-time "$remaining" --header @- \
					--header "If-Match: \"$expected\"" \
					--header "Accept: application/vnd.think-agent.$fixture-smoke+json" \
					-X POST -w '\n%{http_code}' "$origin/owner/smoke" |
				tr '\000' '\001'
		); then
			echo "$label could not reach the Worker" >&2
			return 1
		fi
		if [[ $result != $'\n412' ]]; then
			break
		fi
		if ((attempt == 3 || SECONDS + 1 >= deadline)); then
			echo "$label release mismatch (HTTP 412)" >&2
			return 1
		fi
		sleep 1
	done

	status=${result##*$'\n'}
	case $status in
		200) verdict=ok ;;
		503) verdict=failed ;;
		[1-5][0-9][0-9]) echo "$label received an unexpected HTTP status (HTTP $status)" >&2; return 1 ;;
		*) echo "$label received an invalid HTTP status" >&2; return 1 ;;
	esac

	if ! evidence=$(jq -ces --arg release "$expected" --arg fixture "$fixture" --arg verdict "$verdict" \
		--arg memory "$memory" --arg fallback "$fallback" '
		select(length == 1) | .[0]
		| if $fixture == "diagnostics" then
			.checks.memory as $actualMemory | .checks.fallback as $actualFallback
			| select(
				($actualMemory == $memory or ($verdict == "failed" and $memory == "ok" and $actualMemory == "failed"))
				and ($actualFallback == $fallback or ($verdict == "failed" and $fallback == "ok" and $actualFallback == "failed"))
				and . == {
					release: $release,
					statusRelease: ("Release " + $release[:12]),
					checks: {diagnostics: $verdict, memory: $actualMemory, fallback: $actualFallback}
				}
			)
			| {release, checks: {diagnostics: .checks.diagnostics}}
		else . end
		| {release: $release, checks: {($fixture): $verdict}} as $expected
		| if $fixture == "events" and $verdict == "failed" and has("stage") then
			.stage as $stage
			| select(["release","rpc","storage","setup","authorization","replay","rejection",
				"capacity","acknowledgement","overflow","delivery-rollback","delivery-replay",
				"delivery-recovery","delivery-uncertain","cleanup"] | any(. == $stage))
			| select(. == {release: $release, checks: {events: "failed"}, stage: $stage})
		elif $fixture == "models" and $verdict == "failed" then
			.stage as $stage
			| select(["release","storage","catalog","primary","fallback","effort","reopen","stale-reset","reset","report-routing","cleanup","rpc"] | any(. == $stage))
			| select(. == ($expected + {stage: $stage}))
		elif $fixture == "checkpoints" and $verdict == "failed" and has("stage") then
			.stage as $stage
			| select(["release","reset","alarm","setup","create","edit","diff","undo","inverse","cleanup","rpc"] | any(. == $stage))
			| select(. == ($expected + {stage: $stage}))
		elif $fixture == "approvals" and $verdict == "failed" and has("stage") then
			.stage as $stage
			| select(["release","identity","alarm","reset","setup","submit","park","notice","queue",
				"authorization","expired","approved","rejected","decision","apply","settle","effects","replay",
				"edit-setup","edit-review","edit-rejected","edit-binding","edit-revoked","edit-competing",
				"edit-receipt","edit-research","edit-check","edit-check-replay","edit-check-revoked",
				"edit-report","edit-replay",
				"cleanup","rpc"] | any(. == $stage))
			| select(. == ($expected + {stage: $stage}))
		elif $fixture == "transcript" and $verdict == "failed" and has("stage") then
			.stage as $stage
			| select(["release", "reset", "alarm", "sessions", "append", "english", "korean", "absent", "usage", "cleanup", "rpc"] | any(. == $stage))
			| select(. == ($expected + {stage: $stage}))
		else select(. == $expected) end
	' <<<"${result%$'\n'*}" 2>/dev/null); then
		echo "$label received an invalid release or response (HTTP $status)" >&2
		return 1
	fi

	printf '%s: %s\n' "$label" "$evidence"
	if [[ -n ${GITHUB_STEP_SUMMARY-} ]]; then
		printf "%s: \`%s\`\n" "$label" "$evidence" >>"$GITHUB_STEP_SUMMARY"
	fi
	[[ $verdict == ok ]]
}

check_fixture checkpoints 'Checkpoint smoke'
check_fixture transcript 'Transcript smoke'
check_fixture diagnostics 'Diagnostics smoke'
check_fixture conversations 'Conversations smoke'
check_fixture approvals 'Approval smoke'
check_fixture mcp-grants 'MCP grant smoke'
check_fixture events 'Event smoke'
check_fixture skills 'Skills smoke'
check_fixture models 'Model settings smoke'
check_fixture documents 'Office document smoke'
check_fixture text-attachments 'Text attachment smoke'
check_fixture web-policy 'Web policy smoke'
check_fixture goals 'Goal controls smoke'
check_fixture monitor-history 'Monitor history smoke'
check_fixture delivery-safety 'Delivery safety smoke'
check_fixture command-routing 'Command routing smoke'
check_fixture report-proposal 'Report proposal smoke'
