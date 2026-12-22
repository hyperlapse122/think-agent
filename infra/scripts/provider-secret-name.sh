#!/usr/bin/env bash
# Terraform external data source: prints the Secrets Store name that the gateway reads a provider's key from.
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=cloudflare-api.sh
. "$(dirname "$0")/cloudflare-api.sh"

query=$(cat)
account_id=$(jq -r .account_id <<<"$query")
gateway=$(jq -r .gateway <<<"$query")
provider=$(jq -r .provider <<<"$query")

cf_api GET "accounts/$account_id/ai-gateway/gateways/$gateway" | jq --arg provider "$provider" '.result | {
	name: (if .secret_name_format == "internal_id"
		then "cf-aig-\(.internal_id)-\($provider)-default"
		else "\(.id)_\($provider)_default"
		end)
}'
