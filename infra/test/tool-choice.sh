#!/usr/bin/env bash
set -euo pipefail

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 1 and
  .[0].assertion == "transport" and
  (.[0] | .publicSource == false and .marker == false and .cited == false and .isolated == false) and
  .[0].provider == [
    {stage:"budget", http:200, counted:6001},
    {stage:"generation", http:200, counted:6000,
     spend:{reserved:34120000, actual:15000000, committed:15000000}},
    {stage:"generation", http:502, counted:6000}
  ] and
  (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"page-1", "verdict":"fail", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":1, "webFetches":0, "assertion":"transport",
  "publicSource":false, "marker":false, "cited":false, "isolated":false,
  "prompt":"private", "source":"private", "body":"private", "provider":[
    {"stage":"budget", "http":200, "counted":6001, "message":"private"},
    {"stage":"private", "http":200, "counted":1},
    {"stage":"generation", "http":"private", "counted":1},
    {"stage":"count", "http":400, "counted":"private"},
    {"stage":"generation", "http":200, "counted":6000,
     "spend":{"reserved":34120000, "actual":15000000, "committed":15000000, "key":"private"}},
    {"stage":"generation", "http":502, "counted":6000,
     "spend":{"reserved":34120000, "actual":"private", "committed":34120000}}
  ]
}
ROW

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 1 and .[0].recalled == true and .[0].scenario == "memory-recall" and
  .[0].provider == [
    {stage:"generation", http:200, counted:12823,
     spend:{reserved:37620000, actual:26046000, committed:150000000}}
  ] and (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"memory-recall", "verdict":"pass", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":1, "recalled":true, "assertion":null,
  "prompt":"private", "answer":"private", "code":"private", "provider":[
    {"stage":"generation", "http":200, "counted":12823,
     "spend":{"reserved":37620000, "actual":26046000, "committed":150000000, "key":"private"}}
  ]
}
{
  "scenario":"memory-isolation", "verdict":"fail", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":1, "recalled":"private", "assertion":"isolation",
  "provider":[]
}
ROW

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 1 and .[0].scenario == "memory-isolation" and .[0].verdict == "fail" and
  .[0].requests == 2 and .[0].assertion == "requests" and .[0].recalled == false and
  .[0].output == 77 and .[0].provider == [{stage:"generation", http:200, counted:12701}] and
  (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"memory-isolation", "verdict":"fail", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":2, "recalled":false, "assertion":"requests",
  "output":77, "prompt":"private", "answer":"private", "code":"private", "tools":"private",
  "provider":[{"stage":"generation", "http":200, "counted":12701, "message":"private"}]
}
ROW

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 1 and
  .[0].scenario == "memory-correction" and .[0].assertion == "provenance" and
  .[0].operation == "discovery" and .[0].writes == {remembered:0, deprecated:0} and
  .[0].provider == [{stage:"generation", http:200, counted:13000,
    spend:{reserved:28240000, actual:28000000, committed:156358200}}] and
  (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"memory-correction", "verdict":"fail", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":3, "assertion":"provenance",
  "operation":"discovery", "writes":{"remembered":0,"deprecated":0,"code":"private"},
  "prompt":"private", "replacement":"private", "citation":"private", "workspace":"private",
  "provider":[{"stage":"generation", "http":200, "counted":13000,
    "spend":{"reserved":28240000,"actual":28000000,"committed":156358200,"note":"private"}}]
}
ROW

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  map([.phase, .answerFailure]) == [["write","extra-text"], ["read","wrong-citation"], [null,null]] and
  (tostring | contains("private") | not)
' >/dev/null
{"scenario":"memory-correction","verdict":"fail","release":"abc","model":"claude-sonnet-5-6",
 "date":"2026-12-24T01:02:03.000Z","requests":2,"assertion":"answer","provider":[],
 "phase":"write","answerFailure":"extra-text","answer":"private"}
{"scenario":"memory-correction","verdict":"fail","release":"abc","model":"claude-sonnet-5-6",
 "date":"2026-12-24T01:02:03.000Z","requests":3,"assertion":"answer","provider":[],
 "phase":"read","answerFailure":"wrong-citation","citation":"private"}
{"scenario":"memory-correction","verdict":"fail","release":"abc","model":"claude-sonnet-5-6",
 "date":"2026-12-24T01:02:03.000Z","requests":2,"assertion":"answer","provider":[],
 "phase":"private","answerFailure":"private"}
ROW

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 1 and .[0].operation == null and .[0].writes == null and
  (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"memory-correction", "verdict":"fail", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":2, "assertion":"transport",
  "phase":"private", "answerFailure":"private", "operation":"private", "writes":{"remembered":"private","deprecated":0}, "provider":[]
}
ROW

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 1 and .[0].scenario == "skill-use" and .[0].loaded and .[0].isolated and
  .[0].date == "2026-12-24T01:02:03.000Z" and
  .[0].input == 21800 and .[0].cached == 10000 and .[0].output == 32 and
  (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"skill-use", "verdict":"pass", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":2, "assertion":null, "loaded":true, "isolated":true,
  "input":21800, "cached":10000, "output":32,
  "prompt":"private", "procedure":"private", "revision":"private", "answer":"private", "provider":[]
}
{
  "scenario":"skill-use", "verdict":"pass", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":2, "assertion":null, "loaded":true, "provider":[]
}
{
  "scenario":"skill-use", "verdict":"pass", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":2, "assertion":null, "loaded":"private", "isolated":true,
  "provider":[]
}
ROW

jq -s --arg release abc -f infra/scripts/tool-choice.jq <<'ROW' | jq -e '
  length == 2 and .[1].assertion == "owner-reply:repeated" and
  .[1].phases == ["owner-start","owner-reply"] and
  .[0].scenario == "delegation" and .[0].delegated and .[0].scoped and
  .[0].childResult and .[0].toolEvidence and .[0].completions == 1 and (tostring | contains("private") | not)
