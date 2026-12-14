---
audience: maintainer, operator
enables: [behaviors, serve]
last-verified: 2026-12-14 @ 96eaf652
---

# Finding behaviors by lifecycle state

A person with many behaviors asks questions like "every change in `in_review`"
or "every release not yet `shipped`". This design answers them with a state
filter on behavior search. It builds on [lifecycles](./lifecycles.md) and on
[data query](./data-query.md). Timers and triggers
([lifecycle timers and triggers](./lifecycle-timers-triggers.md)) and a
dashboard view grouped by state would build on it.

## Status

Proposed. Nothing here is built. The lifecycle records, the data catalog and
serve's read filtering it builds on are shipped. The decisions, with their
reasons, are under [Decided](#decided). Questions for the user are under
[Open questions](#open-questions).

## Surface

`swamp behavior search --state <state>` keeps only behaviors in that state.
`list` is an alias of `search`, so it gets the filter too. A comma list
selects any of several states. The filter works in log mode, in `--json` and in
the interactive search. With `--state`, each row shows its state. Without it,
search reads no lifecycle data and its output is unchanged.

A behavior whose type has no lifecycle never matches a state. `--state unknown`
selects behaviors whose type has a lifecycle but whose state cannot be
determined. In `--json`, such a row carries the reason as a code:
`lifecycle_changed`, `lifecycle_invalid`, `lifecycle_transition_lost` or
`not_selected`.

A behavior with no record is in its lifecycle's `initial` state, as the gate
reads it. Its row is marked as having no record. See
[The no-record half](#the-no-record-half) and [Adopt](#adopt).

The search command is `modelSearch` in `src/libswamp/models/search.ts`.

## Read path

Search already loads every behavior definition. The question is how to add each
behavior's state cheaply. Three options were measured.

- **(a) Per behavior.** Read each lifecycle behavior's `_lifecycle` record and
  `_lifecycle_intent`, as `behavior get` does. That is at least two data reads
  per lifecycle behavior, whatever matches.
- **(b) One catalog query.** Ask the data catalog for the latest `_lifecycle`
  rows, as `swamp data query 'name == "_lifecycle" && attributes.state ==
  "in_review"'` already can. Metadata narrows the rows before any body is read.
  A body is read only for a row that can match.
- **(c) A catalog column.** Store each behavior's state in a new catalog column
  at write time. Every writer, every checkout and every rebuild would have to
  keep it in step.

This design uses (b).

### Measurements

The counts below are statements prepared or run through `node:sqlite` and files
opened or read, counted in process around the CLI. Each command ran twice and
the second, warm run is reported. The repository was format 3 with 1800
behaviors of a type without a lifecycle and 200 of a type with one, 100 of
them with a record. The counting wraps `DatabaseSync.prototype.prepare` and
`exec` and Deno's file read calls before the CLI is imported, so the method can
be repeated.

| Command                                        | Statements | File reads |
| ---------------------------------------------- | ---------- | ---------- |
| `behavior search`, all 2000 behaviors          | 0          | 2006       |
| `_lifecycle` with a state filter, 100 matches  | 6          | 104        |
| `_lifecycle` with a state filter, 50 matches   | 6          | 54         |
| `_lifecycle` with a state filter, no matches   | 6          | 4          |
| `_lifecycle`, metadata only                    | 6          | 4          |

Search already reads about one file per behavior. The state filter adds 4 reads
and one read per matching row. The 1800 behaviors without a lifecycle add
nothing, because the query's metadata terms exclude them. The
[no-record half](#the-no-record-half) adds no reads.

The counts were taken on format 3 only. Formats 1 and 2 use the same catalog
query path. On a datastore with lazy hydration, a matched body that is not yet
local is downloaded, as `data query` does today. There the expected cost is
one download per matching row on first use, and none after
([datastores](./datastores.md)).

## The no-record half

A query over `_lifecycle` rows cannot find a behavior that has never moved,
yet `--state draft` must include it. The design finds these behaviors in
memory:

1. The lifecycle-bearing types are known without reading data. Own lifecycles
   are in `ModelRegistry`. Attachments are in the registry and in the
   catalog's expected attachers.
2. Search has already loaded every definition of those types.
3. The metadata-only query returns which behaviors have a record. It costs 4
   reads at any size.
4. A definition of a lifecycle-bearing type with no record is in `initial`.

No read is added per behavior. A type without a lifecycle is never in the
candidate set.

## Attached lifecycles

Each candidate, with or without a record, is resolved with
`resolveLifecycle(source, definition)`, where `source` carries the type and any
lifecycle it declares. That is the gate's own resolution, so the filter and the
gate never disagree.

- A record whose owner is not the lifecycle that applies now, or whose state
  that lifecycle does not have, shows as `unknown` with `lifecycle_changed`.
- An attached lifecycle that no longer selects the definition leaves it
  without a lifecycle. If it still has records, it shows as `unknown` with
  `not_selected`.
- A lifecycle that cannot be used shows as `unknown` with `lifecycle_invalid`.

`resolveLifecycle` is in `src/domain/models/lifecycle.ts`.

## Lost transitions

After every successful transitioning run, its intent stays unsettled. The
record that run wrote carries the same run id and answers it. So a query for
unsettled intents also returns every behavior that moved recently.

Each unsettled intent is therefore joined to its behavior's latest record, and
`isUnrecordedIntent` decides. Only an intent the latest record does not carry
is a lost transition. Such a behavior shows as `unknown` with
`lifecycle_transition_lost`. An answered intent never shows as lost. This is
the rule the gate, `behavior get` and `behavior lifecycle set` use
(`src/domain/models/lifecycle.ts`).

The intent query is a second metadata-narrowed catalog query. It reads a body
only for unsettled intents.

## Freshness

The filter sees exactly what `data query` sees:

- the local catalog and the v3 read model as of the checkout's last sync;
- another checkout's transitions once this checkout syncs;
- on serve, serve's own catalog.

A run in progress may show its pending transition as lost while its body
runs, as `behavior get` does. The filter takes no lock.

## Adopt

By default `adopt` does not run. A behavior with no record and an `adopt`
function shows `initial`, marked as having no record. `--adopt` runs `adopt`
for those behaviors only. That is one `adopt` call, and its reads, per such
behavior. A failing `adopt` shows `unknown` with `lifecycle_invalid`.

Running `adopt` for every no-record behavior on every search would make search
cost grow with the size of the repository. The flag makes that cost a choice.

## CEL and workflows

`data.query` already finds recorded states, for example
`data.query('name == "_lifecycle" && attributes.state == "in_review"')`. That
pattern is documented first.

`data.query` cannot express two things. It cannot see behaviors with no record,
and it does not apply the owner check that makes a changed lifecycle's record
not count. A new `data.lifecycleStates(type, state)` returns behavior names
using the same libswamp function as the CLI filter, so both halves and the
owner check apply. It is added only if workflows need those two things. A
workflow's `forEach` over its result needs no further work.

A new CEL function gets the full regression suite: the expression scanner and
accessor rules, provenance, the secret-boundary rules and refusal coverage.
Those rules live in `integration/expression_*_rules_test.ts` and
`integration/cel_secret_*_rules_test.ts`.

## Serve and MCP

Serve runs a search and then keeps only the behaviors the principal can read
(`filterByResources` in `src/serve/handlers/model_handlers.ts`). The state
filter runs inside that readable set. Counts and totals are computed after it.
So neither a behavior's state nor its existence reaches a principal without
`read` on it.

`data.query` through serve already authorizes each item by its owning
behavior. A CEL `data.lifecycleStates` called through serve uses the same
readable set.

MCP gets the filter as a `state` parameter on its `behavior_search` tool. That
tool dispatches `model.search`, so the same filtering applies
(`src/serve/mcp/tools.ts`).

## Delivery

Each slice is behind the environment variable
`SWAMP_EXPERIMENTAL_STATE_SEARCH=1` until it ships, as workspace promotion is
behind `SWAMP_EXPERIMENTAL_PROMOTION`.

1. **S1: libswamp and CLI.** The state lookup in libswamp, the `--state` and
   `--adopt` flags, log, JSON and interactive output. Tests cover both halves,
   attached lifecycles, lost transitions and lifecycle-less types.
2. **S2: serve and MCP.** The filter on `model.search` and the MCP tool. Tests
   show no state or existence reaches a principal without `read`.
3. **S3: CEL and workflows.** `data.lifecycleStates`, if the user wants it, with
   the regression suite above.

## Decided

Each decision below has its reason.

1. **Read path (b).** It adds nothing for types without a lifecycle and one
   read per match. (a) costs per lifecycle behavior whatever matches. (c) adds
   state every writer must keep fresh.
2. **No record means `initial`.** That is how the gate reads such a behavior.
3. **Changed, unselected, invalid and lost read as `unknown`.** Each has a
   reason code in JSON. A filter that guessed a state would disagree with the
   gate.
4. **`adopt` only with `--adopt`.** Its cost grows with the repository.
5. **The filter runs inside serve's readable set.** Filtering first and
   authorizing after could reveal counts or names.

## Open questions

1. **Add `data.lifecycleStates`?** Recommended: yes, in S3, if workflows need
   behaviors with no record or the owner check. Otherwise the documented
   `data.query` pattern is enough.
2. **Show `unknown` rows by default?** Recommended: no. Show them only with
   `--state unknown`, so a filter for a state returns only that state.
3. **A count-by-state summary?** For example `--group-by state`. Recommended:
   later, with the dashboard view, on the same lookup.
