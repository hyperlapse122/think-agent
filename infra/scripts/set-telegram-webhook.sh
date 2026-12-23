#!/usr/bin/env bash
set -euo pipefail

# The URL holds the bot token, so curl reads it all from stdin, not from its arguments.
response=$(
	printf '%s\n' \
		"url = \"https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook\"" \
		"data-urlencode = \"url=$WEBHOOK_URL\"" \
		"data-urlencode = \"secret_token=$WEBHOOK_SECRET\"" \
		'data-urlencode = "allowed_updates=[\"message\",\"callback_query\"]"' |
		curl -sS -K -
)

if ! jq -e '.ok == true' <<<"$response" >/dev/null; then
	echo "Telegram setWebhook failed: $(jq -r .description <<<"$response")" >&2
	exit 1
fi
