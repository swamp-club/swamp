---
audience: maintainer, extension-author
enables: [behaviors, workflows]
last-verified: 2026-12-12 @ a2d99a91
---

# Lifecycles

A lifecycle is a state machine on a behavior type. It lists the states a
behavior can be in and which method moves it from one state to the next. Swamp
refuses a mutating method run from the wrong state and records each transition
as versioned data. There is no new primitive, extension kind or store.

## Status

Lifecycles are generally available. A type may declare a lifecycle, and
registration validates it and
refuses an invalid one with `lifecycle_invalid`, listing every issue. The gate
refuses a mutating method run from the wrong state, and each successful
transition is recorded. A lost transition refuses the next run. `behavior get`
and `type describe` show the state and the graph, and methods read
`context.lifecycle.state`, and expressions call `data.lifecycleState(name)`.
`behavior lifecycle set` repairs a behavior's state, in the repository or
through serve. An extension can attach a lifecycle to a type it does not own,
or to a list of types, and select definitions by name or tag. The module is
`src/domain/models/lifecycle.ts`, registration is `ModelRegistry.register` in
`src/domain/models/model.ts`, and the gate and the transition write are in
`MethodExecutionService.executeWorkflow` in
`src/domain/models/method_execution_service.ts`. Lifecycle code looks a type
up with `lifecycleTypeDefinition`, which loads every extension when the lazy
index does not know the type yet, so a repo extension type is never read as
lifecycle-less.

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
- `initial` is the state of a behavior with no record yet. It is optional and
  defaults to the first entry in `states`.
- `final` lists end states. It is optional. When it is left out, the final
  states are the states no transition leaves. A transition leaves a state when
  its `to` is a different state and its `from` lists the state or is `"*"`.
- `transitions` maps a method name to the states it may run from and the state
  it moves to. `from` is a list of states or `"*"`. A transition with no `to`
  keeps the state.
- A transition may add `limit: { times, then, resetOn? }`. The method may move
  the item to its `to` `times` times; after that, running it moves the item to
  `then` instead, and the body runs as normal. Entering a `resetOn` state sets
  the count back to zero. A limit needs a `to` (`limit_needs_to`); `then` must
  be a state (`limit_then_unknown`) other than `to` (`limit_then_is_to`);
  `resetOn` must name states (`limit_reset_unknown`) and not `to`
  (`limit_reset_is_to`). `then` counts as a way out of each `from` state. The
  limit object is strict: a key it does not list is refused.
- A transition may add `requires: { when, message? }`: one `${{ }}` CEL
  expression the gate checks after the state check, under the behavior's lock.
  It may read only the behavior: `self` (id, name, version, tags, global
  arguments without sensitive ones), `self.data["<instance>"]` (the latest
  version of its own instance: `attributes`, `version`, `createdAt`; missing is
  null; sensitive fields stay vault references), `lifecycle` (`state`,
  `previousState`, `since`, `counts`) and `args` (this run's arguments without
  sensitive ones). Any other root is refused at load (`requires_root_refused`),
  as is text that is not one parsing expression or a `self.data` index that is
  not a literal (`requires_invalid`). The gate reads only the instances the
  expression names, and parses arguments only when it reads `args`. It checks
  the condition only for a mutating method whose state check passed,
  including one that keeps the state; a read or list method never checks it,
  and a run its limit redirects skips it so `then` is always reachable. False
  refuses the run as `requires_not_met` with the message; a throw, a result
  that is not a boolean, or arguments that do not parse (reported through
  `maskRefusedIssues`) refuse it as `requires_failed`. Both are the run's
  `errorCode`, never a search `reason`. The expression is evaluated with
  `secretResult: refuse`, in `src/domain/models/lifecycle_requires.ts`.

`states` and `transitions` are required: they are the lifecycle. A
transition's `from` is required too. It is the one field with a natural default
that has none: a default of "every state" would let a method whose `from` was
forgotten run from anywhere, which is the opposite of what a gate is for.

The defaults are applied when the lifecycle is parsed, so `behavior get` and
`type describe` show the effective `initial` and `final`. A lifecycle that
writes both means exactly what it meant before they became optional.

When `final` is left out, two rules of explicit final states still apply to the
derived ones. A `"*"` transition, such as one with no `to`, does not run from a
derived final state. And if the first state has no way out, it is derived final
and the lifecycle is refused as `initial_is_final`.