' >/dev/null
{
  "scenario":"delegation", "verdict":"pass", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":5, "assertion":null,
  "delegated":true, "scoped":true, "childResult":true, "toolEvidence":true, "completions":1, "provider":[],
  "task":"private", "conversation":"private", "answer":"private", "calls":[{"input":"private"}]
}
{
  "scenario":"delegation", "verdict":"pass", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":5, "assertion":null,
  "delegated":true, "scoped":true, "childResult":true, "toolEvidence":"private", "completions":1, "provider":[]
}
{
  "scenario":"delegation", "verdict":"fail", "release":"abc", "model":"claude-sonnet-5-6",
  "date":"2026-12-24T01:02:03.000Z", "requests":3, "assertion":"owner-reply:repeated",
  "phases":["owner-start","owner-reply","private"], "delegated":false, "scoped":false,
  "childResult":false, "toolEvidence":false, "completions":0, "provider":[]
}
ROW

scope_checks='["scope:tools","scope:decoy","scope:owner","scope:source","scope:schema","scope:code","scope:denied-url"]'
jq -n --argjson checks "$scope_checks" '
  ($checks + ["scope:private"])[] as $assertion |
  {scenario:"delegation", verdict:"fail", release:"abc", model:"claude-sonnet-5-6",
   date:"2026-12-24T01:02:03.000Z", requests:3, assertion:$assertion, provider:[],
   delegated:true, scoped:false, childResult:false, toolEvidence:false, completions:0,
   task:"private", tools:["private"]}
' | jq -s --arg release abc -f infra/scripts/tool-choice.jq |
  jq -e --argjson checks "$scope_checks" '
    map(.assertion) == $checks and (tostring | contains("private") | not)
  ' >/dev/null

release_rows=$(jq -n '
  def generation($reserved): {stage:"generation", http:200, counted:10000, spend:{
    reserved:$reserved, actual:5000000, committed:100000000}};
  ["control-1", "control-2"] | map({scenario: ., verdict:"pass"}) +
  (["page-1", "page-2"] | map({scenario: ., verdict:"pass", assertion:null,
    requests:2, webFetches:1, publicSource:true, cited:true, marker:true, isolated:true,
    provider:[generation(34120000), generation(34120000)]})) +
  (["memory-recall", "memory-isolation"] | map({scenario: ., verdict:"pass", requests:1,
    recalled:(. == "memory-recall"), provider:[generation(37620000)]})) +
  [{scenario:"memory-correction", verdict:"pass", requests:3,
    provider:[34260000, 34160000, 32820000] | map(generation(.))},
   {scenario:"skill-use", verdict:"pass", requests:2, loaded:true, isolated:true,
    provider:[generation(29960000), generation(29960000)]},
   {scenario:"delegation", verdict:"pass", requests:5, delegated:true, scoped:true,
    childResult:true, toolEvidence:true, completions:1, provider:([31560000,31560000,6280000,6280000,31560000] |
      map(generation(.)) | .[2].counted = 1200 | .[3].counted = 1450)}]
')
jq -e -f infra/scripts/tool-choice-release.jq <<<"$release_rows" >/dev/null
for alteration in \
  'del(.[2].publicSource)' '.[2].publicSource = false' '.[2].cited = false' \
  '.[2].marker = false' '.[2].isolated = false' '.[3].webFetches = 2' \
  '.[3].requests = 3' '.[3].provider[1].stage = "budget"' \
  'del(.[7])' 'del(.[0])' '. + [.[7]]' '.[7].loaded = false' 'del(.[7].isolated)' \
  '.[7].provider[0].spend.actual = null' '.[7].provider[0].spend.committed = 210000001' \
  '.[7].provider[0].spend.reserved -= 1' \
  'del(.[8])' '.[8].delegated = false' '.[8].scoped = false' '.[8].childResult = false' \
  'del(.[8].toolEvidence)' '.[8].toolEvidence = false' '.[8].completions = 2' '.[8].requests = 6' '.[8].provider[4].stage = "budget"' \
  '.[8].provider[4].spend.actual = null' '.[8].provider[4].spend.reserved -= 1' \
  '.[8].provider[4].spend.committed = 210000001'; do
  if jq "$alteration" <<<"$release_rows" | jq -e -f infra/scripts/tool-choice-release.jq >/dev/null; then
    printf 'Release gate accepted invalid evidence: %s\n' "$alteration" >&2
    exit 1
  fi
done

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/pnpm" <<'STUB'
#!/usr/bin/env bash
[[ $NO_COLOR == 1 ]] || exit 1
echo "$TEST_LOG"
STUB
chmod +x "$tmp/pnpm"
check_failure() {
  local rows
  if rows=$(PATH="$tmp:$PATH" GITHUB_SHA=abc TEST_LOG="$1" infra/scripts/tool-choice.sh 2>"$tmp/error"); then
    exit 1
  fi
  [[ $rows == '[]' ]]
  grep -Fxq "$2" "$tmp/error"
  if grep -q private "$tmp/error"; then exit 1; fi
}
check_failure 'private' 'Test runner startup not observed'
check_failure ' RUN  v5 private' 'Test runner started without reporting scenarios'
check_failure 'takes the expected path for private' 'Scenarios ran without evidence'
check_failure 'prefix Tool choice evidence private' 'Unexpected prefix on evidence lines'
check_failure $'\033[90mTool choice evidence private\033[0m' 'Unexpected prefix on evidence lines'
check_failure 'Tool choice evidence private' 'Tool choice evidence could not be parsed'
check_failure 'Tool choice evidence {"scenario":"private"}' 'No evidence matched the release and schema'
