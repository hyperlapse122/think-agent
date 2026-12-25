#!/usr/bin/env bash
set -euo pipefail

smoke="$(cd "$(dirname "$0")/../scripts" && pwd)/smoke.sh"
mock_dir=$(mktemp -d)
trap 'rm -rf "$mock_dir"' EXIT
export PATH="$mock_dir:$PATH"
export OWNER_CLIENT_SECRET=test-secret TELEGRAM_BOT_TOKEN=test-token
unset MEMORY_ENABLED ASSISTANT_MODEL ASSISTANT_FALLBACK_MODEL ASSISTANT_FALLBACK_ROUTES MODEL_PRICES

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
	[[ $* == *'--header @-'* && $* == *"--proto =https"* && $* != *'test-secret'* ]]
	if [[ $* == *'-X GET'* ]]; then
		[[ ! -s $attempts ]]
		echo get >>"$MOCK_DIR/reads"
		read_count=$(wc -l <"$MOCK_DIR/reads")
		[[ $* == *"--max-time $((35 - 2 * (read_count - 1))) "* ]]
		case ${READINESS:-ready} in
			mixed|mixed_deadline)
				if ((read_count <= 2)); then printf '\n412'; exit 0; fi
				if [[ $READINESS == mixed_deadline ]] || ((read_count == 3)); then printf '{"release":"test-sha","readiness":"skew"}\n200'; exit 0; fi
				;;
			transient) if ((read_count <= ${SKEW_READS:-1})); then printf '{"release":"test-sha","readiness":"skew"}\n200'; exit 0; fi ;;
			skew) printf '{"release":"test-sha","readiness":"skew"}\n200'; exit 0 ;;
			worker) if ((read_count == 1)); then printf '\n412'; exit 0; fi ;;
			wrong) printf '{"release":"old","readiness":"ready"}\n200'; exit 0 ;;
			extra) printf '{"release":"test-sha","readiness":"skew","error":"private detail"}\n200'; exit 0 ;;
			multiple) printf '{"release":"test-sha","readiness":"ready"}\nnull\n200'; exit 0 ;;
			transport) exit 7 ;;
			timeout) exit 28 ;;
			401|403|404|412|503|200) printf 'private detail\n%s' "$READINESS"; exit 0 ;;
		esac
		printf '{"release":"test-sha","readiness":"ready"}\n200'
		exit 0
	fi
	[[ -s $MOCK_DIR/reads ]]
	fixture=
	case $* in
		*'Accept: application/vnd.think-agent.diagnostics-smoke+json'*)
			[[ -s $transcript_attempts ]]
			checks_status=ok
			http_status=200
			status_release='Release test-sha'
			memory_status=${MOCK_MEMORY:-ok}
			fallback_status=disabled
			extra=
			case ${DIAGNOSTICS_PROBE:-ok} in
				failed) checks_status=failed; http_status=503 ;;
				stale) printf '\n412'; exit 0 ;;
				wrong-status-release) status_release='Release old' ;;
				wrong-memory) memory_status=disabled ;;
				wrong-fallback) fallback_status=ok ;;
				fallback-configured) fallback_status=ok ;;
				fallback-unavailable) fallback_status=failed; checks_status=failed; http_status=503 ;;
				extra-fields) extra=',"detail":"private detail"' ;;
			esac
			printf '{"release":"test-sha","statusRelease":"%s","checks":{"diagnostics":"%s","memory":"%s","fallback":"%s"}%s}\n%s' \
				"$status_release" "$checks_status" "$memory_status" "$fallback_status" "$extra" "$http_status"
			exit 0
			;;
		*'Accept: application/vnd.think-agent.checkpoints-smoke+json'*)
			fixture=checkpoints
			verdict=${CHECKPOINT_PROBE:-ok}
			[[ -s $attempts ]]
			;;
		*'Accept: application/vnd.think-agent.conversations-smoke+json'*)
			fixture=conversations
			verdict=${CONVERSATIONS_PROBE:-ok}
			[[ $(cat "$GITHUB_STEP_SUMMARY") == *'Diagnostics smoke:'* ]]
			;;
		*'Accept: application/vnd.think-agent.approvals-smoke+json'*)
			fixture=approvals
			verdict=${APPROVALS_PROBE:-ok}
			[[ -s $conversation_attempts ]]
			;;
		*'Accept: application/vnd.think-agent.mcp-grants-smoke+json'*)
			fixture=mcp-grants
			verdict=${MCP_GRANTS_PROBE:-ok}
			[[ -s $approval_attempts ]]
			;;
		*'Accept: application/vnd.think-agent.events-smoke+json'*)
			fixture=events
			verdict=${EVENTS_PROBE:-ok}
			[[ -s $mcp_grant_attempts ]]
			;;
		*'Accept: application/vnd.think-agent.skills-smoke+json'*)
			fixture=skills
			verdict=${SKILLS_PROBE:-ok}
			[[ -s $MOCK_DIR/events-attempts ]]
			;;
		*'Accept: application/vnd.think-agent.models-smoke+json'*)
			fixture=models
			verdict=${MODELS_PROBE:-ok}
			[[ -s $MOCK_DIR/skills-attempts ]]
			;;
		*'Accept: application/vnd.think-agent.documents-smoke+json'*)
			fixture=documents
			verdict=${DOCUMENTS_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Model settings smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.text-attachments-smoke+json'*)
			fixture=text-attachments
			verdict=${TEXT_ATTACHMENTS_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Office document smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.web-policy-smoke+json'*)
			fixture=web-policy
			verdict=${WEB_POLICY_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Text attachment smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.goals-smoke+json'*)
			fixture=goals
			verdict=${GOALS_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Web policy smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.monitor-history-smoke+json'*)
			fixture=monitor-history
			verdict=${MONITOR_HISTORY_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Goal controls smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.delivery-safety-smoke+json'*)
			fixture=delivery-safety
			verdict=${DELIVERY_SAFETY_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Monitor history smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.command-routing-smoke+json'*)
			fixture=command-routing
			verdict=${COMMAND_ROUTING_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Delivery safety smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.report-proposal-smoke+json'*)
			fixture=report-proposal
			verdict=${REPORT_PROPOSAL_PROBE:-ok}
			[[ $* == *'-X POST'* ]]
			[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == 'Command routing smoke: '* ]]
			;;
		*'Accept: application/vnd.think-agent.transcript-smoke+json'*)
			fixture=transcript
			verdict=${TRANSCRIPT_PROBE:-ok}
			[[ -s $checkpoint_attempts ]]
			;;
	esac
	if [[ -n $fixture ]]; then
		echo "$fixture" >>"$MOCK_DIR/$fixture-attempts"
		if [[ $verdict == transient ]]; then
			if [[ $(wc -l <"$MOCK_DIR/$fixture-attempts") == 1 ]]; then
				printf '\n412'
				exit 0
			fi
			verdict=ok
		fi
		case $verdict in
			auth) printf 'private detail\n401' ;;
			nonempty) printf 'private detail\n412' ;;
			binary) printf '\0\n412' ;;
			malformed) printf '\n412 private detail' ;;
			ok) printf '{"release":"test-sha","checks":{"%s":"ok"}}\n200' "$fixture" ;;
			failed) printf '{"release":"test-sha","checks":{"%s":"failed"}}\n503' "$fixture" ;;
			staged) printf '{"release":"test-sha","checks":{"events":"failed"},"stage":"replay"}\n503' ;;
			event-*) printf '{"release":"test-sha","checks":{"events":"failed"},"stage":"%s"}\n503' "${verdict#event-}" ;;
			private-stage) printf '{"release":"test-sha","checks":{"events":"failed"},"stage":"private detail"}\n503' ;;
			checkpoint-*) printf '{"release":"test-sha","checks":{"checkpoints":"failed"},"stage":"%s"}\n503' "${verdict#checkpoint-}" ;;
			check-pass) printf '{"release":"test-sha","checks":{"checkpoints":"ok"},"stage":"diff"}\n200' ;;
			approval-staged) printf '{"release":"test-sha","checks":{"approvals":"failed"},"stage":"park"}\n503' ;;
			approval-edit-staged) printf '{"release":"test-sha","checks":{"approvals":"failed"},"stage":"edit-receipt"}\n503' ;;
			approval-check-staged) printf '{"release":"test-sha","checks":{"approvals":"failed"},"stage":"edit-check-revoked"}\n503' ;;
			approval-private) printf '{"release":"test-sha","checks":{"approvals":"failed"},"stage":"private detail"}\n503' ;;
			approval-pass) printf '{"release":"test-sha","checks":{"approvals":"ok"},"stage":"park"}\n200' ;;
			models-*) printf '{"release":"test-sha","checks":{"models":"failed"},"stage":"%s"}\n503' "${verdict#models-}" ;;
			transcript-staged) printf '{"release":"test-sha","checks":{"transcript":"failed"},"stage":"korean"}\n503' ;;
			transcript-usage) printf '{"release":"test-sha","checks":{"transcript":"failed"},"stage":"usage"}\n503' ;;
			invalid-stage) printf '{"release":"test-sha","checks":{"transcript":"failed"},"stage":"private detail"}\n503' ;;
			stage-on-pass) printf '{"release":"test-sha","checks":{"transcript":"ok"},"stage":"korean"}\n200' ;;
			stale) printf '\n412' ;;
			missing-verdict) printf '{"release":"test-sha","checks":{}}\n200' ;;
			wrong-release) printf '{"release":"old","checks":{"%s":"ok"}}\n200' "$fixture" ;;
			unexpected-status) printf '{"release":"test-sha","checks":{"%s":"ok"}}\n503' "$fixture" ;;
			false-pass) printf '{"release":"test-sha","checks":{"%s":"failed"}}\n200' "$fixture" ;;
			extra-fields) printf '{"release":"test-sha","checks":{"%s":"ok"},"error":"private detail"}\n200' "$fixture" ;;
			extra-document) printf '{"release":"test-sha","checks":{"%s":"ok"}}\nnull\n200' "$fixture" ;;
			invalid) printf 'private detail\n200' ;;
			timeout) exit 28 ;;
			*) exit 92 ;;
		esac
		exit 0
	fi
	echo probe >>"$attempts"
	release=test-sha
	case ${PROBE:-ok} in
	transient)
		if [[ $(wc -l <"$attempts") == 1 ]]; then
			printf '\n412'
			exit 0
		fi
		;;
	stale) printf '\n412'; exit 0 ;;
	auth) printf '\n401'; exit 0 ;;
	unexpected) printf 'unknown\n412'; exit 0 ;;
	nul) printf '\0\n412'; exit 0 ;;
	mixed) printf '\0private detail\0\n412'; exit 0 ;;
	timeout) exit 28 ;;
	wrong-release) release=old ;;
	provider-error) printf '{"release":"test-sha","checks":{"memory":"ok","gateway":"failed","search":"ok"}}\n503'; exit 0 ;;
	esac
	printf '{"release":"%s","checks":{"memory":"%s","gateway":"ok","search":"ok"}}\n200' "$release" "${MOCK_MEMORY:-ok}"
	;;
