# Lifecycles

A lifecycle is a state machine on a behavior type: its states, and which method
moves a behavior from one state to the next. Swamp refuses a mutating method run
from the wrong state and records each transition as the behavior's `_lifecycle`
data. To act on a state without a person, add timers or triggers: see
[lifecycle-timers-triggers.md](lifecycle-timers-triggers.md).

## Contents

- [Declare a lifecycle on your own type](#declare-a-lifecycle-on-your-own-type)
- [Which methods are gated](#which-methods-are-gated)
- [Attach a lifecycle to a type you do not own](#attach-a-lifecycle-to-a-type-you-do-not-own)
- [Give existing behaviors their real state with adopt](#give-existing-behaviors-their-real-state-with-adopt)
- [Read the state](#read-the-state)
- [Find behaviors by state](#find-behaviors-by-state)
- [Refusal codes and what to do](#refusal-codes-and-what-to-do)
- [Repair a behavior's state](#repair-a-behaviors-state)

## Declare a lifecycle on your own type

Add `lifecycle` beside `methods` in `export const model` (or `behavior`):

```typescript
export const model = {
  type: "@acme/change",
  version: "2026.12.13.1",
  methods: {/* submit, approve, show ... */},
  lifecycle: {
    states: ["draft", "in_review", "approved"],
    initial: "draft",
    final: ["approved"],
    transitions: {
      submit: { from: ["draft"], to: "in_review" },
      approve: { from: ["in_review"], to: "approved" },
      touch: { from: "*" }, // any non-final state; no `to` keeps the state
    },
  },
};
```

- `states` and `transitions` are required. `initial` is optional and defaults to
  the first state. `final` is optional and defaults to the states no transition
  leaves, so a lifecycle without it never fails for a state with no way out.
  `behavior get` and `type describe` show the effective values.
- `from` is required on every transition: there is deliberately no default, so a
  method never runs from every state by omission.
- `from: "*"` means every state except the final ones, derived or written.
- A transition without `to` lets the method run without moving the state.
- Bound a loop with `limit` on a transition. After `times` moves to `to`, the
  method moves the item to `then` instead (its body still runs); entering a
  `resetOn` state starts the count again:

  ```typescript
  retry: {
    from: ["failed"],
    to: "deploying",
    limit: { times: 3, then: "needs_attention", resetOn: ["deployed"] },
  },
  ```

  A limit needs a `to`; `then` and each `resetOn` state must be declared states,
  `then` must differ from `to`, and `resetOn` must not contain `to`. A
  redirected run is tagged `swamp.lifecycle.limited=true`. Use a trigger on
  `then` to escalate.
- Guard a transition with `requires`; the gate refuses the run unless it is
  true, after the state check and before the body:

  ```typescript
  approve: {
    from: ["in_review"],
    to: "approved",
    requires: {
      when: '${{ self.data["review-main"].attributes.blocking == 0 }}',
      message: "The review still has blocking findings.",
    },
  },
  ```

  `when` may read only `self` (with `self.data.name` or `self.data["name"]` for
  the behavior's own data; a computed index is refused), `lifecycle` (`state`,
  `previousState`, `since`, `counts`) and `args`. Sensitive arguments are
  withheld. False refuses as `requires_not_met`; an error as `requires_failed`.
  Read and list methods, and a run its limit redirects, skip it.
- An invalid lifecycle (initial or final not in `states`, a duplicate state, a
  state with no way out) stops the type loading with `lifecycle_invalid`,
  listing every issue.
- `lifecycle` is a reserved property on model, behavior and extension exports.

## Which methods are gated

- Methods with `kind: "read"` or `kind: "list"` always run. Methods named `get`,
  `read`, `describe` or `show` count as read without a kind.
- Every other method is mutating. It runs only when a transition names it and
  its `from` holds for the current state.
- A mutating method with no transition is always refused. Give read-only methods
  `kind: "read"` so they stay usable. `swamp behavior type describe` flags
  mutating methods without a transition.
- Method bodies and checks read the state as `context.lifecycle.state`.
- A transitioning step cannot run with remote placement
  (`lifecycle_remote_unsupported`).

## Attach a lifecycle to a type you do not own

Use `export const extension` with a `lifecycle` and no methods:

```typescript
export const extension = {
  type: ["@acme/server", "@acme/database"], // one type, or a list of exact types
  select: { name: "prod-*", tags: { env: "prod" } }, // optional
  lifecycle: {/* same shape as above */},
};
```

- A type's own lifecycle always wins over an attached one.
- `select.name` is exact, `*`, or a trailing-`*` prefix. `select.tags` must all
  match. With both, both must match. Without `select`, every definition of every
  listed type is gated.
- To gate by tag from the first method, tag the behavior as it is created:
  `behavior create --tag`, `behavior run @type --definition-tag`, a step's
  `definitionTags`, or `runModel`'s `definitionTags`. An untagged behavior is
  ungated.
- A list of types is only for an extension that attaches nothing but a
  lifecycle. Methods, checks and resources take a single type.
- Two lifecycles selecting the same definition refuse it with
  `lifecycle_invalid`. Narrow one `select` or remove an extension.
- Renaming or retagging a definition so a different lifecycle selects it gives
  `lifecycle_changed`. Out of every `select`, it is ungated and keeps its
  records.
- The owner of an attached lifecycle is the pulled extension's name, or its
  repo-relative source path. Renaming that file changes the owner.

## Give existing behaviors their real state with adopt

A behavior created before its type had a lifecycle has no record, so it reads as
`initial`. Add `adopt` to work out its real state from its own data:

```typescript
lifecycle: {
  // ...
  adopt: async (context) => {
    const status = await context.readResource("status");
    return status?.approved ? "approved" : undefined; // undefined = initial
  },
},
```

- `adopt` runs only when the behavior has no `_lifecycle` record. It gets the
  behavior's `id` and `name` and a read-only `readResource`.
- Return a declared state, or `undefined` for `initial`. A throw or an
  undeclared state refuses mutating runs with `lifecycle_invalid`.

## Read the state

- `swamp behavior get <name> --json`: a `lifecycle` block with `state`, `since`,
  `isFinal`, `allowedMethods`, `owner`, `select` (attached), `adopted`, and
  `pendingTransition` for a run in progress or a lost transition. With limits,
  `limits` lists `{ method, times, used, then, resetOn }`, and a used-up
  method's `allowedMethods` entry shows `then` as its `to`.
- `swamp behavior get <name> --with-lifecycle-graph --json`: the same block plus
  `graph`, the lifecycle that applies to this behavior as `type describe` shows
  it. Use it to draw where an item sits in its process.
- `swamp behavior lifecycle history <name> --json`: the transitions newest first
  (`version`, `state`, `previousState`, `method`, `setByHand`, `transitionedAt`,
  and `counts`, `limited`, `chain` when present). Page with `--limit` and
  `--before <nextBefore>`. Records written before swamp tagged them with the
  behavior's name are missed by `data query 'modelName == "<name>"'`; history,
  `data versions` and a query by `modelId` find them.
- `swamp behavior type describe <type> --json`: the graph, its owner, and
  `attachedLifecycles` when several attach.
- `swamp behavior lifecycle check <behavior> <method> --json`: whether that
  method would pass the gate now (state, then condition), with the code and
  message a run would get. It takes no lock, so the run decides again.
- Expressions: `data.lifecycleState('behavior-name')` is the state, or `null`
  for a behavior without a lifecycle.

## Find behaviors by state

```bash
swamp behavior search --state review,escalated --json
swamp behavior search --state draft --adopt   # run adopt for behaviors with no record
swamp behavior search --state unknown         # behaviors whose state cannot be determined
```

- Results include behaviors created by running a type (`autoCreated: true`), so
  a factory's items are found here. `--adopt` never runs for them
  (`adopt_left_out_auto` counts them).
- Each result carries `lifecycle: { state, noRecord?, reason?, pending? }`. A
  behavior with no `_lifecycle` record is in `initial` (`noRecord: true`), or in
  its adopted state with `--adopt`.
- `state: null` means unknown; `reason` is `lifecycle_changed`,
  `lifecycle_invalid`, `lifecycle_transition_lost`, `lifecycle_not_selected` or
  `lifecycle_type_unloaded`, the same codes the gate refuses with.
- `lifecycle_transition_lost` covers a run still in progress too: search cannot
  tell them apart. `pending` has the move's `method`, `from`, `to` and
  `startedAt`. Before `lifecycle set`, check that no run is going.
- A `types_not_installed` warning means the result is incomplete: install the
  extensions of the types it names, then search again.
- A `--state` name no lifecycle in the repo declares returns a warning, not an
  error. Check the spelling against `swamp behavior type describe`.
- Through serve (`--server`) and MCP `behavior_search`, results include only
  behaviors the principal may read. `--adopt` runs only where the principal may
  run the method; other rows carry `reason: adopt_not_permitted`. Against a
  serve too old for state search, the CLI refuses rather than show an unfiltered
  list. A serve that leaves out behaviors created by running a type is named in
  a line under the results; in JSON, `includesAuto` is then absent.
- Plain search reads nothing extra. `--state` reads the `_lifecycle` record of
  each lifecycle behavior, never of behaviors without a lifecycle.
- `--state` cannot be combined with `--all-workspaces` or `--workspace`.

## Refusal codes and what to do

| Code                           | Meaning                                                       | Fix                                                               |
| ------------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| `wrong_state`                  | The method is not allowed from the current state              | Run an allowed method first; the message lists them               |
| `lifecycle_changed`            | The record's state or owner no longer matches                 | `swamp behavior lifecycle set <name> <state>`                     |
| `lifecycle_transition_lost`    | A run stopped before recording its transition                 | Check what the run did, then `lifecycle set` the real state       |
| `lifecycle_invalid`            | The lifecycle is invalid, overlaps, or failed to load         | Fix the lifecycle, the `select`, or the extension's load          |
| `lifecycle_remote_unsupported` | A transitioning step was placed on a remote worker            | Run it without placement                                          |
| `lifecycle_not_selected`       | `lifecycle set` on a definition no `select` matches           | Change its name or tags, or the `select`                          |
| `lifecycle_absent`             | `lifecycle set` on a type with no lifecycle                   | Nothing to set                                                    |
| `lifecycle_state_unknown`      | `lifecycle set` with a state the lifecycle does not have      | Use a declared state                                              |
| `lifecycle_reserved`           | `data delete` or `data rename` on a `_lifecycle` record       | Use `lifecycle set`; swamp keeps those records                    |
| `lifecycle_type_unloaded`      | `data.lifecycleState` on a behavior whose type will not load  | Install or pull the extension that provides the type              |
| `lifecycle_state_unreadable`   | `data.lifecycleState` cannot read the `_lifecycle` record     | `swamp behavior lifecycle set <name> <state>`                     |
| `requires_not_met`             | The transition's `requires` condition is false                | Change what it reads, then run again; `lifecycle check` shows why |
| `requires_failed`              | The condition threw, was not a boolean, or args did not parse | Fix the expression or the arguments                               |

`swamp doctor extensions` fails when an extension's lifecycle is refused, and
lists it under `lifecycleRefusals` in JSON.

A lifecycle key swamp does not know is ignored, not refused: a typo such as
`maxlate` for a timer's `maxLate`. Each one is an `unknown_field` load warning
naming its path (`timers.0.maxlate`), and `swamp doctor extensions` lists it
under `warnings` with category `LifecycleUnknownField`. Fix the key, since an
ignored setting has no effect.

## Repair a behavior's state

```bash
swamp behavior lifecycle set <behavior_id_or_name> <state>
```

It writes a new `_lifecycle` record, clears a lost transition and resets every
limit's count. Use it after `lifecycle_changed` or `lifecycle_transition_lost`,
once you know the behavior's real state. It works through serve with `write` on
the behavior (`admin` for a restricted type).
