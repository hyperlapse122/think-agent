#!/usr/bin/env bash
set -euo pipefail
origin=${1:?Expected Worker HTTPS origin}
origin=${origin%/}
expected=${2:?Expected release SHA}
: "${OWNER_CLIENT_SECRET:?Expected owner client secret}"
: "${TELEGRAM_BOT_TOKEN:?Expected Telegram bot token}"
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

if ! printf 'url = "https://api.telegram.org/bot%s/getWebhookInfo"\n' "$TELEGRAM_BOT_TOKEN" |
	curl -qfs --max-time 10 --config - |
	jq -e --arg webhook "$webhook" '.ok == true and .result.url == $webhook' >/dev/null; then
	echo "Telegram did not confirm the deployed webhook URL" >&2
	exit 1
fi
echo "Telegram confirmed the deployed webhook URL."

# Keep the owner credential out of curl's arguments and send it only over HTTPS.
if ! result=$(
	printf 'Authorization: Bearer %s\n' "$OWNER_CLIENT_SECRET" |
		curl -qs --proto '=https' --max-time 25 --header @- \
			--header "If-Match: \"$expected\"" -X POST -w '\n%{http_code}' "$origin/owner/smoke"
); then
	echo "Could not reach the Worker smoke probe" >&2
	exit 1
fi

status=${result##*$'\n'}
body=${result%$'\n'*}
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