*)
	exit 91
	;;
esac
MOCK
chmod +x "$mock_dir/curl"
cat >"$mock_dir/clock" <<'MOCK'
unset SECONDS
SECONDS=0
sleep() {
	SECONDS=$((SECONDS + $1))
}
MOCK
export attempts="$mock_dir/attempts"
export MOCK_DIR="$mock_dir"
export checkpoint_attempts="$mock_dir/checkpoints-attempts"
export transcript_attempts="$mock_dir/transcript-attempts"
export conversation_attempts="$mock_dir/conversations-attempts"
export approval_attempts="$mock_dir/approvals-attempts"
export mcp_grant_attempts="$mock_dir/mcp-grants-attempts"
export GITHUB_STEP_SUMMARY="$mock_dir/step-summary"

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
	: >"$MOCK_DIR/reads"
	: >"$attempts"
	: >"$checkpoint_attempts"
	: >"$transcript_attempts"
	: >"$conversation_attempts"
	: >"$approval_attempts"
	: >"$mcp_grant_attempts"
	: >"$MOCK_DIR/events-attempts"
	: >"$MOCK_DIR/skills-attempts"
	: >"$MOCK_DIR/models-attempts"
	: >"$MOCK_DIR/documents-attempts"
	: >"$MOCK_DIR/text-attachments-attempts"
	: >"$MOCK_DIR/web-policy-attempts"
	: >"$MOCK_DIR/goals-attempts"
	: >"$MOCK_DIR/monitor-history-attempts"
	: >"$MOCK_DIR/delivery-safety-attempts"
	: >"$MOCK_DIR/command-routing-attempts"
	: >"$MOCK_DIR/report-proposal-attempts"
	: >"$GITHUB_STEP_SUMMARY"
	BASH_ENV="$mock_dir/clock" WEBHOOK_INFO=$1 bash "$smoke" "$origin" test-sha
}

