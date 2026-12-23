#!/usr/bin/env bash
# Stops before staging takes over a bot that another Worker answers for.
set -euo pipefail

# The URL holds the bot token, so curl reads it from stdin.
info=$(printf 'url = "https://api.telegram.org/bot%s/getWebhookInfo"\n' "$TELEGRAM_BOT_TOKEN" | curl -sS -K -)
if ! jq -e '.ok == true' <<<"$info" >/dev/null; then
	echo "Telegram getWebhookInfo failed: $(jq -r .description <<<"$info")" >&2
	exit 1
fi
if ! jq -e --arg worker "https://$WORKER_NAME." '.result.url | . == "" or startswith($worker)' <<<"$info" >/dev/null; then
	echo "TELEGRAM_BOT_TOKEN belongs to a bot with a webhook on another Worker. Set the staging bot's token in the staging environment." >&2
	exit 1
fi
