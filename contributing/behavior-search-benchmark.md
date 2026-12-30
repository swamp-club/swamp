---
audience: maintainer
last-verified: 2026-12-30 @ 2e3158e25
---

# Behavior search benchmark

`scripts/bench_behavior_search_auto.ts` times whole `behavior search` commands
over 5,000 auto-definitions, on a swamp built from the base commit and one built
from the change. Rerun it when a change touches how search, or the state lookup
behind it, reads definitions or lifecycle records.

```bash
deno run -A scripts/bench_behavior_search_auto.ts <base swamp> <new swamp> [runs] [auto-definitions]
```

It builds two repos in a temporary folder: a factory (one item with a lifecycle
in every 14 auto-definitions) and the worst case (all of them items, each with a
record). Each search is timed from a cold and a warm extension catalog, and the
median of the runs (5 by default) is printed. It exits 1 when a warm factory or
worst-case time misses its limit in the script. The limits are for 5,000
auto-definitions.

To time the new swamp through a serve, set `SWAMP_BENCH_SERVE` to its URL and
`SWAMP_SERVER_TOKEN` to a token. It then searches whatever repo that serve has,
and checks no limit.

It does not gate CI. Compare binaries in one session on one machine that is
otherwise idle.