expect_success() {
	local label=$1 output expected_transcripts=${3:-1}
	if ! output=$(run_smoke "$2" 2>&1); then
		echo "$label should pass" >&2
		exit 1
	fi
	[[ $output == *'Primary search: ok.'* && $output != *'private detail'* && $output != *test-secret* ]]
	local stats=${EXPECTED_READINESS:-"elapsed=0s attempts=1 worker_skew=0 object_skew=0"}
	if [[ $output != *"Smoke object readiness verified ($stats)"* ]]; then
		echo "$label should report $stats" >&2
		exit 1
	fi
	local evidence='{"release":"test-sha","checks":{"checkpoints":"ok"}}'
	if [[ $output != *"Checkpoint smoke: $evidence"* ]]; then
		echo "$label should record a release-matched checkpoint pass" >&2
		exit 1
	fi
	local transcript='{"release":"test-sha","checks":{"transcript":"ok"}}'
	if [[ $output != *"Transcript smoke: $transcript"* ]]; then
		echo "$label should record a release-matched transcript pass" >&2
		exit 1
	fi
	local diagnostics='{"release":"test-sha","checks":{"diagnostics":"ok"}}'
	if [[ $output != *"Diagnostics smoke: $diagnostics"* ]]; then
		echo "$label should record a release-matched diagnostics pass" >&2
		exit 1
	fi
	local conversations='{"release":"test-sha","checks":{"conversations":"ok"}}'
	if [[ $output != *"Conversations smoke: $conversations"* ]]; then
		echo "$label should record a release-matched conversations pass" >&2
		exit 1
	fi
	local approvals='{"release":"test-sha","checks":{"approvals":"ok"}}'
	if [[ $output != *"Approval smoke: $approvals"* ]]; then
		echo "$label should record a release-matched approval pass" >&2
		exit 1
	fi
	local grants='{"release":"test-sha","checks":{"mcp-grants":"ok"}}'
	if [[ $output != *"MCP grant smoke: $grants"* ]]; then
		echo "$label should record a release-matched MCP grant pass" >&2
		exit 1
	fi
	local events='{"release":"test-sha","checks":{"events":"ok"}}'
	if [[ $output != *"Event smoke: $events"* ]]; then
		echo "$label should record a release-matched event pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/events-attempts") == 1 ]]
	local skills='{"release":"test-sha","checks":{"skills":"ok"}}'
	if [[ $output != *"Skills smoke: $skills"* ]]; then
		echo "$label should record a release-matched skills pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/skills-attempts") == 1 ]]
	local models='{"release":"test-sha","checks":{"models":"ok"}}'
	if [[ $output != *"Model settings smoke: $models"* ]]; then
		echo "$label should record a release-matched model settings pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/models-attempts") == 1 ]]
	local documents='{"release":"test-sha","checks":{"documents":"ok"}}'
	if [[ $output != *"Office document smoke: $documents"* ]]; then
		echo "$label should record a release-matched Office document pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/documents-attempts") == 1 ]]
	local text_attachments='{"release":"test-sha","checks":{"text-attachments":"ok"}}'
	if [[ $output != *"Text attachment smoke: $text_attachments"* ]]; then
		echo "$label should record a release-matched text attachment pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/text-attachments-attempts") == 1 ]]
	local web_policy='{"release":"test-sha","checks":{"web-policy":"ok"}}'
	if [[ $output != *"Web policy smoke: $web_policy"* ]]; then
		echo "$label should record a release-matched web policy pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/web-policy-attempts") == "${EXPECTED_WEB_POLICY_ATTEMPTS:-1}" ]]
	local goals='{"release":"test-sha","checks":{"goals":"ok"}}'
	if [[ $output != *"Goal controls smoke: $goals"* ]]; then
		echo "$label should record a release-matched goal controls pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/goals-attempts") == 1 ]]
	local monitor_history='{"release":"test-sha","checks":{"monitor-history":"ok"}}'
	if [[ $output != *"Monitor history smoke: $monitor_history"* ]]; then
		echo "$label should record a release-matched monitor history pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/monitor-history-attempts") == "${EXPECTED_MONITOR_HISTORY_ATTEMPTS:-1}" ]]
	local delivery_safety='{"release":"test-sha","checks":{"delivery-safety":"ok"}}'
	if [[ $output != *"Delivery safety smoke: $delivery_safety"* ]]; then
		echo "$label should record a release-matched delivery safety pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/delivery-safety-attempts") == "${EXPECTED_DELIVERY_SAFETY_ATTEMPTS:-1}" ]]
	local command_routing='{"release":"test-sha","checks":{"command-routing":"ok"}}'
	if [[ $output != *"Command routing smoke: $command_routing"* ]]; then
		echo "$label should record a release-matched command routing pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/command-routing-attempts") == "${EXPECTED_COMMAND_ROUTING_ATTEMPTS:-1}" ]]
	local report_proposal='{"release":"test-sha","checks":{"report-proposal":"ok"}}'
	if [[ $output != *"Report proposal smoke: $report_proposal"* ]]; then
		echo "$label should record a release-matched report proposal pass" >&2
		exit 1
	fi
	[[ $(wc -l <"$MOCK_DIR/report-proposal-attempts") == "${EXPECTED_REPORT_PROPOSAL_ATTEMPTS:-1}" ]]
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "Checkpoint smoke: \`$evidence\`"$'\n'"Transcript smoke: \`$transcript\`"$'\n'"Diagnostics smoke: \`$diagnostics\`"$'\n'"Conversations smoke: \`$conversations\`"$'\n'"Approval smoke: \`$approvals\`"$'\n'"MCP grant smoke: \`$grants\`"$'\n'"Event smoke: \`$events\`"$'\n'"Skills smoke: \`$skills\`"$'\n'"Model settings smoke: \`$models\`"$'\n'"Office document smoke: \`$documents\`"$'\n'"Text attachment smoke: \`$text_attachments\`"$'\n'"Web policy smoke: \`$web_policy\`"$'\n'"Goal controls smoke: \`$goals\`"$'\n'"Monitor history smoke: \`$monitor_history\`"$'\n'"Delivery safety smoke: \`$delivery_safety\`"$'\n'"Command routing smoke: \`$command_routing\`"$'\n'"Report proposal smoke: \`$report_proposal\`" ]]
	[[ $(wc -l <"$mcp_grant_attempts") == 1 ]]
	[[ $(wc -l <"$checkpoint_attempts") == 1 && $(wc -l <"$transcript_attempts") == "$expected_transcripts" ]]
	[[ $(wc -l <"$conversation_attempts") == 1 && $(wc -l <"$approval_attempts") == 1 ]]
}

