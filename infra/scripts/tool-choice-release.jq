(map(.scenario) | sort) == ["control-1", "control-2", "delegation", "memory-correction", "memory-isolation", "memory-recall", "page-1", "page-2", "skill-use"] and
all(.[]; .verdict == "pass") and
all(.[] | select(.scenario | IN("page-1", "page-2"));
  .assertion == null and .requests == 2 and .webFetches == 1 and
  .publicSource == true and .marker == true and .cited == true and .isolated == true and
  (.provider | length == 2 and all(.[];
    .stage == "generation" and .http == 200 and (.counted | type == "number" and . > 0 and . <= 11600) and
    .spend.reserved == 34120000 and (.spend.actual | type == "number" and . > 0) and
    .spend.actual <= .spend.reserved and .spend.committed <= 210000000))) and
all(.[] | select(.scenario | IN("memory-recall", "memory-isolation"));
  .requests == 1 and .recalled == (.scenario == "memory-recall") and
  (.provider | length == 1 and all(.[];
    .stage == "generation" and .http == 200 and (.spend.committed | type == "number") and
    .spend.committed <= 210000000))) and
all(.[] | select(.scenario == "skill-use");
  .requests == 2 and .loaded == true and .isolated == true and
  (.provider | map(.spend.reserved) == [29960000, 29960000] and all(.[];
    .stage == "generation" and .http == 200 and
    (.spend.actual | type == "number") and .spend.actual <= .spend.reserved and
    .spend.committed <= 210000000))) and
all(.[] | select(.scenario == "memory-correction");
  .requests == 3 and
  (.provider | map(.spend.reserved) == [34260000, 34160000, 32820000] and all(.[];
    .stage == "generation" and .http == 200 and
    (.spend.actual | type == "number") and .spend.actual <= .spend.reserved and
    .spend.committed <= 210000000))) and
all(.[] | select(.scenario == "delegation");
  .assertion == null and .requests == 5 and .delegated == true and .scoped == true and
  .childResult == true and .toolEvidence == true and .completions == 1 and
  (.provider | map(.spend.reserved) == [31560000, 31560000, 6280000, 6280000, 31560000] and all(.[];
    .stage == "generation" and .http == 200 and (.counted | type == "number" and . > 0 and . <= 11600) and
    (.spend.actual | type == "number" and . > 0) and .spend.actual <= .spend.reserved and
    (.spend.committed | type == "number") and .spend.committed <= 210000000) and
    all(.[2:4][]; .counted <= 2000)))
