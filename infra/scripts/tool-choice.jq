def count: type == "number" and . >= 0 and . == floor;
def optional_count: . == null or count;
def spend:
  .spend | select(
    type == "object" and (.reserved | count and . > 0) and
    (.actual | optional_count) and (.committed | count) and
    .committed >= (.actual // .reserved)
  ) | {reserved, actual, committed};
def diagnostic:
  select(
    (.stage | IN("credential", "request", "count", "budget", "generation")) and
    (.http | . == null or (count and . >= 100 and . <= 599)) and
    (.counted | optional_count)
  ) | {stage, http, counted} + (if .stage == "generation" then {spend: spend} // {} else {} end);

def memory: .scenario | IN("memory-recall", "memory-isolation");
def skill: .scenario == "skill-use";
def correction: .scenario == "memory-correction";
def delegation: .scenario == "delegation";
def delegation_phase: IN("owner-start", "owner-reply", "child-read", "child-reply", "completion");
def page: .scenario | IN("page-1", "page-2");

map(select(
  ((.scenario | IN("page-1", "page-2", "control-1", "control-2")) or memory or correction or skill or delegation) and
  (.verdict | IN("pass", "fail")) and
  .model == "claude-sonnet-5-6" and .release == $release and
  (.date | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$")) and
  (.requests | count) and
  (if memory then (.recalled | type == "boolean")
   elif correction then true
   elif skill then all(.loaded, .isolated; type == "boolean")
   elif delegation then all(.delegated, .scoped, .childResult, .toolEvidence; type == "boolean") and (.completions | count)
   elif page then (.webFetches | count) and all(.publicSource, .marker, .cited, .isolated; type == "boolean")
   else (.webFetches | count) end) and
  all(.input, .cached, .output; optional_count) and
  ((delegation and (.assertion | IN("owner-reply:tool-error", "child-reply:tool-error",
    "scope:tools", "scope:decoy", "scope:owner", "scope:source", "scope:schema", "scope:code", "scope:denied-url",
    "owner-start:repeated", "owner-reply:repeated", "child-read:repeated", "child-reply:repeated", "completion:repeated"))) or
  (.assertion | IN(null, "setup", "delivery", "transport", "run", "status", "answer",
                   "model", "usage", "tools", "page", "search", "requests", "retrieval", "isolation", "citation",
                   "restart", "workspace", "write", "deprecation", "provenance", "skill-load",
                   "delegation", "scope", "child-result", "tool-evidence", "completion")))
) | {
  scenario, verdict, model, release, date, requests, input, cached, output,
  assertion, provider: (.provider | map(diagnostic))
} + (if memory then {recalled} elif skill then {loaded, isolated}
elif delegation then {
  delegated, scoped, childResult, toolEvidence, completions,
  phases: (if (.phases | type == "array") then [.phases[:5][] | select(delegation_phase)] else [] end)
} elif correction then {
  phase: (if (.phase | IN("write", "read")) then .phase else null end),
  answerFailure: (if .assertion == "answer" and
    (.answerFailure | IN("no-reply", "delivery-pending", "sync", "multiple-replies", "invalid-reply",
                          "empty", "extra-text", "wrong-ack", "stale", "wrong-signal", "wrong-citation",
                          "missing-citation", "format")) then .answerFailure else null end),
  operation: (if (.operation | IN("codemode", "discovery", "error", "other")) then .operation else null end),
  writes: (if (.writes | type == "object" and (.remembered | count) and (.deprecated | count))
           then (.writes | {remembered, deprecated}) else null end)
} elif page then {webFetches, publicSource, marker, cited, isolated} else {webFetches} end))
