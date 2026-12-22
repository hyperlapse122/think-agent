#!/usr/bin/env bash
set -euo pipefail
origin=${1%/}
expected=${2:?Expected release SHA}
deadline=$((SECONDS + 90))
while (( SECONDS < deadline )); do
	if curl -qfs --max-time 5 "$origin/healthz" |
		jq -e --arg sha "$expected" '. == {release: $sha}' >/dev/null &&
		[[ $(curl -qs --max-time 5 -o /dev/null -w '%{http_code}' -X POST "$origin/messengers/telegram/webhook") == 401 ]]; then
		echo "Worker release $expected verified. Unauthenticated webhook rejected."
		exit 0
	fi
	sleep 2
done
echo "Worker release or webhook verification failed" >&2
exit 1
