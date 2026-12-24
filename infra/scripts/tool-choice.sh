#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
trap 'rm -f "$log"' EXIT
status=0
NO_COLOR=1 TOOL_CHOICE_LIVE=1 pnpm --filter @h82/agent run test \
  test/tool-choice.test.ts test/memory-recall.test.ts test/memory-correction.test.ts \
  test/skill-use.test.ts test/release-delegation.test.ts --silent=false >"$log" 2>&1 || status=$?
printf 'Tool choice test exit %s\n' "$status" >&2

# Only the allowlisted JSON and fixed diagnostics may leave the private log.
if ! rows=$(sed -n 's/^Tool choice evidence //p' "$log" | jq -s --arg release "$GITHUB_SHA" -f infra/scripts/tool-choice.jq 2>/dev/null); then
  echo 'Tool choice evidence could not be parsed' >&2
  echo '[]'
  exit 1
fi
printf '%s\n' "$rows"
if [[ $rows == '[]' ]]; then
  if grep -q '^Tool choice evidence ' "$log"; then
    echo 'No evidence matched the release and schema' >&2
  elif grep -q 'Tool choice evidence ' "$log"; then
    echo 'Unexpected prefix on evidence lines' >&2
  elif grep -q 'takes the expected path for' "$log"; then
    echo 'Scenarios ran without evidence' >&2
  elif grep -q 'RUN  v' "$log"; then
    echo 'Test runner started without reporting scenarios' >&2
  else
    echo 'Test runner startup not observed' >&2
  fi
  exit 1
fi
exit "$status"
