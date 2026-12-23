#!/usr/bin/env bash
set -euo pipefail

# A new custom domain answers only once its DNS record and certificate exist.
health=${WEBHOOK_URL%/messengers/telegram/webhook}/healthz
deadline=$((SECONDS + 300))
until [[ $(curl -qs --max-time 5 -o /dev/null -w '%{http_code}' "$health") == 200 ]]; do
	if ((SECONDS >= deadline)); then
		echo "The Worker's /healthz didn't answer 200 within 300 seconds, so the Telegram webhook is not set. A new domain needs time for DNS and its certificate. Deploy again." >&2
		exit 1
	fi
	sleep 2
done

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
