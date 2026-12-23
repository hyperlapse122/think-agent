#!/usr/bin/env bash
set -euo pipefail

smoke="$(cd "$(dirname "$0")/../scripts" && pwd)/smoke.sh"
mock_dir=$(mktemp -d)
trap 'rm -rf "$mock_dir"' EXIT
export PATH="$mock_dir:$PATH"
export OWNER_CLIENT_SECRET=test-secret TELEGRAM_BOT_TOKEN=test-token
unset MEMORY_ENABLED

cat >"$mock_dir/curl" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
*/healthz)
	printf '{"release":"test-sha"}\n'
	;;
*/messengers/telegram/webhook)
	printf 401
	;;
*--config*)
	IFS= read -r config
	[[ $config == 'url = "https://api.telegram.org/bottest-token/getWebhookInfo"' ]]
	printf '%s\n' "$WEBHOOK_INFO"
	;;
*/owner/smoke)
	IFS= read -r authorization
	[[ $authorization == 'Authorization: Bearer test-secret' && $* == *'If-Match: "test-sha"'* ]]
	printf '{"release":"test-sha","checks":{"memory":"%s","gateway":"ok","search":"ok"}}\n200' "${MOCK_MEMORY:-ok}"
	;;
*)
	exit 91
	;;
esac
MOCK
chmod +x "$mock_dir/curl"

origin=https://worker.test
url="$origin/messengers/telegram/webhook"
now=$(date +%s)

webhook_info() {
	jq -nc --arg url "$url" --argjson pending "$1" --argjson error_date "${2:-null}" '
		{ok: true, result: {url: $url, pending_update_count: $pending}}
		| if $error_date == null then . else .result += {
			last_error_date: $error_date, last_error_message: "private detail: 401 Unauthorized"
		} end'
}

run_smoke() {
	WEBHOOK_INFO=$1 bash "$smoke" "$origin" test-sha
}

expect_success() {
	local label=$1 output
	if ! output=$(run_smoke "$2" 2>&1); then
		echo "$label should pass" >&2
		exit 1
	fi
	[[ $output == *'Primary search: ok.'* && $output != *'private detail'* ]]
}

expect_failure() {
	local label=$1 output
	if output=$(run_smoke "$2" 2>&1); then
		echo "$label should fail" >&2
		exit 1
	fi
	[[ $output == *"$3"* && $output != *'private detail'* ]]
}

expect_success 'Healthy webhook' "$(webhook_info 0)"
expect_success 'Queue without delivery errors' "$(webhook_info 10)"
expect_success 'Recently recovered delivery' "$(webhook_info 0 "$now")"
expect_success 'Backlog with a historical error' "$(webhook_info 10 "$((now - 3600))")"
expect_failure 'Active delivery failure' "$(webhook_info 10 "$now")" 'Telegram reports a recent webhook delivery error with pending updates'
expect_failure 'Wrong webhook URL' "$(webhook_info 0 | jq '.result.url = "https://stale.test"')" 'Telegram did not confirm the deployed webhook URL'
MOCK_MEMORY=disabled expect_failure 'Missing required memory binding' "$(webhook_info 0)" 'Worker dependency verification failed'
MEMORY_ENABLED=false MOCK_MEMORY=disabled expect_success 'Explicitly disabled memory' "$(webhook_info 0)"
echo 'Deploy smoke checks passed.'