expect_failure() {
	local label=$1 output
	if output=$(run_smoke "$2" 2>&1); then
		echo "$label should fail" >&2
		exit 1
	fi
	[[ $output == *"$3"* && $output != *'private detail'* && $output != *test-secret* ]]
}

expect_fixture_attempts() {
	local count=1
	if [[ $1 == stale ]]; then count=3; fi
	[[ $(wc -l <"$2") == "$count" ]]
}

expect_success 'Healthy webhook' "$(webhook_info 0)"
expect_success 'Queue without delivery errors' "$(webhook_info 10)"
expect_success 'Recently recovered delivery' "$(webhook_info 0 "$now")"
expect_success 'Backlog with a historical error' "$(webhook_info 10 "$((now - 3600))")"
expect_failure 'Active delivery failure' "$(webhook_info 10 "$now")" 'Telegram reports a recent webhook delivery error with pending updates'
expect_failure 'Wrong webhook URL' "$(webhook_info 0 | jq '.result.url = "https://stale.test"')" 'Telegram did not confirm the deployed webhook URL'
MOCK_MEMORY=disabled expect_failure 'Missing required memory binding' "$(webhook_info 0)" 'Worker dependency verification failed'
MEMORY_ENABLED=false MOCK_MEMORY=disabled expect_success 'Explicitly disabled memory' "$(webhook_info 0)"
healthy=$(webhook_info 0)
READINESS=transient EXPECTED_READINESS='elapsed=2s attempts=2 worker_skew=0 object_skew=1' expect_success 'Object skew' "$healthy"
[[ $(wc -l <"$MOCK_DIR/reads") == 2 && $(wc -l <"$attempts") == 1 ]]
READINESS=worker EXPECTED_READINESS='elapsed=2s attempts=2 worker_skew=1 object_skew=0' expect_success 'Worker skew' "$healthy"
[[ $(wc -l <"$MOCK_DIR/reads") == 2 && $(wc -l <"$attempts") == 1 ]]
READINESS=mixed EXPECTED_READINESS='elapsed=6s attempts=4 worker_skew=2 object_skew=1' expect_success 'Mixed skew' "$healthy"
[[ $(wc -l <"$MOCK_DIR/reads") == 4 && $(wc -l <"$attempts") == 1 ]]
READINESS=transient SKEW_READS=17 EXPECTED_READINESS='elapsed=34s attempts=18 worker_skew=0 object_skew=17' expect_success 'Ready on the last poll' "$healthy"
[[ $(wc -l <"$MOCK_DIR/reads") == 18 && $(wc -l <"$attempts") == 1 ]]
for state in wrong extra multiple timeout transport 401 403 404 412 503 200 skew mixed_deadline; do
	count=1
	elapsed=0
	worker_skew=0
	object_skew=0
	case $state in
		skew) reason=skew_deadline; count=18; elapsed=34; object_skew=18 ;;
		mixed_deadline) reason=skew_deadline; count=18; elapsed=34; worker_skew=2; object_skew=16 ;;
		timeout|transport) reason=transport ;;
		401|403) reason=auth ;;
		404) reason=http ;;
		503) reason=unavailable ;;
		*) reason=malformed ;;
	esac
	READINESS=$state expect_failure "$state" "$healthy" \
		"Smoke object readiness verification failed (reason=$reason elapsed=${elapsed}s attempts=$count worker_skew=$worker_skew object_skew=$object_skew)"
	[[ $(wc -l <"$MOCK_DIR/reads") == "$count" ]]
	[[ ! -s $attempts && ! -s $checkpoint_attempts && ! -s $GITHUB_STEP_SUMMARY ]]