A lifecycle is valid when its states are unique, `states` holds `initial` and
every final state, `initial` is not final, and every `from` and `to` names a
state. Every non-final state also needs a way out: a transition that may run
from it and moves to a different state. A transition that keeps the state does
not count. A lifecycle that leaves out `final` always meets this rule, because
its final states are exactly the states with no way out.

## What final means

A final state is never included in `"*"`, needs no way out, and is reported
by `behavior get` as final. `initial` cannot be final: a lifecycle that makes it
so is refused as invalid. Nothing else changes. A transition that lists a final
state in its `from` may still run from it. That is how a method such as a restart moves a
behavior out of an end state.

## The record

Each transition writes a version of the reserved `_lifecycle` resource with
these fields: `state`, `previousState`, `method`, `lifecycleOwner`,
`transitionedAt` and `runId`. `method` is null, and `runId` absent, when the
state was set by hand. With no record, the behavior is in `initial`. The
resource keeps its full history.

Two optional fields serve limits. `counts` holds, per method with a limit, the
times it moved the item to its `to`; each record starts from the previous one's
counts, drops a method whose `resetOn` holds the new state, and adds one when a
limited method reaches its `to`. `limited` is set when a run went to `then`. The
gate reads them from the one record, so it never walks history. A record with
no `counts`, written by `behavior lifecycle set` or by a binary from before
limits, starts every count again; a malformed `counts` reads as none rather
than making the state unreadable. A limited run carries the run tag
`swamp.lifecycle.limited=true` and logs one warning naming the method, its count
and the state it went to.

`_lifecycle` and `_lifecycle_intent` are reserved for a behavior whose type has
a lifecycle. Its methods cannot write them, `data delete` and `data rename`
refuse them, and a batch delete leaves them out. `behavior lifecycle set`
repairs them. Any other behavior can use these names as before.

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
the latest `_lifecycle` record under it. A type without a lifecycle reads
nothing. A `read` or `list` method reads only the record, for
`context.lifecycle`. A record that does not parse refuses a mutating method with
`lifecycle_changed`; a `read` or `list` method still runs, without
`context.lifecycle`. The worker's dispatched run is not gated again,
because serve gated the step before dispatch.

## The transition write

After a successful run, swamp writes one record if the transition has a `to`.
A transition with `to` always writes a new version, even to the same state. A
failed run writes nothing. The record joins the run's unit of work, so on a v3
datastore it commits with the run's data.

If a nested run on the same behavior recorded a transition while this run's
body ran, this run writes nothing and logs a warning. The nested transition
stands.

## Lost transitions

Before a transitioning method body runs, swamp writes a `_lifecycle_intent`
under the behavior lock: the run's id, the method, and its `from` and `to`. The
record the run writes carries the same id. When the body threw or never ran,
the intent is written again as settled, because the state did not move. A
failure after the body returned, such as a failed record write, leaves it
unsettled. A nested run on the same behavior that fails puts back the intent of
the run it interrupted, whose own body is still running.

The intent is durable before the body runs on every datastore. On v1 and v2 a
write is on disk at once. On v3 the intent does not join the run's unit of
work: the data repository's `saveNow` writes it and commits it at once as its
own commit, through the same direct append the workflow run checkpointer uses,
and so does the settled intent. The run's data and its `_lifecycle` record
still commit with the run's unit. An append that comes back `queued` (the
commit outbox, while serve is unreachable) counts as durable, as it does for the
checkpointer. If the commit fails, the intent is settled and the run fails
before its body. Every wrapper of the data repository, such as the composite a
run's ephemeral data uses, forwards `saveNow`.

The gate refuses a mutating run with `lifecycle_transition_lost` when the latest
intent is unsettled, no record carries its run id, and that run is not still
running in this process. That is a run whose body returned but whose record was
never written: the process stopped, or the record write failed. The work is not
run again until `swamp behavior lifecycle set <behavior> <state>` names the real
state, and the refusal prints that command with the behavior's name.

The record is written last, after the run's output is marked succeeded and a
`delete` method's deletion markers are written, so a failed record write leaves
those in place.

A remote step whose method has a `to` is refused before dispatch with
`lifecycle_remote_unsupported`, on every datastore. The orchestrator cannot tell
whether a worker started a body that failed to report back, so it could neither
settle nor keep the intent truthfully. A remote step whose method has no `to`,
and a `read` or `list` method, run remotely as before.

