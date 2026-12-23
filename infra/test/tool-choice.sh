#!/usr/bin/env bash
set -euo pipefail

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 1 and
  .[0].assertion == "transport" and
  .[0].provider == [{stage:"budget", http:200, counted:6001}] and
  (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"page-1", "verdict":"fail", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":1, "webFetches":0, "assertion":"transport",
  "prompt":"private", "provider":[
    {"stage":"budget", "http":200, "counted":6001, "message":"private"},
    {"stage":"private", "http":200, "counted":1},
    {"stage":"generation", "http":"private", "counted":1},
    {"stage":"count", "http":400, "counted":"private"}
  ]
}
ROW