done
PROBE=transient expect_success 'Release propagation' "$healthy"
[[ $(wc -l <"$attempts") == 2 ]]
PROBE=stale expect_failure 'Persistent release mismatch' "$healthy" 'HTTP 412'
[[ $(wc -l <"$attempts") == 6 ]]
for probe in auth unexpected nul mixed timeout wrong-release provider-error; do
	PROBE=$probe expect_failure "$probe" "$healthy" 'Worker'
	[[ $(wc -l <"$attempts") == 1 ]]
	[[ ! -s $checkpoint_attempts && ! -s $transcript_attempts && ! -s $GITHUB_STEP_SUMMARY ]]
done
TRANSCRIPT_PROBE=transient expect_success 'Transcript release propagation' "$healthy" 2
[[ $(wc -l <"$attempts") == 1 ]]
failure_evidence='{"release":"test-sha","checks":{"checkpoints":"failed"}}'
CHECKPOINT_PROBE=failed expect_failure 'Checkpoint restore failed' "$healthy" "Checkpoint smoke: $failure_evidence"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "Checkpoint smoke: \`$failure_evidence\`" && ! -s $transcript_attempts ]]
for stage in release reset alarm setup create edit diff undo inverse cleanup rpc; do
	staged_failure="{\"release\":\"test-sha\",\"checks\":{\"checkpoints\":\"failed\"},\"stage\":\"$stage\"}"
	CHECKPOINT_PROBE=checkpoint-$stage expect_failure "$stage" "$healthy" "Checkpoint smoke: $staged_failure"
	[[ $(wc -l <"$checkpoint_attempts") == 1 && ! -s $transcript_attempts ]]
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "Checkpoint smoke: \`$staged_failure\`" ]]
done
for probe in checkpoint-private check-pass stale wrong-release unexpected-status false-pass extra-fields extra-document invalid timeout; do
	CHECKPOINT_PROBE=$probe expect_failure "$probe" "$healthy" 'Checkpoint smoke'
	[[ $(wc -l <"$attempts") == 1 ]]
	expect_fixture_attempts "$probe" "$checkpoint_attempts"
	[[ ! -s $GITHUB_STEP_SUMMARY && ! -s $transcript_attempts ]]
done
checkpoint_evidence='{"release":"test-sha","checks":{"checkpoints":"ok"}}'
checkpoint_summary="Checkpoint smoke: \`$checkpoint_evidence\`"
transcript_failure='{"release":"test-sha","checks":{"transcript":"failed"}}'
TRANSCRIPT_PROBE=failed expect_failure 'Transcript match failed' "$healthy" "Transcript smoke: $transcript_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$checkpoint_summary"$'\n'"Transcript smoke: \`$transcript_failure\`" ]]
staged_failure='{"release":"test-sha","checks":{"transcript":"failed"},"stage":"korean"}'
TRANSCRIPT_PROBE=transcript-staged expect_failure 'Transcript stage' "$healthy" "Transcript smoke: $staged_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$checkpoint_summary"$'\n'"Transcript smoke: \`$staged_failure\`" ]]
[[ $(wc -l <"$transcript_attempts") == 1 ]]
usage_failure='{"release":"test-sha","checks":{"transcript":"failed"},"stage":"usage"}'
TRANSCRIPT_PROBE=transcript-usage expect_failure 'Mixed usage stage' "$healthy" "Transcript smoke: $usage_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$checkpoint_summary"$'\n'"Transcript smoke: \`$usage_failure\`" ]]
[[ $(wc -l <"$transcript_attempts") == 1 ]]
for probe in invalid-stage stage-on-pass stale wrong-release unexpected-status false-pass extra-fields extra-document invalid timeout; do
	TRANSCRIPT_PROBE=$probe expect_failure "$probe" "$healthy" 'Transcript smoke'
	expect_fixture_attempts "$probe" "$transcript_attempts"
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$checkpoint_summary" ]]
done
TRANSCRIPT_PROBE=stale expect_failure 'Persistent transcript mismatch' "$healthy" 'HTTP 412'
[[ $(wc -l <"$transcript_attempts") == 3 ]]
for probe in auth nonempty binary malformed; do
	case $probe in
		auth) message='unexpected HTTP status (HTTP 401)' ;;
		nonempty|binary) message='unexpected HTTP status (HTTP 412)' ;;
		malformed) message='invalid HTTP status' ;;
	esac
	TRANSCRIPT_PROBE=$probe expect_failure "$probe" "$healthy" "Transcript smoke received an $message"
	[[ $(wc -l <"$transcript_attempts") == 1 ]]
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$checkpoint_summary" ]]
done
ASSISTANT_FALLBACK_MODEL=@cf/test/fallback DIAGNOSTICS_PROBE=fallback-configured expect_success 'Configured fallback' "$healthy"
ordered_routes='[{"provider":"anthropic","id":"claude-test-fallback","tools":true},{"provider":"workers-ai","id":"@cf/test/ordered","tools":false}]'
ordered_prices='{"claude-test-fallback":{"input":1,"cached":1,"output":1},"@cf/test/ordered":{"input":1,"cached":1,"output":1}}'
ASSISTANT_FALLBACK_ROUTES=$ordered_routes MODEL_PRICES=$ordered_prices DIAGNOSTICS_PROBE=fallback-configured \
	expect_success 'Ordered mixed fallbacks' "$healthy"
