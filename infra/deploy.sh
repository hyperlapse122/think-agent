#!/usr/bin/env bash
# Builds the Worker and runs Terraform with the state in R2.
set -euo pipefail

usage="Usage: deploy.sh <plan|apply> [terraform args]"
command=${1:?$usage}
shift
if [[ $command != plan && $command != apply ]]; then
	echo "$usage" >&2
	exit 2
fi

infra=$(cd "$(dirname "$0")" && pwd)
if [[ -f $infra/.env ]]; then
	set -a
	# shellcheck source=/dev/null
	. "$infra/.env"
	set +a
fi

required=(CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN ANTHROPIC_API_KEY EXA_API_KEY TELEGRAM_BOT_TOKEN TELEGRAM_OWNER_ID)
if [[ $command == apply && ${GITHUB_ACTIONS-} == true ]]; then
	required+=(OWNER_CLIENT_SECRET)
fi
# Voice messages need ElevenLabs.
if [[ ${TELEGRAM_OWNER_MEDIA-} == true ]]; then
	required+=(ELEVENLABS_API_KEY)
fi
missing=()
for name in "${required[@]}"; do
	[[ -n ${!name-} ]] || missing+=("$name")
done
if ((${#missing[@]})); then
	echo "Missing in the environment or infra/.env: ${missing[*]}" >&2
	exit 1
fi
export CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN
export TF_VAR_account_id=$CLOUDFLARE_ACCOUNT_ID
export TF_VAR_anthropic_api_key=$ANTHROPIC_API_KEY
export TF_VAR_exa_api_key=$EXA_API_KEY
export TF_VAR_elevenlabs_api_key=${ELEVENLABS_API_KEY:-}
export TF_VAR_telegram_bot_token=$TELEGRAM_BOT_TOKEN
export TF_VAR_owner_event_secret=${OWNER_EVENT_SECRET:-}
export TF_VAR_owner_client_secret=${OWNER_CLIENT_SECRET:-}
export TF_VAR_mcp_oauth_clients=${MCP_OAUTH_CLIENTS:-}
export TF_VAR_telegram_owner_id=$TELEGRAM_OWNER_ID

# shellcheck source-path=SCRIPTDIR source=scripts/cloudflare-api.sh
. "$infra/scripts/cloudflare-api.sh"
account=accounts/$CLOUDFLARE_ACCOUNT_ID

# Keeps a derived value out of the GitHub Actions log.
mask() {
	if [[ -n ${GITHUB_ACTIONS-} ]]; then
		echo "::add-mask::$1"
	fi
}

# R2's S3 credentials are the token's ID and the SHA-256 of its value.
# Account tokens and user tokens are verified at different paths.
token=$(cf_api GET "$account/tokens/verify" 2>/dev/null || cf_api GET user/tokens/verify)
AWS_ACCESS_KEY_ID=$(jq -er .result.id <<<"$token")
if command -v sha256sum >/dev/null; then
	digest=$(printf %s "$CLOUDFLARE_API_TOKEN" | sha256sum)
else
	digest=$(printf %s "$CLOUDFLARE_API_TOKEN" | shasum -a 256)
fi
AWS_SECRET_ACCESS_KEY=${digest%% *}
mask "$AWS_ACCESS_KEY_ID"
mask "$AWS_SECRET_ACCESS_KEY"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
export AWS_ENDPOINT_URL_S3=https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com
unset AWS_SESSION_TOKEN AWS_PROFILE

bucket=${TF_STATE_BUCKET:-think-agent-tfstate}
response=$(cf_request GET "$account/r2/buckets/$bucket")
case ${response##*$'\n'} in
200) ;;
404) cf_api POST "$account/r2/buckets" "$(jq -n --arg name "$bucket" '{$name}')" >/dev/null ;;
*)
	echo "Cannot check the state bucket: ${response%$'\n'*}" >&2
	exit 1
	;;
esac

# An empty value counts as unset, and stops apps/agent/.env, the file for `pnpm dev`, from filling it in.
export WORKER_NAME=${WORKER_NAME-} AI_GATEWAY_ID=${AI_GATEWAY_ID-}
export PUBLIC_HOSTNAME=${PUBLIC_HOSTNAME-}
export ASSISTANT_MODEL=${ASSISTANT_MODEL-} ASSISTANT_EFFORT=${ASSISTANT_EFFORT-}
export ASSISTANT_FALLBACK_MODEL=${ASSISTANT_FALLBACK_MODEL-}
export ASSISTANT_FALLBACK_TOOLS=${ASSISTANT_FALLBACK_TOOLS-}
export ASSISTANT_FALLBACK_ROUTES=${ASSISTANT_FALLBACK_ROUTES-}
export ASSISTANT_MAX_OUTPUT_TOKENS=${ASSISTANT_MAX_OUTPUT_TOKENS-}
export MEMORY_ENABLED=${MEMORY_ENABLED-} SECOND_BRAIN_WORKER=${SECOND_BRAIN_WORKER-}
export TELEGRAM_OWNER_MEDIA=${TELEGRAM_OWNER_MEDIA-}
export TRANSCRIPTION_MODEL=${TRANSCRIPTION_MODEL-} SPEECH_MODEL=${SPEECH_MODEL-} SPEECH_VOICE=${SPEECH_VOICE-}
export SECOND_BRAIN_CONTEXT_WORKSPACE=${SECOND_BRAIN_CONTEXT_WORKSPACE-}
export OWNER_TIME_ZONE=${OWNER_TIME_ZONE-} OWNER_QUIET_HOURS=${OWNER_QUIET_HOURS-}
export CONVERSATION_RETENTION_DAYS=${CONVERSATION_RETENTION_DAYS-}
export RUN_TOKEN_BUDGET=${RUN_TOKEN_BUDGET-} DAILY_TOKEN_BUDGET=${DAILY_TOKEN_BUDGET-}
export SKILL_REVIEW_TOKEN_BUDGET=${SKILL_REVIEW_TOKEN_BUDGET-}
export WEB_SEARCH_FALLBACK=${WEB_SEARCH_FALLBACK-}
export MODEL_PRICES=${MODEL_PRICES-}
(cd "$infra/../apps/agent" && pnpm build)

terraform -chdir="$infra/terraform" init -input=false -reconfigure -backend-config="bucket=$bucket"

if [[ -n ${GITHUB_ACTIONS-} ]]; then
	# Terraform prints the account's email address and workers.dev subdomain, and the log can be public.
	terraform -chdir="$infra/terraform" "$command" -input=false "$@" 2>&1 |
		sed -E -e 's/[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}/[email]/g' \
			-e 's/\.[[:alnum:]-]+\.workers\.dev/.[subdomain].workers.dev/g'
else
	terraform -chdir="$infra/terraform" "$command" "$@"
fi

if [[ $command == apply && ${GITHUB_ACTIONS-} == true ]]; then
	origin=$(terraform -chdir="$infra/terraform" output -raw worker_origin)
	"$infra/scripts/smoke.sh" "$origin" "$GITHUB_SHA"
fi