A run of a mutating method with a `to` reads the intent and writes it, and
writes it again only when the body threw; on v3 each of those writes is one
extra commit. A mutating method with no `to` reads
the intent. A `read` or `list` method reads the record and nothing else, and a
type without a lifecycle reads and writes nothing extra.

Timers and triggers that run a lifecycle's methods under serve are proposed in
[lifecycle timers and triggers](./lifecycle-timers-triggers.md). Finding
behaviors by state is proposed in
[finding behaviors by lifecycle state](./lifecycle-state-search.md).

## Known limits

Each of these fails closed: the next run is refused rather than repeated.

- A transitioning remote step is refused. Supporting it needs a record of the
  dispatch that the worker acknowledges before the body runs.
- A `swamp` subprocess that runs a mutating method on the same behavior, from
  inside a transitioning method, is refused as a lost transition. Runs in
  flight are known only within one process.
- A nested run on the same behavior that fails after its body returned leaves
  its own intent unsettled. The enclosing run's record then carries a different
  run id, so the next run is refused.
- Two nested runs on the same behavior started together, such as a body that
  awaits two `runModel` calls on itself at once, both pass the gate from the
  same state. One records its transition and the next run is refused.

Static detection limits do not fail closed. The catalog reads an attaching
extension statically. A lifecycle supplied only through a spread, a computed
key, or an export assigned from a name declared elsewhere is invisible to it,
and so is a `type` list that is not a literal: then only the type the row is
filed under is expected. If such an extension also fails to load, the types the
catalog does not expect are not refused.

## Setting state by hand

`swamp behavior lifecycle set <behavior> <state>` writes a `_lifecycle` record
with a null `method` and the current state as `previousState`, then settles an
unsettled intent. It reports that run as a cleared lost transition only when no
record carries its run id, the rule the gate and `behavior get` use through
`isUnrecordedIntent`; an intent its record answers is settled silently. A
record that cannot be read gives a null `previousState`, and an intent that
cannot be read is replaced by a settled one, since either would otherwise refuse
every run. It runs under the behavior lock. The state must be
one of the lifecycle's `states`, and a behavior whose type has no lifecycle is
refused. It clears `wrong_state`, `lifecycle_changed` and lost-transition
refusals alike, and may move a behavior out of a final state. Its record has no
`counts`, so it resets every limit's count; there is no option to keep them. Each use is a new
version, so the history keeps every repair. The record is written before the
intent is settled, so a crash between them keeps the refusal, and the command
can run again.

With `--server`, or a serve URL in the environment, it sends the serve message
`model.lifecycle.set`.
Serve authorizes it as `write` on the behavior, which `run` never implies and an
integration's ceiling never allows; a restricted or control-plane type needs
`admin`. Serve takes the same behavior lock a method run takes, so a repair
never interleaves with a run, and the message is a confirmed write a follower
forwards to the leader. It is not sync-gated at dispatch, because the lock's own
sync gate is not reentrant. Its audit category is `admin`, as for `model.edit`
and `model.delete`. Its code is `src/libswamp/models/lifecycle_set.ts`,
`setLifecycleState` in `src/domain/models/lifecycle_store.ts` and
`handleModelLifecycleSet` in `src/serve/handlers/model_handlers.ts`.

## Declaring a lifecycle

A type that declares an invalid lifecycle is refused when it loads, with
`lifecycle_invalid` listing every issue. A lazily loaded type keeps its catalog
entry, so every later load gives the same reason. Each extension file is refused
on its own, so other types in the same extension still load. An invalid attached
lifecycle refuses its target's mutating methods with `lifecycle_invalid`. A
declared lifecycle is never silently ignored. `lifecycle` is a reserved
property on model, behavior and extension exports.

## Attaching a lifecycle

An extension can attach a lifecycle to a type it does not own through
`export const extension`, with the same `lifecycle` block a type declares.
`methods` is optional, so an extension can attach only a lifecycle.

Its `type` may be a list of exact types: the lifecycle attaches to each. No
patterns: a type is loaded only when it is named. A list is refused without a
lifecycle, or with methods, checks or resources, which take a single type. The
catalog files the extension under its first type and records the whole list in
`lifecycle_targets`, read with the flag; every listed type expects it, and
loading any of them loads it. Only the export's own `type` key is read, and the
type the row is filed under is always expected, so a misread fails closed.

