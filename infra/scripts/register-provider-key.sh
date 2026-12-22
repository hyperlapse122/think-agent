#!/usr/bin/env bash
# Tells the gateway to use the stored Anthropic key. Does nothing if it already does.
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=cloudflare-api.sh
. "$(dirname "$0")/cloudflare-api.sh"

path="accounts/$ACCOUNT_ID/ai-gateway/gateways/$GATEWAY_ID/provider_configs"
configs=$(cf_api GET "$path?per_page=100")

if jq -e '.result | any(.provider_slug == "anthropic" and .alias == "default")' <<<"$configs" >/dev/null; then
	exit 0
fi

cf_api POST "$path" '{"provider_slug":"anthropic","alias":"default","default_config":true}' >/dev/null
