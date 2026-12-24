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

map(select(
  (.scenario | IN("page-1", "page-2", "control-1", "control-2")) and
  (.verdict | IN("pass", "fail")) and
  .model == "claude-sonnet-5-6" and .release == $release and
  (.date | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$")) and
  (.requests | count) and (.webFetches | count) and
  all(.input, .cached, .output; optional_count) and
  (.assertion | IN(null, "setup", "delivery", "transport", "run", "status", "answer",
                   "model", "usage", "tools", "page", "search", "requests"))
) | {
  scenario, verdict, model, release, date, requests, webFetches, input, cached, output,
  assertion, provider: (.provider | map(diagnostic))
})