An optional `select`, beside `lifecycle`, chooses definitions: `name`, a pattern
with the rules of access grants (exact, `*`, or a trailing `*` prefix), and
`tags`, every one of which a definition must carry with that value. With both,
both must match. Without `select`, the lifecycle applies to every definition of
every listed type. A `select` without a `lifecycle` is refused.

Resolution is per definition: `resolveLifecycle(type, definition)` keeps a
type's own lifecycle first, drops attached lifecycles whose `select` misses the
definition, and reads nothing when none is left. Two or more left refuse that
definition with `lifecycle_invalid` naming them; definitions only one selects
are unaffected. Two attached lifecycles without a `select` overlap on every
definition, so only they are listed in the member-collision report. An
attaching extension the catalog expects but that did not load has an unknown
`select`, so it refuses every definition of every type it targets.

When a definition's name or tags change so a different lifecycle selects it,
its records refuse with `lifecycle_changed` through the owner check until
`behavior lifecycle set`. When no lifecycle selects it any more, it is ungated
and its records are kept, as when an attaching extension is removed: telling
the two apart would mean reading the records of every unselected definition.
This is deliberate: renaming or retagging a definition out of every `select`
ungates it and keeps its records, so a definition no lifecycle selects never
costs a read. `behavior lifecycle set` on such a definition refuses with
`lifecycle_not_selected`, naming each attached lifecycle's `select`.
The `_lifecycle` reservation stays per type: the writer knows only a behavior's
id, so a type with any lifecycle, own or attached, keeps the names for all its
definitions.

`type describe` shows an attached lifecycle's `select`. When two or more
attach and one selects, `lifecycle` is left out and `attachedLifecycles` lists
each with its owner and `select`.

The owner of an attached lifecycle is the attaching extension: its name for a
pulled extension, such as `@acme/change`, or else its source path relative to
the repository, with forward slashes, such as `extensions/models/change.ts`.
Renaming that file changes the owner, so the next mutating run is refused with
`lifecycle_changed` until `behavior lifecycle set`.

A type's own lifecycle always wins. An attachment to such a type is ignored,
with a load warning naming both. Otherwise exactly one usable attachment
applies. Every other case refuses the target's mutating methods with
`lifecycle_invalid`, and read and list methods still run. Nothing is chosen
silently and no target is left ungated:

- two extensions attach lifecycles to one type. The refusal names both, and the
  member-collision report lists a `lifecycle` member;
- the attached lifecycle is invalid. The refusal lists its issues;
- the catalog knows the extension attaches a lifecycle, but it did not load:
  refused for its `minSwampVersion`, or failing to import.

Method output cannot write `_lifecycle` or `_lifecycle_intent` for a type with
an attached lifecycle, as for an own one. Writers, `data delete` and `data
rename` all decide through `lifecycleReservesName`.

`behavior get` and `type describe` show an attached lifecycle and its owner, or
the reason it cannot be used. `data.lifecycleState` throws `lifecycle_invalid`
for it, never null. `behavior lifecycle set` refuses it.

The extension catalog records which add-ons attach a lifecycle, so the refusal
holds before, and without, the add-on loading. Two `bundle_types` columns hold
this: `attaches_lifecycle`, and `lifecycle_fingerprint`, the source fingerprint
it was read at. The flag is trusted only while that fingerprint is the row's
`source_fingerprint`. Otherwise the loader reads it again from source when it
registers the catalog. `upsert` never names the two columns, so an older binary
sharing the checkout reads and writes the catalog as before. A source it
re-indexes moves only the fingerprint, and the flag is read again. The same pass
fills the columns in a catalog from before them. Each row is written on its
own, so an interrupted pass resumes on the next open, and a second pass writes
nothing. The static check counts a top-level `lifecycle` key of the
`export const extension` object, whatever its value. A key in a comment, a
string or a nested object, such as an argument named `lifecycle`, does not
count, so a broken add-on that only mentions one never refuses its target.
A catalog row in a failure state may carry no type, so its source is read
every time. A write of the flag that fails, as on a busy catalog, is retried
on the next open.

Resolution reads only memory: the catalog's expected attachers and the
attachments recorded as add-ons load, both held by `ModelRegistry`. A type
nothing attaches to costs two map lookups and no read.

