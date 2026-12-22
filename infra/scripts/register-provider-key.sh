#!/usr/bin/env bash
# Tells the gateway to use the stored key of PROVIDER, a provider slug. Does nothing if it already does.
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=cloudflare-api.sh
. "$(dirname "$0")/cloudflare-api.sh"

path="accounts/$ACCOUNT_ID/ai-gateway/gateways/$GATEWAY_ID/provider_configs"
configs=$(cf_api GET "$path?per_page=100")

if jq -e --arg provider "$PROVIDER" '.result | any(.provider_slug == $provider and .alias == "default")' <<<"$configs" >/dev/null; then
	exit 0
fi

body=$(jq -cn --arg provider "$PROVIDER" '{provider_slug: $provider, alias: "default", default_config: true}')
cf_api POST "$path" "$body" >/dev/null
