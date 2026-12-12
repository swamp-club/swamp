---
audience: maintainer, extension-author
enables: [behaviors, workflows]
last-verified: 2026-12-12 @ 707f122e
---

# Lifecycles

A lifecycle is a state machine on a behavior type. It lists the states a
behavior can be in and which method moves it from one state to the next. Swamp
refuses a mutating method run from the wrong state and records each transition
as versioned data. There is no new primitive, extension kind or store.

## Status

A type may declare a lifecycle, under the flag. Registration validates it and
refuses an invalid one with `lifecycle_invalid`, listing every issue. The gate
is enforced: a mutating method run from the wrong state is refused. No
transition is written yet, so every behavior of a lifecycle type stays in
`initial` unless its `_lifecycle` record already exists. Everything else on this
page is planned. The module is `src/domain/models/lifecycle.ts`, registration is
`ModelRegistry.register` in `src/domain/models/model.ts`, and the gate is in
`MethodExecutionService.executeWorkflow` in
`src/domain/models/method_execution_service.ts`.

## The lifecycle block

A type declares one lifecycle:

```typescript
lifecycle: {
  states: ["draft", "in_review", "approved"],
  initial: "draft",
  final: ["approved"],
  transitions: {
    submit: { from: ["draft"], to: "in_review" },
    approve: { from: ["in_review"], to: "approved" },
    reject: { from: ["in_review"], to: "draft" },
  },
}
```

- `states` lists every state once.
- `initial` is the state of a behavior with no record yet.
- `final` lists end states.
- `transitions` maps a method name to the states it may run from and the state
  it moves to. `from` is a list of states or `"*"`. A transition with no `to`
  keeps the state.

A lifecycle is valid when its states are unique, `states` holds `initial` and
every final state, `initial` is not final, and every `from` and `to` names a
state. Every non-final state also needs a way out: a transition that may run
from it and moves to a different state. A transition that keeps the state does
not count.

## What final means

`final` means two things only. `"*"` never includes a final state. `behavior
get` reports the state as final. A transition that lists a final state in its
`from` may still run from it. That is how a method such as a restart moves a
behavior out of an end state.

## The record

Each transition writes a version of the reserved `_lifecycle` resource with
these fields: `state`, `previousState`, `method`, `lifecycleOwner` and
`transitionedAt`. `method` is null when the state was set by hand. With no
record, the behavior is in `initial`. The resource keeps its full history.

`lifecycleOwner` is the normalized type, or the extension, whose lifecycle wrote
the record.

## The gate

The gate decides each method run.

- A `read` or `list` method always runs and never moves state.
- A method with no kind is mutating.
- The run is refused with `lifecycle_changed` when the record's state is not in
  `states`, or its owner is not the lifecycle that applies now. `behavior
  lifecycle set` fixes it.
- A mutating method with no transition, or whose `from` does not hold the
  current state, is refused with `wrong_state`. The message lists the methods
  allowed from the current state.

The gate runs after the behavior lock is taken, before pre-flight checks and
before a step is sent to a remote worker. Skip-check flags do not bypass it.
Every caller holds the behavior lock around `executeWorkflow`, so the gate reads
the latest `_lifecycle` record under it. A type without a lifecycle, and a
`read` or `list` method, read nothing. A record that does not parse is refused
with `lifecycle_changed`. The worker's dispatched run is not gated again,
because serve gated the step before dispatch.

## The transition write

After a successful run, swamp writes one record if the transition has a `to`.
A transition with `to` always writes a new version, even to the same state. A
failed run writes nothing.

The data write and the record write are separate on most datastores. On every
datastore and placement, a run is refused when a successful transitioning run
is newer than the last `_lifecycle` record. `behavior lifecycle set` fixes it.
On a v3 datastore the record is also written in the run's commit.

## Setting state by hand

`behavior lifecycle set <behavior> <state>` writes a record with a null
`method`, under the behavior lock. It needs its own serve grant, because it
skips the gate. It is for behaviors that did work before their lifecycle
existed, and for runs that stopped before their record was written.

## Declaring a lifecycle

`SWAMP_EXPERIMENTAL_LIFECYCLES=1` controls only whether a lifecycle may be
declared. Without it, a type that declares one is refused when it loads, and
the message names the flag. A lazily loaded type keeps its catalog entry, so
every later load gives the same reason. Each extension file is refused on its
own, so other types in the same extension still load. An attached lifecycle
refuses its target's mutating methods with `lifecycle_invalid`. A declared
lifecycle is never silently ignored.

Remote workers run a dispatched type's bundle without registering it, so only
the orchestrator needs the flag.

An extension can attach a lifecycle to a type it does not own through
`export const extension`. A type's own lifecycle wins. Its `type` will take a
list of exact types, plus an optional selection by definition name or tag.

## Reading state

`behavior get` shows the state, `since`, whether it is final and the allowed
methods. `since` is the latest record's `transitionedAt`, or the definition's
creation time when there is no record. The CEL helper `model[name].state`
returns `initial` when there is no record. It reads state only when an
expression uses it.

## Why

A method names one target state in v1. A method with several outcomes is split
into one method per outcome.

The newer-run refusal holds on every datastore and on remote workers, where the
data and the record cannot share one write.