Removing the extension removes the attached lifecycle and ungates the type, as
removing a type's own lifecycle does. Its `_lifecycle` records stay. Attaching
the same owner again resumes from them, and a different owner gives
`lifecycle_changed` until `behavior lifecycle set`.

## Reading state

`behavior get` adds a `lifecycle` block for a behavior whose type has a
lifecycle: `state`, `since`, `isFinal`, `allowedMethods`, and `owner`, whose
lifecycle applies (the type, or the attaching extension), with the attached
lifecycle's `select` when it has one. Each allowed method
has a `to` list, empty when the method keeps the state, and only methods the
type has are listed. `since` is the latest record's `transitionedAt`, and null
before the first record, because a definition records no creation time. The
block costs one read of `_lifecycle` and one of `_lifecycle_intent`, and runs no
method or check. A behavior without a lifecycle gets no block and no extra
read, so its output is unchanged. An allowed method with a condition carries
`requires: true`; the condition is not evaluated there.

`swamp behavior lifecycle check <behavior> <method_name>` says whether a run
started now would pass the gate: the state check, then the condition, with the
code and message a run would get. It takes no lock, so its answer is a
snapshot the gate decides again when the method runs. It is CLI only.

`behavior get --with-lifecycle-graph` (serve: `withLifecycleGraph` on
`model.get`) adds `graph` to the block: the applying lifecycle's states,
`initial`, `final`, transitions, timers and triggers, in the shape `type
describe` shows, built from the lifecycle this behavior's name and tags select,
so it never names one that does not apply. It is asked for, never default,
because `get` output is fed back to `edit`. It reads nothing more than the block
does.

`behavior lifecycle history <behavior>` (serve: `model.lifecycle.history`, under
`data:read` for apps) lists the behavior's transitions newest first: each
`_lifecycle` version's `version`, `state`, `previousState`, `method`,
`transitionedAt`, `runId`, `setByHand`, and `counts`, `limited` and `chain` when
present. `--limit` (1 to 500, default 50) and `--before <version>` page back,
and a reply's `nextBefore` is the next page's `before`. A version that cannot be
read is listed as unreadable, never dropped. It takes no lock, as versions are
append-only, and it is authorized as a read of the behavior's data, like `data
versions`, which reads the same records one at a time.

Every record swamp writes for a behavior's lifecycle is tagged with the
behavior's name, so `data query 'modelName == "<behavior>" && name ==
"_lifecycle"'` finds it. Records written before that fix are catalogued with an
empty name: a query by `modelName` misses them, and a behavior already in a
final state keeps its latest record unnamed until it is next set. They were not
backfilled. `data versions`, a query by `modelId` and `behavior lifecycle
history` read them all.

When the latest intent is unsettled and no record carries its run id, the block
has a `pendingTransition`: the method, its `from` and `to`, and when it started.
`behavior get` takes no lock, so this is either a run in progress or a lost
transition. If no run is in progress, its note gives the `behavior lifecycle
set` command that repairs it. A `_lifecycle` or `_lifecycle_intent` record that
cannot be read shows as `state: null` with an `error` that names it, never as
the initial state.

`type describe` adds a `lifecycle` block for a type with a lifecycle: its owner,
states, initial and final states, and each transition. It flags every mutating
method that has no transition, because such a method is always refused, and
every transition that names a method the type does not have.

Method bodies and checks read `context.lifecycle.state`: the latest record's
state, or `initial` before the first record. It is absent for a type without a
lifecycle. To set it, a `read` or `list` method on a lifecycle type reads the
record once. A remote step carries the state as the optional `lifecycleState`
field of the dispatch, and the worker gives it to `context.lifecycle`. A worker
that predates the field drops it. A step of a type without a lifecycle never
sends it.

Expressions call `data.lifecycleState(name)`: the latest record's state, or
`initial` before the first record, `null` for a type without a lifecycle, and an
evaluation error naming the record when it cannot be read. A record the gate
would refuse with `lifecycle_changed` (a state the lifecycle no longer has, or a
record by another lifecycle) raises that same refusal, through the gate's own
`decideTransition`. It is a function on the `data` namespace rather than a field
on `model[name]`, because the `model` map is built eagerly and a field there
would read every behavior's record, and rather than a new root, so
`${{ lifecycle.* }}` text another system owns stays foreign. It reads only when
called, once per call, in both expression contexts and in workflow `guard:`
conditions; see `data.lifecycleState()` in [expressions](expressions.md).

