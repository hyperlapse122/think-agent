#!/usr/bin/env bash
set -euo pipefail

commands=$(dirname "$0")/../../apps/agent/src/commands.json

# The URL holds the bot token, so curl reads it from stdin, not from its arguments.
response=$(
	printf 'url = "https://api.telegram.org/bot%s/setMyCommands"\n' "$TELEGRAM_BOT_TOKEN" |
		curl -sS -K - \
			--data-urlencode "commands@$commands" \
			--data-urlencode 'scope={"type":"all_private_chats"}'
)

if ! jq -e '.ok == true' <<<"$response" >/dev/null; then
	echo "Telegram setMyCommands failed: $(jq -r .description <<<"$response")" >&2
	exit 1
fi