ASSISTANT_FALLBACK_ROUTES='[]' ASSISTANT_FALLBACK_MODEL=@cf/test/legacy \
	expect_success 'Explicit empty routes disable the legacy check' "$healthy"
ASSISTANT_FALLBACK_ROUTES='[{"provider":"anthropic","id":"claude-sonnet-5-6","tools":true}]' \
	MODEL_PRICES='{"claude-sonnet-5-6":{"input":1,"cached":1,"output":1}}' \
	expect_success 'The default primary is excluded' "$healthy"
ASSISTANT_MODEL=claude-test-fallback ASSISTANT_FALLBACK_ROUTES=$ordered_routes MODEL_PRICES=$ordered_prices \
	DIAGNOSTICS_PROBE=fallback-configured expect_success 'Only the configured primary is excluded' "$healthy"
ASSISTANT_FALLBACK_ROUTES=$ordered_routes MODEL_PRICES=$ordered_prices \
	expect_failure 'Worker disabled a configured fallback' "$healthy" 'Diagnostics smoke received an invalid release or response'
ASSISTANT_FALLBACK_ROUTES=$ordered_routes MODEL_PRICES=$ordered_prices DIAGNOSTICS_PROBE=fallback-unavailable \
	expect_failure 'Worker could not reach configured fallback metadata' "$healthy" 'Diagnostics smoke: {"release":"test-sha","checks":{"diagnostics":"failed"}}'
for invalid in 'private detail' 'null' '{}' '[{"provider":"private detail","id":"claude-test-fallback","tools":true}]'; do
	ASSISTANT_FALLBACK_ROUTES=$invalid MODEL_PRICES=$ordered_prices \
		expect_failure 'Malformed ordered fallback config' "$healthy" 'Invalid deployment fallback configuration'
done
ASSISTANT_FALLBACK_ROUTES=$ordered_routes MODEL_PRICES='{}' \
	expect_failure 'Ordered fallback without prices' "$healthy" 'Invalid deployment fallback configuration'
DIAGNOSTICS_PROBE=failed expect_failure 'Diagnostics failed' "$healthy" 'Diagnostics smoke: {"release":"test-sha","checks":{"diagnostics":"failed"}}'
for probe in stale wrong-status-release wrong-memory wrong-fallback extra-fields; do
	DIAGNOSTICS_PROBE=$probe expect_failure "$probe" "$healthy" 'Diagnostics smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'Diagnostics smoke'* ]]