## Adopting existing behaviors

A type that gains a lifecycle already has behaviors with no `_lifecycle`
record, and without help they would all read as `initial`. A lifecycle may
declare an `adopt` function that gives such a behavior its real starting state:

```typescript
lifecycle: {
  states: ["draft", "in_review", "approved"],
  initial: "draft",
  final: ["approved"],
  transitions: { /* ... */ },
  adopt: async (context) => {
    const state = await context.readResource("state-main");
    return state?.phase; // a state from states, or undefined for initial
  },
}
```

- An attached lifecycle may declare `adopt` too. It reads the target type's
  existing data, which is how an extension gives a lifecycle to a type that
  already tracked its own state.
- `adopt` runs only when the behavior has no record. Once the first transition
  writes one, the record is the truth and `adopt` is never called again.
- Its context is frozen and holds the behavior's id and name and
  `readResource` for that behavior's own data. It has no write, vault or run
  handle, so `adopt` cannot change anything. It is given no vault: a resource's
  sensitive fields hold vault references, and `adopt` reads those references
  unresolved, never a secret value. A record whose sensitive-fields tag is
  malformed fails the read, so `adopt` fails closed.
- The gate, `behavior get`, `data.lifecycleState` and `behavior lifecycle set`
  use it. The first transition records the adopted state as its
  `previousState`, and `lifecycle set` uses it as the previous state too.
  `behavior get` marks such a state `adopted: true`.
- If `adopt` throws, or returns something that is not one of `states`, a
  mutating method is refused with `lifecycle_invalid`, naming the behavior and
  the reason. `behavior get` shows `state: null` with the error, and
  `data.lifecycleState` is an error. A `read` or `list` method still runs,
  without `context.lifecycle`. `behavior lifecycle set` still repairs the
  behavior, recording a null `previousState`. It never falls back to `initial`.
- A lifecycle without `adopt`, and a behavior that already has a record, read
  nothing extra.
- `adopt` must be a quick, pure read. A hanging `adopt` blocks that behavior as
  a hanging method would. It runs on read paths too, so a principal with only
  `read` triggers it through `behavior get`; that is the same trust as the code
  that runs when the type loads.
- The extension loader registers the validated export, so `adopt` is part of
  the lifecycle schema: a key the schema does not list would be dropped.
- A key the schema does not list, at the top level or on a transition, timer
  or trigger, is dropped and reported as `unknown_field` with its path (for
  example `transitions.approve.require`): an extension load warning, and a
  warning in `doctor extensions`. Nothing new is refused; an extra key inside
  a trigger's `on` was refused already and still is. See
  [lifecycle rules and events](./lifecycle-rules-and-events.md), slice 0.
- A swamp released before a lifecycle field drops it without a word, so
  `swamp extension push` makes `minSwampVersion` cover the fields an
  extension's lifecycles use. `LIFECYCLE_FIELD_RELEASES`
  (`lifecycle_field_releases.ts`, next to the schema) maps each field added
  after slice 0 to the release that added it. A field whose release is not
  pinned yet maps to `THIS_RELEASE`, which push replaces with the running
  binary's release: never older than the field, possibly newer until a later
  change pins it. A development build has no release to stamp, so it skips the
  check entirely and pushes `minSwampVersion` as written. Push loads
  each model bundle in the isolated bundle prober, as the loader does, and
  reads the fields its own or attached lifecycle uses. A missing
  `minSwampVersion` is filled in, in the archive manifest and the registry
  metadata alike, and push says so; one set too low is refused, naming the
  field and the release (`swamp extension quality` reports the same). A model
  bundle that will not load is refused only when its text mentions
  `lifecycle`. While the table is empty, push loads nothing; its first entry
  is `transition.limit`.
- Repo-local extensions have no manifest, so nothing checks their fields
  against a version: a team sharing one agrees a minimum swamp version. Serve
  always runs the current binary, so anything serve runs is gated. Binaries
  released before 2026-12-12 ignore `minSwampVersion` entirely; nothing can
  change a released binary.

## Why

A method names one target state in v1. A method with several outcomes is split
into one method per outcome.

An intent marker detects a lost transition without reading run history. The
per-run output record could serve, but reading it scans every output of the
type, and outputs expire with their method's retention, which would let a lost
transition through once its evidence was collected.