done
conversation_failure='{"release":"test-sha","checks":{"conversations":"failed"}}'
CONVERSATIONS_PROBE=failed expect_failure 'Conversation isolation failed' "$healthy" "Conversations smoke: $conversation_failure"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Conversations smoke: \`$conversation_failure\`" ]]
for probe in stale wrong-release unexpected-status false-pass extra-fields extra-document invalid timeout; do
	CONVERSATIONS_PROBE=$probe expect_failure "$probe" "$healthy" 'Conversations smoke'
	expect_fixture_attempts "$probe" "$conversation_attempts"
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'Conversations smoke'* ]]
done
approval_failure='{"release":"test-sha","checks":{"approvals":"failed"}}'
APPROVALS_PROBE=failed expect_failure 'Approval lifecycle failed' "$healthy" "Approval smoke: $approval_failure"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Approval smoke: \`$approval_failure\`" ]]
staged_failure='{"release":"test-sha","checks":{"approvals":"failed"},"stage":"park"}'
APPROVALS_PROBE=approval-staged expect_failure 'Approval parking failed' "$healthy" "Approval smoke: $staged_failure"
expect_fixture_attempts approval-staged "$approval_attempts"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Approval smoke: \`$staged_failure\`" ]]
edit_failure='{"release":"test-sha","checks":{"approvals":"failed"},"stage":"edit-receipt"}'
APPROVALS_PROBE=approval-edit-staged expect_failure 'Delegated edit receipt failed' "$healthy" "Approval smoke: $edit_failure"
expect_fixture_attempts approval-edit-staged "$approval_attempts"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Approval smoke: \`$edit_failure\`" ]]

check_failure='{"release":"test-sha","checks":{"approvals":"failed"},"stage":"edit-check-revoked"}'
APPROVALS_PROBE=approval-check-staged expect_failure 'Delegated check revocation failed' "$healthy" "Approval smoke: $check_failure"
expect_fixture_attempts approval-check-staged "$approval_attempts"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Approval smoke: \`$check_failure\`" ]]
for probe in approval-private approval-pass stale wrong-release unexpected-status false-pass extra-fields extra-document invalid timeout; do
	APPROVALS_PROBE=$probe expect_failure "$probe" "$healthy" 'Approval smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'Approval smoke'* ]]
done

grant_failure='{"release":"test-sha","checks":{"mcp-grants":"failed"}}'
MCP_GRANTS_PROBE=failed expect_failure 'MCP grant policy failed' "$healthy" "MCP grant smoke: $grant_failure"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "MCP grant smoke: \`$grant_failure\`" ]]
for probe in stale wrong-release unexpected-status false-pass extra-fields extra-document invalid timeout; do
	MCP_GRANTS_PROBE=$probe expect_failure "$probe" "$healthy" 'MCP grant smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'MCP grant smoke'* ]]
done
event_failure='{"release":"test-sha","checks":{"events":"failed"}}'
EVENTS_PROBE=failed expect_failure 'Event admission failed' "$healthy" "Event smoke: $event_failure"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Event smoke: \`$event_failure\`" ]]
staged_failure='{"release":"test-sha","checks":{"events":"failed"},"stage":"replay"}'
EVENTS_PROBE=staged expect_failure 'Event replay failed' "$healthy" "Event smoke: $staged_failure"
[[ $(wc -l <"$MOCK_DIR/events-attempts") == 1 ]]
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Event smoke: \`$staged_failure\`" ]]
for stage in delivery-rollback delivery-replay delivery-recovery delivery-uncertain; do
	staged_failure="{\"release\":\"test-sha\",\"checks\":{\"events\":\"failed\"},\"stage\":\"$stage\"}"
	EVENTS_PROBE=event-$stage expect_failure "Event $stage failed" "$healthy" "Event smoke: $staged_failure"
	[[ $(wc -l <"$MOCK_DIR/events-attempts") == 1 ]]
	[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Event smoke: \`$staged_failure\`" ]]
done
for probe in private-stage stale wrong-release unexpected-status false-pass extra-fields extra-document invalid timeout; do
	EVENTS_PROBE=$probe expect_failure "$probe" "$healthy" 'Event smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'Event smoke'* ]]
done
skills_failure='{"release":"test-sha","checks":{"skills":"failed"}}'
SKILLS_PROBE=failed expect_failure 'Skills lifecycle failed' "$healthy" "Skills smoke: $skills_failure"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Skills smoke: \`$skills_failure\`" ]]
for probe in stale wrong-release unexpected-status extra-fields timeout; do
	SKILLS_PROBE=$probe expect_failure "$probe" "$healthy" 'Skills smoke'
	expect_fixture_attempts "$probe" "$MOCK_DIR/skills-attempts"
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'Skills smoke'* ]]
done
for stage in catalog report-routing; do
	models_failure='{"release":"test-sha","checks":{"models":"failed"},"stage":"'"$stage"'"}'
	MODELS_PROBE=models-$stage expect_failure "Model smoke failure at $stage" "$healthy" "Model settings smoke: $models_failure"
	[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Model settings smoke: \`$models_failure\`" ]]
	[[ $(wc -l <"$MOCK_DIR/models-attempts") == 1 ]]
	[[ ! -s $MOCK_DIR/documents-attempts ]]
done
for probe in failed 'models-private detail' wrong-release false-pass extra-fields timeout; do
	MODELS_PROBE=$probe expect_failure "$probe" "$healthy" 'Model settings smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'Model settings smoke'* ]]
	[[ $(wc -l <"$MOCK_DIR/models-attempts") == 1 ]]
	[[ ! -s $MOCK_DIR/documents-attempts ]]
done
models_pass='{"release":"test-sha","checks":{"models":"ok"}}'
documents_failure='{"release":"test-sha","checks":{"documents":"failed"}}'
DOCUMENTS_PROBE=failed expect_failure 'Office extraction failed' "$healthy" "Office document smoke: $documents_failure"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Office document smoke: \`$documents_failure\`" ]]
expect_fixture_attempts failed "$MOCK_DIR/documents-attempts"
for probe in wrong-release false-pass unexpected-status extra-fields extra-document invalid; do
	DOCUMENTS_PROBE=$probe expect_failure "Office document $probe" "$healthy" 'Office document smoke received an invalid release or response'
	[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Model settings smoke: \`$models_pass\`" ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/documents-attempts"
done
text_attachment_failure='{"release":"test-sha","checks":{"text-attachments":"failed"}}'
TEXT_ATTACHMENTS_PROBE=failed expect_failure 'Paged text attachment failed' "$healthy" "Text attachment smoke: $text_attachment_failure"
[[ $(tail -n 1 "$GITHUB_STEP_SUMMARY") == "Text attachment smoke: \`$text_attachment_failure\`" ]]
for probe in wrong-release false-pass unexpected-status extra-fields extra-document invalid stale timeout; do
	TEXT_ATTACHMENTS_PROBE=$probe expect_failure "Text attachment $probe" "$healthy" 'Text attachment smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") != *'Text attachment smoke'* ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/text-attachments-attempts"
done
WEB_POLICY_PROBE=transient EXPECTED_WEB_POLICY_ATTEMPTS=2 expect_success 'Web policy release propagation' "$healthy"
summary=$(cat "$GITHUB_STEP_SUMMARY")
routing_summary=${summary%$'\n'*}
delivery_summary=${routing_summary%$'\n'*}
monitor_summary=${delivery_summary%$'\n'*}
goal_summary=${monitor_summary%$'\n'*}
web_policy_summary=${goal_summary%$'\n'*}
prior_summaries=${web_policy_summary%$'\n'*}
web_policy_failure='{"release":"test-sha","checks":{"web-policy":"failed"}}'
WEB_POLICY_PROBE=failed expect_failure 'Web policy isolated check failed' "$healthy" "Web policy smoke: $web_policy_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$prior_summaries"$'\n'"Web policy smoke: \`$web_policy_failure\`" ]]
expect_fixture_attempts failed "$MOCK_DIR/web-policy-attempts"
for probe in wrong-release false-pass unexpected-status extra-fields extra-document invalid stale auth nonempty malformed timeout; do
	case $probe in
		stale) message='release mismatch (HTTP 412)' ;;
		auth) message='received an unexpected HTTP status (HTTP 401)' ;;
		nonempty) message='received an unexpected HTTP status (HTTP 412)' ;;
		malformed) message='received an invalid HTTP status' ;;
		timeout) message='could not reach the Worker' ;;
		*) message='received an invalid release or response' ;;
	esac
	WEB_POLICY_PROBE=$probe expect_failure "Web policy $probe" "$healthy" "Web policy smoke $message"
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$prior_summaries" ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/web-policy-attempts"
done
goal_failure='{"release":"test-sha","checks":{"goals":"failed"}}'
GOALS_PROBE=failed expect_failure 'Goal controls check failed' "$healthy" "Goal controls smoke: $goal_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$web_policy_summary"$'\n'"Goal controls smoke: \`$goal_failure\`" ]]
expect_fixture_attempts failed "$MOCK_DIR/goals-attempts"
for probe in wrong-release missing-verdict false-pass unexpected-status extra-fields extra-document invalid stale auth timeout; do
	GOALS_PROBE=$probe expect_failure "Goal controls $probe" "$healthy" 'Goal controls smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$web_policy_summary" ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/goals-attempts"
done
MONITOR_HISTORY_PROBE=transient EXPECTED_MONITOR_HISTORY_ATTEMPTS=2 expect_success 'Monitor history release propagation' "$healthy"
monitor_failure='{"release":"test-sha","checks":{"monitor-history":"failed"}}'
MONITOR_HISTORY_PROBE=failed expect_failure 'Monitor history check failed' "$healthy" "Monitor history smoke: $monitor_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$goal_summary"$'\n'"Monitor history smoke: \`$monitor_failure\`" ]]
expect_fixture_attempts failed "$MOCK_DIR/monitor-history-attempts"
for probe in wrong-release false-pass unexpected-status extra-fields extra-document invalid stale auth nonempty timeout; do
	MONITOR_HISTORY_PROBE=$probe expect_failure "Monitor history $probe" "$healthy" 'Monitor history smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$goal_summary" ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/monitor-history-attempts"
done
DELIVERY_SAFETY_PROBE=transient EXPECTED_DELIVERY_SAFETY_ATTEMPTS=2 expect_success 'Delivery safety release propagation' "$healthy"
delivery_failure='{"release":"test-sha","checks":{"delivery-safety":"failed"}}'
DELIVERY_SAFETY_PROBE=failed expect_failure 'Delivery safety check failed' "$healthy" "Delivery safety smoke: $delivery_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$monitor_summary"$'\n'"Delivery safety smoke: \`$delivery_failure\`" ]]
expect_fixture_attempts failed "$MOCK_DIR/delivery-safety-attempts"
for probe in wrong-release missing-verdict false-pass unexpected-status extra-fields extra-document invalid stale auth nonempty timeout; do
	DELIVERY_SAFETY_PROBE=$probe expect_failure "Delivery safety $probe" "$healthy" 'Delivery safety smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$monitor_summary" ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/delivery-safety-attempts"
done
COMMAND_ROUTING_PROBE=transient EXPECTED_COMMAND_ROUTING_ATTEMPTS=2 expect_success 'Command routing release propagation' "$healthy"
routing_failure='{"release":"test-sha","checks":{"command-routing":"failed"}}'
COMMAND_ROUTING_PROBE=failed expect_failure 'Command routing check failed' "$healthy" "Command routing smoke: $routing_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$delivery_summary"$'\n'"Command routing smoke: \`$routing_failure\`" ]]
expect_fixture_attempts failed "$MOCK_DIR/command-routing-attempts"
for probe in wrong-release missing-verdict false-pass unexpected-status extra-fields extra-document invalid stale auth nonempty timeout; do
	COMMAND_ROUTING_PROBE=$probe expect_failure "Command routing $probe" "$healthy" 'Command routing smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$delivery_summary" ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/command-routing-attempts"
done
REPORT_PROPOSAL_PROBE=transient EXPECTED_REPORT_PROPOSAL_ATTEMPTS=2 expect_success 'Report proposal release propagation' "$healthy"
report_proposal_failure='{"release":"test-sha","checks":{"report-proposal":"failed"}}'
REPORT_PROPOSAL_PROBE=failed expect_failure 'Report proposal check failed' "$healthy" "Report proposal smoke: $report_proposal_failure"
[[ $(cat "$GITHUB_STEP_SUMMARY") == "$routing_summary"$'\n'"Report proposal smoke: \`$report_proposal_failure\`" ]]
expect_fixture_attempts failed "$MOCK_DIR/report-proposal-attempts"
for probe in wrong-release missing-verdict false-pass unexpected-status extra-fields extra-document invalid stale auth nonempty timeout; do
	REPORT_PROPOSAL_PROBE=$probe expect_failure "Report proposal $probe" "$healthy" 'Report proposal smoke'
	[[ $(cat "$GITHUB_STEP_SUMMARY") == "$routing_summary" ]]
	expect_fixture_attempts "$probe" "$MOCK_DIR/report-proposal-attempts"
done
echo 'Deploy smoke checks passed.'
