---
audience: maintainer, extension-author
enables: [behaviors, workflows, serve]
last-verified: 2026-12-21 @ 062da7302
---

# Lifecycle rules and events

Proposed; slice 0a (`unknown_field` as a warning), L1 (reliable triggers), L2
(transition limits), L3 (transition conditions), the chain (bounding a chain,
points 1 to 4, with the depth backstop raised to 100), L4 (a trigger sends a
signal, and `doctor extensions` checks it can), L5a (the graph on
`behavior get`) and L5b (history) have landed. The push guard landed and was
then removed by the user's decision (see slice 0). This document extends
[lifecycles](./lifecycles.md) and
[lifecycle timers and triggers](./lifecycle-timers-triggers.md) so a lifecycle
can run a long process on its own: an item that moves through states over
hours or days, with people deciding some steps and swamp doing the rest.

It adds five things:

| # | What | In one line |
| - | ---- | ----------- |
| L1 | Reliable triggers | A transition trigger never misses a change because of when serve started or how often it looked. |
| L2 | Transition limits | A transition can happen at most N times, then the item goes to another state instead. |
| L3 | Transition conditions | A transition can declare a condition the gate checks before the method runs. |
| L4 | Transitions send signals | A trigger can send a workflow signal instead of running a method. |
| L5 | Lifecycles you can read | Apps and the CLI can read a lifecycle's states, transitions and history. |

Nothing here is specific to one use. The examples are a change request, a
deploy, an incident and a document review. A software factory is one process
built from these, and the [motivation](#motivation) says what it needed.

The signal side of L4 (swamp sending a signal itself, a signal starting a
workflow, one waiting run per item) is a separate document,
[signals](./signals.md). That document owns the contract L4 needs from it,
repeated here in [What L4 needs from signals](#what-l4-needs-from-signals).

## Contents

- [Motivation](#motivation)
- [Where things are today](#where-things-are-today)
- [Slice 0: refuse rules an older swamp would ignore](#slice-0-refuse-rules-an-older-swamp-would-ignore)
- [L1: reliable triggers](#l1-reliable-triggers)
- [L2: transition limits](#l2-transition-limits)
- [L3: transition conditions](#l3-transition-conditions)
- [L4: transitions send signals](#l4-transitions-send-signals)
- [L5: lifecycles you can read](#l5-lifecycles-you-can-read)
- [Surfaces](#surfaces)
- [Delivery](#delivery)
- [Decisions](#decisions)
- [Not in scope](#not-in-scope)
- [Why](#why)

## Motivation

A lifecycle already decides, inside the method run and under the behavior's
lock, which method may run next. Three things stop it running a long process
by itself:

1. **Rules live in method bodies.** "Approve only if the review found nothing
   serious" and "retry at most three times" are written as code in each method.
   Every type that needs them writes them again, and `type describe` can't show
   them.
2. **Nothing hears a transition except another lifecycle.** A trigger can run a
   method. It can't start or wake a workflow, so multi-step work can't follow a
   transition. A workflow can't loop, so "go back and try again" has to happen
   through the lifecycle, and nothing starts the work again.
3. **Triggers can miss changes.** A change made just before serve took the lead
   is never fired.

We found these by building a small software factory on swamp: work items with
two attached lifecycles, plans with their own lifecycle, adversarial reviewers
running in parallel through a workflow, and a cross-type trigger moving the
work item when its plan was approved. With a person driving through an agent,
the agent can start each workflow, so it works. With nobody driving, it stopped
after the first step. Every gap is general, and the examples below come from
elsewhere.

## Where things are today

Read this before changing anything. All paths are from the repository root.

**The definition.** `LifecycleDefinition` and `LifecycleDefinitionSchema` are in
`src/domain/models/lifecycle.ts` (lines 36–133).

- `transitions` is a record keyed by method name: one transition per method,
  with `from` (a list of states, or `"*"`) and an optional `to`
  (`transitionFor`, about line 280).
- The schema is **not strict**. An unknown key on a transition, or at the top
  level, is dropped silently. The comment above `adopt` says so.
- Graph rules are in `validateLifecycle` (about lines 639–731). It returns every
  issue at once, each with a code from `LifecycleIssueCode` (about line 248).
  Registration refuses an invalid lifecycle as `lifecycle_invalid`.
- Expression fields already exist: a trigger's `target` is checked at load with
  `matchSingleExpression` and `parsesAsCel`, and is never evaluated at load
  (`isTargetExpression`, about line 401).

**The record.** `LifecycleRecord` (`state`, `previousState`, `method`,
`lifecycleOwner`, `transitionedAt`, `runId`) and `LifecycleRecordSchema` (about
lines 135–154). The schema isn't strict either, so a new optional field on the
record is read by old and new binaries alike.

- Stored as the reserved resource `_lifecycle`, with every version kept
  (`writeStored` in `src/domain/models/lifecycle_store.ts`, about line 127, sets
  `garbageCollection: "1000y"`).
- `_lifecycle_intent` keeps one version and detects lost transitions.

**The gate.** `gateLifecycle` in `src/domain/models/method_execution_service.ts`
(about lines 1046–1167), called from the run entry point (about line 2038).
Callers hold the behavior lock, so what it reads can't change underneath it.
It runs before pre-flight checks and before dispatch to a remote worker, and
skip-check flags don't bypass it. In order, it:

1. resolves which lifecycle applies (`resolveLifecycle`);
2. reads the record, and runs `adopt` for a behavior with no record;
3. refuses a firing whose anchor is stale (compare-and-run);
4. lets `read` and `list` methods through;
5. reads the intent and refuses a lost transition;
6. calls `decideTransition` (`lifecycle.ts`, about lines 949–990), a pure
   function, and throws its refusal;
7. refuses a transitioning step with remote placement;
8. returns the run that `recordLifecycleTransition` (about line 1233) writes
   after the body succeeds.

**Triggers.** `LifecycleTriggerService` in
`src/serve/lifecycle_trigger_service.ts`, wired in `src/cli/commands/serve.ts`
(about lines 6436–6530).

- It runs on the leading serve only. It ticks every 30 seconds and rebuilds its
  view of every watched behavior every 10 ticks
  (`LIFECYCLE_TIMER_TICK_MS`, `LIFECYCLE_TIMER_REBUILD_TICKS` in
  `src/serve/lifecycle_timer_service.ts`).
- `#observe` (about lines 214–270) compares each behavior's latest record
  version with the last one it saw. A newer version is a transition.
- Each firing is claimed once in the control-plane store under
  `trigger-fires/<behavior>/<trigger>/<event>`, where the event for a
  transition is `v<record version>` (`triggerFireKey`,
  `src/serve/lifecycle_trigger_claims.ts`). Claims live four hours
  (`FIRE_CLAIM_TTL_MS`, `src/serve/fire_claim_ttl.ts`).
- Permission is checked as `service:lifecycle-trigger`
  (`createBehaviorRunAuthorizer`). Firings are audited
  (`auditLifecycleTriggerEvent`), and a chain stops at depth 100
  (`MAX_TRIGGER_DEPTH`, `src/domain/models/lifecycle_trigger_firing.ts`).
- The only action is "run a method": `fire` calls `fireAsRegisteredRun`, then
  `executeMethodRunWithLock`.
- Cross-type targets are found by evaluating the trigger's `target` over the
  source behavior only (`src/serve/lifecycle_trigger_target_resolver.ts`, about
  lines 71–170). This is the model for every new expression in this document.

**What callers can read.** `lifecycleView` (`lifecycle.ts`, about line 1145)
builds what `behavior get` and the serve protocol's `ModelLifecycleData`
(`packages/client/protocol.ts`, about lines 1786–1818) show: the current state,
`since`, `isFinal`, `allowedMethods` (each with a `to` list), a pending
transition and timers. The full graph is only built for `type describe`
(`lifecycleGraph`, defined in `lifecycle.ts` and called from
`src/libswamp/types/describe.ts`). No protocol message returns history.

## Slice 0: refuse rules an older swamp would ignore

This comes first, because every later slice depends on it.

**The problem.** L2, L3 and L4 add fields to the lifecycle definition. A swamp
binary from before them drops unknown fields without a word. A deploy lifecycle
that says "at most three retries" would, on an older binary, retry forever, and
one that says "approve only if the review is clear" would approve anything.
That is the failure we least want: the gate looks present and isn't.

**What to do.**

1. **Make the lifecycle definition strict.** Add `.strict()` to the top-level
   object, the transition object, the timer object and the trigger object in
   `LifecycleDefinitionSchema`, on the object before its `.transform`. Only the
   lifecycle: the rest of a behavior type's definition is out of scope, to keep
   this change small. An unknown key becomes a load error with a new issue code
   `unknown_field`, naming the key and where it is (for example
   `transitions.approve.require`, which also catches typos). From this release
   on, a binary that doesn't know a field refuses the lifecycle instead of
   ignoring it.
2. **Protecting binaries that are already released: removed.** A push guard
   made `swamp extension push` fill in or refuse `minSwampVersion` from the
   lifecycle fields an extension uses, with a table from each field to the
   release that added it. It shipped and was then removed by the user's
   decision: swamp adds no `minSwampVersion` enforcement. A binary from before
   a field drops it without a word; an author who needs older swamps kept out
   sets `minSwampVersion` in the manifest, which the existing check honours.
   Extension versions already published with a filled-in `minSwampVersion`
   keep it.
3. **Warn first, always.** Strictness turns a lifecycle with an unknown key
   into a refused one, and a typo in a repo-local extension is invisible to any
   registry check. So slice 0 lands in two steps, each safe on main:
   - **0a, warn.** `unknown_field` is a load warning and a `doctor extensions`
     finding. Nothing is refused, so nothing that works today stops working.
   - **0b, refuse.** At least one release later, and only after `doctor
     extensions` over the registry's published lifecycle extensions is clean,
     `unknown_field` becomes an error. This is the one deliberate behavior
     change in this document and needs explicit sign-off before it lands.
**Done when.** 0a: a lifecycle with an unknown key loads, with a warning and a
doctor finding naming `unknown_field` and the path. 0b: it is refused as
`lifecycle_invalid` with `unknown_field`. Unit tests cover each object level.

## L1: reliable triggers

**The problem.** Three gaps in `#observe`:

1. **The first look after taking the lead fires nothing.** On the first
   rebuild, `#built` is false, so every record is stored as a baseline. A change
   made between serve starting and that rebuild is never fired. The existing
   check `transitionedAt >= #leadAt` only covers behaviors first seen *after*
   the first build.
2. **A change made by a person is noticed on the next rebuild**, up to about
   five minutes later. A change made by a trigger's own run is observed at once.
3. **Only the latest version is compared.** If a record goes from version 5 to
   7 between looks, the change to version 6 is never fired, even if a trigger
   was waiting for that state.

Example: a change request is approved seconds after serve restarts. The trigger
that should start the deploy never fires, and nothing reports it.

**What to do.**

1. **First look.** On the first rebuild after taking the lead, treat a record
   as new when its `transitionedAt` is at or after `leadAt - lookback`, where
   `lookback` is a fixed constant of 15 minutes, not a setting, and must stay
   below `FIRE_CLAIM_TTL_MS` (four hours). Firing again is safe: the claim key
   is per record version, so a change the previous leader already fired is
   skipped as claimed. Claims are kept in the control-plane store, which on a
   filesystem datastore is `FileSystemControlPlaneStore` under the repo's
   `.swamp` directory, so they survive a restart of a single serve too. Add a
   check that refuses to start if `lookback >= FIRE_CLAIM_TTL_MS`.
2. **Every version.** When the latest version is newer than the last one seen,
   read each version in between (`listVersions` and `getContent` on the
   `_lifecycle` resource) and offer each as its own event, oldest first. Cap the
   walk at the **newest** 50 versions per behavior per look, because recent
   states are the ones a trigger is most likely waiting for. Audit a
   `versions_skipped` event naming the versions dropped. Same-type `run`
   triggers keep their anchor rule: a firing for an older version is skipped
   as `stale`, because the behavior has moved on. The anchor is checked in
   `gateLifecycle`, so only an action that runs a method has one. Cross-type
   triggers and `signal` triggers (L4) have no anchor and fire for each
   version: a signal doesn't change the behavior, and a deploy that goes
   `failed`, `deploying`, `failed` between two looks must still send the
   signal for its second `deploying`.
   - **What each firing reads.** A cross-type `target` reads `self`, which is
     the behavior's definition (name, tags, global arguments), not its
     lifecycle record. A definition has no version per transition, so `target`
     always reads the current definition. Anything read from the record (the
     `lifecycle` root in L4's `scope` and `payload`) comes from the record
     version that fired, never the latest, so a firing never describes a state
     the item wasn't in. A scheduled firing has no record version, so it reads
     the current record.
3. **Notice a person's change sooner.** When a method run on this serve records
   a transition, have the run path tell the trigger service, and have it
   observe that one behavior on the next tick instead of waiting for the
   rebuild. A transition written by another process, such as a CLI writing to a
   shared datastore, is still found on the rebuild.

**Where.** `src/serve/lifecycle_trigger_service.ts`: `atLead`, `#rebuild` and
`#observe` (the condition at about lines 233–238). Add a version-range reader
next to `lifecycleTriggerRecordReader` in
`src/serve/lifecycle_trigger_wiring.ts`. For point 3, the transition record is
written in `recordLifecycleTransition` (`method_execution_service.ts`), which
counts it in the `lifecycle_runs.ts` process-runtime slot. That count calls the
listeners registered with `onTransitionRecorded`; serve registers one that calls
the trigger service's `noteTransition`, so every run path on the serve
(handlers, workflows, nested runs, timers, triggers) reaches it and the domain
imports no serve code. The service keeps the behavior marked until its record
version moves, because the notice can come before the run's unit of work
commits. A marked behavior created since the last rebuild is looked up by its
type and id (`lifecycleTriggerWatch`) and observed as first seen, and so is a
trigger's target the rebuild has not listed. A mark whose type declares no
trigger, and that no other type's trigger names, is dropped without reading the
repository.

**Update the docs.** The "Known limits" in
[lifecycle timers and triggers](./lifecycle-timers-triggers.md) list the
five-minute delay. Change them to say what still holds: changes written by
another process are found on the rebuild.

**Done when.** Unit tests on the service, using its injected `now`, `watched`
and `readRecord`, show:

- a change made after `leadAt` but before the first rebuild fires once;
- a change older than the lookback doesn't fire;
- a version that skips (5 to 7) fires for 6 and for 7, oldest first, for a
  cross-type trigger;
- more than 50 skipped versions fire the newest 50 and audit the rest;
- a same-type trigger for 6 is skipped as `stale`;
- a second serve taking the lead doesn't fire again, because the claim exists;
- a change recorded on this serve is observed on the next tick.

These tests poll with `waitFor` and never sleep.

## L2: transition limits

**The problem.** "At most three times, then stop for a person" can't be
declared. Today a method body would have to read the whole `_lifecycle`
history and count, because there's no counter. Without a limit, a process with
nobody driving can loop forever.

Examples:

- A deploy whose `retry` moves it from `failed` back to `deploying`. After
  three retries, it should go to `needs_attention`.
- A document whose `request_changes` sends it back to `draft`. After five
  rounds, it should go to `escalated`.

**The field.**

```ts
transitions: {
  retry: {
    from: ["failed"],
    to: "deploying",
    limit: { times: 3, then: "needs_attention", resetOn: ["deployed"] },
  },
}
```

- `times` is a whole number, 1 or more: how many times this transition may
  move the item to `to`.
- `then` is a state. Once `times` is used up, running the method moves the item
  to `then` instead of `to`. The method body runs as normal, because the limit
  changes where the item goes, not what the method does. A redirected run
  skips the transition's `requires` (L3): `then` is the escalation, and a false
  condition must never stop an item reaching it.
- `resetOn` is optional: a list of states. Entering any of them sets this
  method's count back to zero. Without it, the count lasts for the behavior's
  life.
- A transition with no `to` can't have a limit (`limit_needs_to`).
- `then` must be in `states` (`limit_then_unknown`) and must differ from `to`
  (`limit_then_is_to`).
- `resetOn` must not contain `to` (`limit_reset_is_to`): the count would reset
  on every run and the limit would never apply.
- Each `resetOn` state must be in `states` (`limit_reset_unknown`): a state
  that is not would never match, so the reset would silently never happen.
- `then` counts as a way out of each `from` state for the `no_way_out` rule.

**Counting.** Keep a running count on the record, so the gate reads one record
and never walks history:

```ts
interface LifecycleRecord {
  // existing fields...
  /** per method, the times it moved the item; only for methods with a limit */
  counts?: Record<string, number>;
  /** set when the item went to a limit's `then` instead of `to` */
  limited?: true;
}
```

- When writing a record, start from the previous record's `counts`. Drop the
  count for any method whose `resetOn` holds the new state. If the method that
  ran has a limit and the item moved to its `to`, add one to its count.
- A record written by `behavior lifecycle set` has no `counts`, so every count
  starts again. That is intended: it's the repair, and a person who sets the
  state by hand resets the limits. There is no option to keep the counts. Say
  so in the command's help.
- A binary from before L2 writes records without `counts`. That also resets the
  counts. Slice 0 is what keeps such a binary from running a lifecycle that
  declares a limit.
- `LifecycleRecordSchema` gains both fields as optional, and stays non-strict
  for records, because records are data written by other binaries.

**The gate.** `decideTransition` stays pure. It gains the record's `counts` and
returns either `{ outcome: "allowed", from, to }` or
`{ outcome: "allowed", from, to: then, limited: true }` when
`counts[method] >= times`. `gateLifecycle` passes `limited` through to the run,
and `recordLifecycleTransition` writes the updated `counts` and `limited`.

**What callers see.**

- `allowedMethods` already gives each method a `to` list. For a method with a
  limit, list `to` while the limit isn't used up, and `then` once it is, so a
  caller can tell where the next run goes.
- Add `limits` to the view:
  `[{ method, times, used, then, resetOn? }]`.
- `type describe` shows the limit on the transition.
- A run that hit its limit logs one warning line naming the method, the count
  and the state it went to. Its run record gets the tag
  `swamp.lifecycle.limited=true`.
- Triggers and timers on `then` fire as for any transition, so "escalate when
  the limit is reached" is a trigger on reaching `needs_attention`.

**Done when.**

- Unit tests cover the schema and each new issue code, including
  `limit_reset_is_to`; `decideTransition` with
  and without counts; the record write with `resetOn`; and the view.
- A property test, using a random sequence of method runs over a small
  lifecycle with a limit, shows: the count never exceeds `times`; the item never
  reaches `to` through the limited method after the limit is used up; and
  entering a `resetOn` state always sets that count to zero.
- An integration test runs a real behavior through the method execution
  service with a real temp repo and checks that the fourth `retry` lands in
  `needs_attention`.

## L3: transition conditions

**The problem.** A transition can check only the current state. "Release only
if the release checks passed" and "close only if every linked task is closed"
are written inside each method, can't be seen in `type describe`, and are easy
to get wrong in one type and right in another.

**The field.**

```ts
transitions: {
  approve: {
    from: ["in_review"],
    to: "approved",
    requires: {
      when: "${{ self.data.review.attributes.blocking == 0 }}",
      message: "The review still has blocking findings.",
    },
  },
}
```

- `when` is one `${{ }}` expression whose CEL parses, checked at load the same
  way as a trigger target (`requires_invalid` otherwise). It is never evaluated
  at load.
- `message` is optional text for the refusal. Without it, the refusal quotes
  the expression.
- It applies only to mutating runs that pass the state check. A `read` or
  `list` method never evaluates it.
- A transition with no `to` may have a condition. Guarding a method that keeps
  the state is still useful, for example "add a comment only while the item
  isn't locked".
- **It refuses when false.** This is the opposite of a workflow step's `guard`,
  which skips the step when true. The name `requires` is chosen so the two
  aren't confused.

**What the expression can read.** Only what belongs to the behavior, so the
answer can't change between the check and the run, because the behavior's lock
is held:

| Root | Holds |
| ---- | ----- |
| `self` | `id`, `name`, `version`, `tags`, `globalArguments` with sensitive fields removed (as `visibleGlobalArguments` does for trigger targets) |
| `self.data["<instance>"]` | The latest version of the behavior's own data instance: `attributes`, `version`, `createdAt`. Missing data reads as `null`, never an error. Sensitive fields stay as vault references and are never resolved. |
| `lifecycle` | `state`, `previousState`, `since` and `counts` from the current record |
| `args` | The method arguments of this run, after parsing, with sensitive fields removed |

Instance names usually have hyphens (`state-main`), and CEL can't use dot
access for those, so write `self.data["state-main"].attributes.blocking`. Dot
access (`self.data.review`) works only for a name that is a plain identifier.
The index must be a string literal: a computed index such as
`self.data[args.name]` is refused at load as `requires_invalid`, because the
gate reads only the instances it can name before evaluating.

Any other root (`data`, `model`, `env`, `vault`, `inputs`) is refused at load
with `requires_root_refused`, using `expressionRoots` as the trigger target
resolver does. Reading other behaviors' data is out for now (see
[Decisions](#decisions)): those behaviors aren't locked, so the answer could
change between the check and the run. If it's allowed later, it is a new root,
not a change to these.

**Evaluating it.**

- Evaluate it in `gateLifecycle` **after** `decideTransition` returns
  `allowed`, so a run in the wrong state never evaluates it and gets the usual
  `wrong_state` refusal. `decideTransition` stays pure and knows nothing about
  conditions.
- A run L2 redirects to a limit's `then` (`limited: true`) skips the
  condition, so the escalation state is always reachable.
- Use the same evaluator the trigger target resolver uses
  (`ExpressionEvaluationService(...).passEvaluatorFor` with
  `secretResult: "refuse"`).
- Build `self.data` lazily: read an instance only when the expression names it,
  by dot access or a literal index. Extend what `expressionRoots` reports so it
  gives both forms. The gate then stays as cheap as today for a transition
  without `requires`.
- An expression that throws, or returns anything other than `true` or `false`,
  refuses the run as `requires_failed` with the error. It never allows the run.
- A false result refuses it as `requires_not_met` with the message.
- Both are new codes in `LIFECYCLE_ERROR_CODES`, reported as the run's
  `errorCode`, which is a plain string. They are **not** added to
  `ModelSearchItem.lifecycle.reason`: that is a closed enum in
  `src/serve/reply_schemas.ts`, so an older client would reject a reply from a
  newer serve carrying them, and it says why a behavior's lifecycle is unusable,
  not why one run was refused.

**Triggers and timers.** A firing whose condition is false is a skip, not a
failure, audited with reason `requires_not_met`. Add that reason to
`TIMER_SKIP_REASONS` (`src/domain/models/lifecycle_timer.ts`);
`TRIGGER_SKIP_REASONS` already includes every timer reason.

Both timers and triggers fire through `fireAsRegisteredRun`, which turns a gate
refusal into an outcome with `timerFireOutcome` and its table `SKIPPED_BY_CODE`
(`src/serve/lifecycle_timer_wiring.ts`). A code in that table is a skip: the
claim is kept and nothing is retried. Any other refusal before the method runs
is retried twice, after 60 and 120 seconds. Map the `requires_not_met` code to
the `requires_not_met` reason there, which covers both services. Leave
`requires_failed` out of the table.

- A trigger skips that event.
- A timer is not retried: its claim is spent, so it fires again only when it is
  next due, that is, when the item enters its state again. Retrying would refire
  a false condition on every tick.
- A condition that throws (`requires_failed`) is a failed firing before the
  method ran, so it gets the two retries above, then stops.

**What callers see.**

- `allowedMethods` keeps listing a method whose state check passes. Each entry
  gains `requires: true` when it has a condition, without evaluating it, so a
  read stays cheap and can't leak data.
- `type describe` shows the expression and message.
- Add `swamp behavior lifecycle check <behavior> <method>`, which evaluates the
  condition now and says whether it would pass and why. It takes no lock:
  behavior locks are exclusive, and holding one would block real runs. Its
  answer is a best-effort snapshot, and the gate decides again when the method
  runs. It supports both log and json output. It is a CLI command only for
  now; a serve message for apps can follow if asked for.

**Done when.**

- Unit tests cover load checks (parse, refused roots, computed index refused)
  and evaluation: true, false, throws, not a boolean, missing data, a
  hyphenated instance read by literal index, sensitive argument removed.
- A run redirected to a limit's `then` succeeds while its condition is false.
- An integration test runs a real method through the gate with the condition
  true, then false, and checks the refusal code, the message, and that the body
  didn't run on false.
- A test confirms the gate reads no data for a transition without `requires`,
  and evaluates nothing for a run refused as `wrong_state`.
- A timer whose condition is false is skipped and not refired on the next tick.

## L4: transitions send signals

**Status.** Landed. A trigger takes `run` or `signal` (`TriggerSchema`),
`signalIssues`
(`src/domain/models/lifecycle_signal.ts`) checks the signal at load, and serve
gives the trigger service its real `SignalSender`. `fireTrigger` and
`authorizeTriggerFiring` (`src/serve/lifecycle_trigger_actions.ts`) choose by
action, `evaluateSignal` (`src/domain/models/lifecycle_signal.ts`) evaluates
`scope` and `payload`, and `triggerSignalKey`
(`src/serve/lifecycle_trigger_claims.ts`) derives the idempotency key.

**The problem.** A trigger can only run a method. Multi-step work belongs in a
workflow, and nothing can start or wake one when an item changes state. A
workflow can't loop, so "go back and try again" can only come from the
lifecycle, and nothing then starts the work again.

Examples:

- A change request reaching `approved` should start the deploy workflow.
- An incident reaching `resolved` should wake the communications workflow that
  is waiting to send the all-clear.
- A deploy going back to `deploying` after `retry` should start the deploy
  workflow again.

**The field.** A trigger gains a second action. Exactly one of `run` and
`signal` is given (`trigger_action_missing` or `trigger_action_both`
otherwise):

```ts
triggers: [
  {
    on: { transition: { to: "approved" } },
    signal: {
      workflow: "deploy",
      key: "change-approved",
      scope: "${{ self.name }}",
      payload: {
        change: "${{ self.name }}",
        approvedBy: "${{ self.globalArguments.owner }}",
      },
    },
  },
]
```

- `workflow` names the workflow by name or id, in the same workspace. A signal
  can't reach another workspace. Load checks only that it's a non-empty string,
  because workflows load separately. A missing workflow is a firing error,
  audited and skipped.
- `key` is a literal wait key with the same rules as a workflow wait key
  (`isWaitKey`, `src/domain/signal_form.ts`), or `trigger_signal_key_invalid`.
  It names which signal of the workflow this is.
- `scope` is optional: one expression over the source behavior. It picks which
  waiting run, or which item, the signal is for. Its meaning comes from the
  signals document (one waiting run per item). Load checks that it is one
  expression that parses and reads only what it may
  (`trigger_signal_scope_invalid`).
- `payload` is optional: an object whose values are literals or `${{ }}`
  expressions over the source behavior. The workflow's wait or start schema
  checks it when it arrives. Load checks that it is plain data no deeper than a
  signal may be, and its expressions as it does the scope's
  (`trigger_signal_payload_invalid`).
- Expressions in `scope` and `payload` see only `self` and `lifecycle` (as in
  L3, without `args`, since no method ran). `self` is the behavior's current
  definition. `lifecycle` is the record version that fired, not the latest, as
  in L1. For a scheduled signal, which has no record version, it is the current
  record.
  - Unlike L3's, `self` has no `data`: an instance belongs to neither the
    definition nor the record version that fired. `self.data` is refused at load.
  - The definition is read again as the signal is sent, because the one the
    trigger service watches is only as new as its last rebuild.
  - A payload value is a literal or exactly one expression, at any depth. Text
    mixed with an expression, and an argument that is itself an unevaluated
    expression, fail the firing (`payload_failed`), so expression text is never
    sent. `scope` must give a non-empty string (`scope_failed`).
- **Which `on` a signal works with.**
  - **This behavior's own transition:** yes. As today, it takes no `in`: it
    fires in `to`.
  - **A schedule:** yes. It sends one signal per selected behavior per slot,
    told apart by `scope`. `in` defaults to every state that isn't final.
  - **Another type's transition:** refused (`trigger_signal_cross_type`). On a
    cross-type trigger, `in` and `target` refer to behaviors of the declaring
    type, but a signal goes to a workflow, so neither has a meaning. To signal
    when a behavior of type B reaches a state, declare a same-type trigger on B.
- Load checks that only make sense for a method are skipped for a `signal`
  trigger: `trigger_method_unknown`, `trigger_not_from_state`,
  `trigger_keeps_state` and `trigger_cycle`.
- **Loops are accepted.** Without `trigger_cycle`, a workflow a signal started
  can move the same behavior back to the state that sent the signal. That is
  the point of L4 ("go back and try again"). L2 limits bound such a loop in the
  lifecycle, and [Bounding a chain](#bounding-a-chain) stops one with no limit.
- A `signal` trigger fires for every record version, with no `stale` check (see
  L1).

**Firing.** Everything around the action stays the same: noticing the change
(with L1), the claim per event, the depth limit, auditing and the leader-only
rule. Only the action changes:

- Permission is checked as `service:lifecycle-trigger` for the `signal` action
  on that workflow (resource `workflow:<name>`), not for `run` on the behavior.
  Service principals have no `signal` grant by default, so an operator grants
  it. This is deliberate: a lifecycle starting workflows is an operator's
  choice.
- The check is made by the delivery path, not by the trigger wiring.
  `deliverSignalForCaller` already resolves a name or an id
  (`resolveWorkflowTarget`, `resolveWorkflowTargetById`) and checks `signal`
  against the workflow's canonical name, so a grant on the name matches a
  trigger that gives the id. The wiring passes the `workflow` string through
  unchanged and makes no permission check of its own on it.
- `doctor extensions` warns when a `signal` trigger's workflow has no `signal`
  grant for `service:lifecycle-trigger`, because every firing would otherwise
  be denied, and seen only in serve's log and audit. `checkSignalTriggers`
  (`src/libswamp/extensions/doctor_signal_triggers.ts`) reports three advisory
  findings per type and trigger: `signal_grant_missing` (no grant, or a deny,
  on the workflow or on another with its id), `signal_workflow_missing` (absent,
  or its file does not load) and `signal_key_undeclared` (neither a wait step
  nor `trigger.signal` has the key).
  - It decides as delivery does, on the canonical name, but asks the decision
    service directly, so doctor writes no denial to the audit log.
  - Over `--server` it uses that serve's auth mode, grants and signal rule. A
    local run cannot see them: it takes grants from the datastore and assumes
    they are enforced and that `run` implies `signal`, and its message says so.
  - Doctor must run when the datastore cannot be resolved, so a local run opens
    it only when a loaded lifecycle has a signal trigger, and a failure is a
    `SignalTriggerCheckSkipped` warning.
- **The signal's idempotency key comes from the event.** The claim key itself
  can't be used: it contains `/` and may contain `%`, and a signal's
  idempotency key is 1 to 128 letters, digits, dots, colons, hyphens and
  underscores (`isIdempotencyKey`, `src/domain/workflows/signal_wait.ts`). One
  function, next to `triggerFireKey`, derives
  `lt:<behaviorId>:<triggerEventId>:<event>`, whose middle part hashes the
  trigger's `on` and, for every signal trigger after the first with the same
  `on`, its position among them (`signalTriggerPosition`), and uses
  `lt:` followed by a sha256 of them when that is longer than 128 or has any
  other character. The same firing always gets the same key. Delivery
  compares keys within one workflow, key and scope value, so a trigger edited
  inside the lookback reaches an item it already signalled as a `duplicate`. The
  claim's trigger id leaves out the payload for the same reason, so two triggers
  that differ only in it are a `duplicate_trigger`. A new workflow, key or scope
  value is a new signal, sent for the last 15 minutes of events. If a firing is
  retried after the claim but before delivery, the signals side answers
  `duplicate`, so the workflow sees the signal once. A unit test checks every
  derived key passes `isIdempotencyKey`, schedule events included.
- **Two signal triggers on one event are two signals.** Their positions give them
  keys of their own, so the second is never answered as the first's
  `duplicate`, even when both reach the same item. Delivery decides what becomes
  of it: a workflow the signal starts runs once for each, and a run that waits
  once refuses the second (`no_open_wait`), which is warned of as lost. The
  position is fixed when the firing is made. Adding, removing or moving a signal
  trigger shifts those after it, but a trigger that is otherwise unchanged still
  holds its claim. Only one moved and given a new workflow, key or scope text in
  the same edit can signal an item again, for the last 15 minutes of events.
- The chain carries into the workflow: see
  [Bounding a chain](#bounding-a-chain).
- Audit events: `behavior.lifecycle.trigger.signalled`, with the workflow, key,
  scope value and the result the signals side returned (`accepted`, `held`,
  `started`, `duplicate`, `refused`).
- **What an operator sees.** Serve's audit log is off by default, so every signal
  that is lost, refused for good or stopped by a chain limit, is also a warning
  in serve's log. A transition's signal still unsent when serve stops, whether it
  waits to be sent again or was never tried, is warned of with the time by which a
  serve must lead for it to be sent. `serve --json` prints no log lines, so it
  prints each of these as a `lifecycle_signal_lost` line instead, with
  `sendableUntil` when a serve can still send it. An event already claimed is not
  reported, since this serve or a newer leader may have delivered it. Before it
  stops, a leading serve looks once more for signals that came due since its last
  tick. Each step of that report is bounded (`UNSENT_READ_LIMIT_MS`): a claim it
  cannot read in time counts as unclaimed, and a last look that runs out of time
  is a warning. A transition recorded after that look, by a run finishing while
  serve drains, is not reported. The next leader's lookback still sends its
  signal. A caller outside serve is told only `not_found` when it may not
  signal a workflow; the sender inside serve is told `forbidden`, with the grant
  to add.
- **What is tried again.** A refusal keeps its claim, so it is final. The
  exceptions stored nothing and may pass: `failed` (a datastore fault, or a send
  that threw), `busy` (a cap on signal-started runs), `already_pending` (the
  item's busy run already holds a signal) and a signal the fleet guard holds.
  Those release the claim and are sent again under the same key after 30
  seconds, then 1, 2, 4 and 7 minutes (`SIGNAL_RETRY_DELAYS_MS`), and never later
  than the lookback after the transition or slot. Then the claim is kept and the
  last refusal is audited. A new leader's lookback ends at the same age, so it
  takes over a transition's signal and offers none the old one had given up on. No leader offers a past schedule slot, so a
  scheduled signal still unsent when serve stops or loses the lead is audited as
  refused, as `aborted` if it was never tried. One due since the last tick is
  found at stop only. A
  send that serve's stop cancels releases its claim and uses up no try. A signal
  sent again can arrive after a newer one, and a burst past
  `--max-concurrent-signal-runs` whose runs outlast the tries loses the rest,
  audited.
- **An instance too old to carry the chain.** While one is live, no signal
  leaves (`createSignalFleetGuard`, `src/serve/signal_fleet_guard.ts`): a loop
  through it would not be bounded. Each serve advertises `lifecycle-signals-1` on
  its heartbeat, and a live heartbeat without it holds every signal as
  `instance_outdated`. Serve warns once, naming the instances, and a signal still
  held after the last try is refused. A fleet that cannot be read holds signals
  too. The hold is at the firing rather than a refusal at load because loading,
  which every CLI command does, cannot see the fleet, the fleet changes after a
  load, and a refused lifecycle stops every method that changes data. Builds from
  S1 up to L4b carry the chain without advertising it, so they count as too old.
  Only instances with a shared control plane write heartbeats, and a CLI on a
  shared datastore writes none, so upgrade every host before declaring a `signal`
  trigger. An older swamp refuses a lifecycle that declares one.

### Bounding a chain

**The problem.** Before this work, a chain of trigger firings stopped at depth
10 (`MAX_TRIGGER_DEPTH`). Two things were wrong with that for a process with
nobody driving:

1. **Depth is lost.** The run tag `swamp.lifecycle.trigger.depth` is written
   onto a trigger's run and never read. Depth lives only in `#depthByRun`, in
   memory on the leading serve, keyed by the runs the trigger service fired.
   A transition recorded by any other run starts again at depth 1, and so does
   every chain when the lead moves. A loop through a workflow, whose method
   steps have runs of their own, is not bounded at all.
2. **Depth counts length, not loops.** Every hop adds one. An automatic process
   of more than 10 steps (intake, plan, review, approve, build, verify, ship,
   with a retry on the way) is refused with no loop in it. A person's run
   already starts a new chain, so resetting there doesn't help when nobody is
   driving.

**What to do.**

1. **Put the chain on the record.** `LifecycleRecord` gains an optional
   `chain?: { id: string; depth: number }`. A trigger's run carries
   `swamp.lifecycle.trigger.chain` beside the existing depth tag, and
   `recordLifecycleTransition` copies both tags onto the record it writes. A
   run with no tags, such as a person's, writes no `chain`.
2. **Read it from the record.** `#observe` takes a firing's chain from the
   record version that fired: the same id, and depth plus one. A record with no
   `chain` starts one, with the id `<behaviorId>:v<version>` and depth 1.
   `#depthByRun` goes, so a chain survives a change of leader.
3. **Limit repeats, not length.** Refuse a firing when the same (behavior,
   trigger) would fire at more than 10 distinct depths in one chain, skipped
   with the new reason `trigger_chain_repeated`. A loop reaches a new depth on
   each lap, so it stops after 10 laps. Fan-in, where many sources fire the
   same trigger on one behavior at one depth, counts once and is never refused
   for fanning in. The depths are kept in the control-plane store under
   `trigger-chains/<chainId>/<behaviorId>/<triggerId>`, with the claim TTL, and
   are only written by the leader inside its tick, after the claim.
4. **Keep length as a backstop.** `MAX_TRIGGER_DEPTH` is 100, and
   `trigger_chain_too_deep` stays, for a chain that never repeats but never
   ends. The repeat limit landed first with the depth still 10; the raise
   followed as its own pull request, with explicit sign-off, because it lets a
   loop that stopped at depth 10 run up to 10 laps. A control-plane store that
   fails while counting follows the existing claim policy and fires anyway, so
   an outage never stops triggers.
5. **Carry it through a workflow.** A signal carries the chain id and depth on
   its receipt. Every method step the run it starts or wakes executes after
   that carries them onto its own method run, so a transition recorded inside
   the workflow continues the chain (see
   [carrying the chain](./signals.md#s1-swamp-sends-a-signal-itself)). This is
   a requirement of the `SignalSender` contract. Only a binary that carries the
   chain keeps it: an older one drops it, and the next transition starts a new
   chain at depth 1, so neither the depth limit nor the repeat limit bounds a
   loop that passes through it (see
   [the mixed-fleet note](./signals.md#s1-swamp-sends-a-signal-itself)).

Points 1 to 4 fix the existing triggers too, and can land in their own pull
request before L4 (see [Delivery](#delivery)). Point 5 is L4's.

**Done when.**

- A chain of 15 firings with no repeat runs to the end.
- A loop stops when the same trigger would fire at an 11th distinct depth,
  audited as `trigger_chain_repeated`.
- A chain of more than 100 firings with no repeat is refused as
  `trigger_chain_too_deep`.
- Fan-in of more than 10 firings of one trigger on one behavior at one depth
  all fire.
- A new leader continues a chain's depth and repeat counts.
- A transition recorded by a method step inside a signalled workflow (with a
  fake `SignalSender`) continues the chain.

**Trigger ids must not change.** A trigger's id is a hash of `triggerKey`
(`lifecycle.ts`, about line 429), which serialises
`[schedule, to, type, target, states, run]`. The claim keys use that id. Append
the `signal` part to the key **only when `signal` is present**, so every
existing `run` trigger keeps exactly the same id and claim keys across the
upgrade, and nothing fires twice. Add a test that pins the id of a `run`
trigger from before the change.

**Where.** `LifecycleTrigger`, `triggerKey` and its schema and validation
(`lifecycle.ts`); `triggerId` and `triggerLabel`
(`lifecycle_trigger_firing.ts`); the idempotency key function, next to
`triggerFireKey` (`lifecycle_trigger_claims.ts`); the `fire` and `authorize`
deps in
`src/cli/commands/serve.ts`; the audit in `trigger_audit.ts`; the stale skip in
`#offer` (`lifecycle_trigger_service.ts`). The service cannot be wholly unaware
of the action. It makes the stale check itself, reached from `#observe`, so it
skips that check for a `signal` trigger, and a signal firing carries no anchor.
It calls `authorize(firing)` before the claim and `fire(firing)` after it. The
wiring behind both chooses by action: `authorize` lets a signal firing through,
because the delivery path makes that check, and `fire` sends the signal. So a
signal the delivery path denies is refused after its claim, unlike a denied run,
and a grant made later does not replay it.

**Timers.** Not in this slice. A timer runs a method. "After 72 hours in
review, signal" is a timer that runs a method with no `to`, whose own trigger
sends the signal. If that turns out to be common, a timer `signal` action can
reuse everything here.

### What L4 needs from signals

The [signals](./signals.md) document provides one port that L4's wiring calls.
It owns the contract, and this copy is kept identical to
[its own](./signals.md#the-signalsender-contract): any change is made in both.
L4a is built against a fake of this port before the signals work lands:

```ts
interface SignalSender {
  send(request: {
    workflow: string;          // name or id
    key: string;               // literal wait key
    scope?: string;            // evaluated scope value, if any
    payload: Record<string, unknown>;
    idempotencyKey: string;    // derived from the trigger's claim
    sender: Principal;         // service:lifecycle-trigger
    chain: { id: string; depth: number }; // the firing's chain
  }, signal: AbortSignal): Promise<
    | { outcome: "accepted" | "held" }
    | { outcome: "started"; recorded: boolean }
    | { outcome: "duplicate"; recorded?: boolean }
    | { outcome: "refused"; code: string; message: string }
  >;
}
```

- It delivers through the same function as a person's signal over HTTP or the
  WebSocket ([S1](./signals.md#s1-swamp-sends-a-signal-itself)):
  `deliverSignalForCaller` (`src/serve/signal_delivery.ts`), the response audit
  and the run's continuation. The permission check, idempotency handling and
  audit are the same.
- `started` means the signal started a new run (S2 in signals, landed: a
  workflow's `trigger.signal` starts one when no run of the item is waiting).
  `accepted` means it woke a waiting run. `held` means it was kept for a wait that hasn't
  opened (`acceptEarly`). The outcome is derived from the delivery result as
  [S1](./signals.md#s1-swamp-sends-a-signal-itself) says, because a service
  principal usually cannot read the workflow and gets a receipt-only answer.
- `recorded` tells a run whose record exists from one that was only launched and
  may yet be lost. `started` is answered at once, so it is usually `false` then.
  A `duplicate` carries it when the earlier signal started a run. A sender that
  drops its own copy of an event on this answer drops it only when `recorded` is
  `true`; until then it sends again under the same key, after a delay and up to a
  limit of its own, since a run whose record was deleted reads `false` for good.
  The lifecycle trigger service does not read it: serve starts a lost run again
  itself.
- It must carry the chain id and depth onto the run it starts or wakes, and
  that run must carry them onto every method step it executes. A run a signal
  starts gets them as its `swamp.lifecycle.trigger.chain` and
  `swamp.lifecycle.trigger.depth` tags, and a held signal that starts a later
  run passes its own chain on. Without that, a
  loop through a workflow is not bounded (see
  [Bounding a chain](#bounding-a-chain)), so it is required.
- `workflow` is passed as given. The delivery path resolves a name or an id
  and checks permission on the canonical name.

## L5: lifecycles you can read

**The problem.** A caller can see a behavior's current state and the methods
allowed next, but not the lifecycle's full set of states and transitions, nor
the item's history. An app showing where items are in a process has to
hard-code the states and can't show a timeline. Only `type describe` shows the
graph, and the serve protocol has no way to get it.

**What to add.**

1. **The graph on `behavior get`, behind a flag.** Built. The graph is of the
   lifecycle that applies to the behavior, through `resolvedLifecycleGraph`,
   which `lifecycleGraph` also calls.
   - Add `--with-lifecycle-graph` to `swamp behavior get`, and
     `withLifecycleGraph?: boolean` to the serve `model.get` payload. Only on
     `get`, not on search or list.
   - When set, `lifecycle` gains `graph`: `states`, `initial`, `final`,
     `transitions` (each `method`, `from`, `to`, `limit`, `requires`), `timers`
     and `triggers`. Build it with the same `lifecycleGraph` function `type
     describe` uses. It lives in the domain (`lifecycle.ts`), so `behavior get`
     and serve import it from there with no new layer crossing.
   - It is behind a flag because `get` output is fed back to `edit`, and derived
     fields there must be asked for.
   - It is covered by the `catalog:read` app capability, the same as `model.get`
     today.
2. **History.**
   - A new read, `swamp behavior lifecycle history <behavior>`, with `--limit`
     (default 50) and `--before <version>`. Serve message:
     `model.lifecycle.history`.
   - It returns records newest first: `version`, `state`, `previousState`,
     `method`, `transitionedAt`, `runId`, `counts`, `limited`, and whether it
     was set by hand (`method == null`).
   - It reads `_lifecycle` versions under no lock. It is covered by `data:read`
     for apps, because it is the behavior's data.
   - Both output modes are required.
3. Add the new message to `AppRequestMap` and the capability table in
   [apps](../surfaces/apps.md). Bump the app platform version, as each
   addition there does.

**Built.** History shipped as planned, with `setByHand`, `chain` and
`nextBefore` in each reply, authorized as `data.versions` is. The live check
found `data versions` and `data get` read every version, and `data query` found
the records by name or `modelId` but not by `modelName`, because swamp's own
lifecycle writes carried no `modelName` tag. New writes now carry it; older
records were not backfilled.

**Check first.** `_lifecycle` is very likely already readable through `data
query` and `data versions`. The reserved name is only checked by writes,
delete and rename (`data_writer.ts`, `data_delete_service.ts`), and nothing in
`src/libswamp/data` filters it on read. Confirm with a live run. If it reads,
history is a convenience over a read that already works: say so in the docs,
and keep the dedicated read for its stable shape.

**Done when.**

- `behavior get --with-lifecycle-graph --json` matches `type describe`'s graph.
- History pages correctly across `--before`.
- An app test with `createMockHost` reads both.

## Surfaces

Every command supports log and json output.

| Surface | Change | Slice |
| ------- | ------ | ----- |
| Lifecycle definition | Strict; `limit`, `requires` on transitions; `signal` on triggers | 0, L2, L3, L4b |
| `type describe` | Shows limits, conditions and signal triggers | L2, L3, L4b |
| `behavior get` | `limits` in the lifecycle block; `requires: true` on allowed methods; `--with-lifecycle-graph` | L2, L3, L5 |
| `behavior lifecycle check <behavior> <method>` | New: would the condition pass, and why | L3 |
| `behavior lifecycle history <behavior>` | New: the item's transitions | L5 |
| `behavior lifecycle set` | Help says it resets limit counts | L2 |
| `doctor extensions` | Reports `unknown_field`; a trigger with `signal` whose workflow doesn't exist, doesn't declare the key, or has no `signal` grant for `service:lifecycle-trigger` | 0, L4c |
| Lifecycle record | `counts`, `limited`; `chain` | L2, chain |
| Run tags | `swamp.lifecycle.trigger.chain` | chain |
| `extension push` / `quality` | None: the push guard was removed by the user's decision; push never sets or refuses `minSwampVersion` for lifecycle fields | 0 (removed) |
| Refusal codes | `requires_not_met`, `requires_failed`, `limit` issue codes, `unknown_field` | 0, L2, L3 |
| Run tags | `swamp.lifecycle.limited` | L2 |
| Audit | `lifecycle.trigger.signalled`; skip reasons `requires_not_met`, `trigger_chain_repeated`; `versions_skipped` | L1, L3, L4a, chain |
| Serve protocol | `model.get` `withLifecycleGraph`; `model.lifecycle.history`; new codes in the protocol's code lists | L3, L5 |
| Skills | The swamp skill's behavior and extension references cover each field (load `skill-creator` before editing skills, then `deno fmt`) | each |
| Design docs | [lifecycles](./lifecycles.md) and [lifecycle timers and triggers](./lifecycle-timers-triggers.md) updated per slice; this document's status updated | each |

## Delivery

Each slice is one pull request through the issue lifecycle, with the usual
verification workflows. The order respects the dependencies:

| Order | Slice | Depends on | Size | Unblocks |
| ----- | ----- | ---------- | ---- | -------- |
| 1 | 0a: `unknown_field` as a warning | — | small | 0b |
| 2 | 0: push guard (landed, then removed by the user's decision) | 0a | medium | — |
| 3 | L1: reliable triggers | — | small–medium | any process with nobody driving |
| 4 | L2: `limit`, counts, gate, view, describe| 0a | medium | bounded retries |
| 5 | L3: `requires` | L2 | medium | rules as config |
| 6 | L5a: graph on `behavior get` | — | small | process views in apps |
| 7 | L5b: history | — | small–medium | timelines in apps |
| 8 | Chain: `chain` on the record and the repeat limit, depth still 10 | L1 | small–medium | long automatic processes; loops bounded across a change of leader |
| 9 | L4a: the sending side, inert. The firing, its idempotency key, the stale skip, `authorize` and `fire` by action, the audit, the chain passed to the sender. No lifecycle could declare a `signal` trigger until L4b | L1, chain | small–medium | L4b |
| 10 | L4b: the definition. `signal` accepted on a trigger, its load checks, holding signals while an instance that would drop the chain is in the fleet, the bounded retry, `type describe`, the real `SignalSender` (`createSignalSender`) built in `src/cli/commands/serve.ts` and wired | L4a, signals S1, S2 and S3 | medium | lifecycles starting and waking workflows |
| 11 | L4c: the `doctor extensions` warnings for a `signal` trigger | L4b | small | operators finding a missing grant |
| later | 0b: `unknown_field` refused | 0a, a release, a clean registry check, sign-off | small | full protection |
| landed | Depth backstop 10 → 100 | chain, a release, sign-off | small | processes longer than 10 steps |

**Every pull request lands on main without breaking anything.** Each is either
additive or inert until a later one turns it on. The two that change existing
behavior on purpose (0b and the depth raise) are separate, later, and need
sign-off. Every pull request passes the existing `swamp-uat` suite unchanged.

L1 and L5 can run in parallel with anything. L2 is one pull request: no method
has a limit until it ships, so there are no counts to write earlier. A record
without counts starts from zero, so the only cost of upgrading is one extra
round of retries for an item that was already retrying.

**Before the slices.** This document goes into `design/enablers/` in its own
docs-only pull request first, with a row in `design/README.md`, so every slice
can link to it.

**Issues.** One issue per slice, filed when that slice starts.

**Work that runs alongside.**

- **The [signals](./signals.md) work** provides the real `SignalSender`. L4a
  is built against a fake and lands inert. L4b merges only after signals S1, S2
  and S3 have landed.
- **"A person, not a token, decided"** is access-control work: a permission
  condition that can tell a sign-in from a token. It is filed as its own issue
  when someone picks that work up.

**Tests.** Follow AGENTS.md:

- Unit tests sit next to each file.
- The lifecycle is an aggregate, so L2 needs a property test.
- L1, L2 and L3 each need an integration test that wires the real method
  execution service, or the real trigger service, to a temp repo.
- A process that plays a second serve uses `startProcessHost`.
- No test sleeps; poll with `waitFor`.
- User-facing journeys, such as a CLI run hitting a limit, belong in
  `swamp-uat`, not here.
- Run the `*_rules_test.ts` architecture tests locally before verification.
  New error messages and new imports across layers trip them.

**For a coordinator.** Each slice above has a "Done when" list to use as its
acceptance criteria. Before starting L4a, confirm this document's
`SignalSender` contract still matches the one in
[signals](./signals.md#the-signalsender-contract). L4's
Done when items split by slice: the trigger id pin and the chain through a fake
sender belong to L4a, and a signal trigger that loads, describes and reaches a
real workflow belongs to L4b.

## Decisions

These were open and are now settled. Each is reflected in the slices above.

| Area | Question | Decision |
| ---- | -------- | -------- |
| Slice 0 | `minSwampVersion` not set | Removed by the user's decision: push never sets it |
| Slice 0 | `minSwampVersion` set too low | Removed by the user's decision: push never refuses it |
| Slice 0 | Rollout of `unknown_field` | Always a warning first (0a); an error (0b) at least one release later, after a clean registry check and sign-off |
| Slice 0 | Scope of strictness | The lifecycle definition only |
| Slice 0 | Older binaries and new lifecycle fields | They drop the field; swamp adds no `minSwampVersion` enforcement (the user's decision) |
| Slice 0 | How push sees the fields used | Removed with the push guard |
| L1 | Lookback | A fixed 15-minute constant |
| L1 | More than 50 skipped versions | Fire the newest 50; audit the rest |
| L1, L4a | What a firing reads | `self` is the current definition; `lifecycle` is the record version that fired, or the current record for a schedule |
| L1, L4a | A `signal` trigger for a version already passed | Fires; only a `run` trigger is skipped as `stale` |
| L2 | One pull request or two | One |
| L2 | `resetOn` contains `to` | Refused as `limit_reset_is_to` |
| L2 | `resetOn` names an unknown state | Refused as `limit_reset_unknown` |
| L2 | The release recorded for `transition.limit` | Removed with the push guard |
| L2 | `lifecycle set` resets counts | Yes, with no option to keep them |
| L2 | Limit used up | Redirect to `then`, rather than refuse the run |
| L2, L3 | A redirected run and `requires` | The redirected run skips the condition, so `then` is always reachable |
| L3 | Where the condition runs | After `decideTransition` allows the run |
| L3 | What a condition may read | The behavior's own definition, data, record and run arguments only |
| L3 | A condition on a transition with no `to` | Allowed |
| L3 | A timer whose condition is false | Skipped until next due, not retried; mapped in `SKIPPED_BY_CODE` |
| L3 | A condition that throws | A failed firing, retried twice like any refusal before the method ran |
| L3 | `lifecycle check` on serve | CLI only for now |
| L3 | `lifecycle check` and locks | No lock; a best-effort snapshot, decided again by the gate |
| L3 | Hyphenated instance names | `self.data["name"]`; a computed index is refused at load |
| L4a | Existing trigger ids | Unchanged: the signal part is added only when present |
| L4b | `signal` with a cross-type `on` | Refused as `trigger_signal_cross_type` |
| L4b | `in` for a scheduled signal | Defaults to every non-final state |
| L4a | Idempotency key | Derived as `lt:<behaviorId>:<triggerId>:<event>`, or `lt:` and a sha256 when it doesn't fit |
| L4a, L4b | Loops through a workflow | Accepted; bounded by L2 limits and the chain's repeat limit, which needs the `SignalSender` and every instance in the fleet to carry the chain |
| Chain | What bounds a chain | A (behavior, trigger) fires at no more than 10 distinct depths per chain, so fan-in is never refused; total depth stops at 100, raised from 10 with sign-off |
| L3 | Where the new refusal codes appear | The run's `errorCode` only; never `ModelSearchItem.lifecycle.reason`, a closed enum older clients enforce |
| Chain | Where depth lives | On the lifecycle record (`chain`), not in serve's memory |
| L4a | Permission when `workflow` is an id | Checked by the delivery path on the resolved canonical name; the wiring makes no check of its own |
| L4c | A signal trigger with no grant | `doctor extensions` warns |
| L4a | Scheduled signal trigger | One signal per behavior per slot, told apart by `scope` |
| L4b | Another workspace | Not allowed |
| L4b | An instance too old to carry the chain | Signals are held at the firing while it is live, not refused at load (the user's decision) |
| L4b | A trigger's payload is edited | Not part of the claim or the idempotency key, so no event is signalled again |
| L4b | Two signal triggers on one event | Two signals, each with its own idempotency key by position; delivery decides what becomes of the second |
| L4b | A signal that is lost | Warned of in serve's log as well as audited, and a `lifecycle_signal_lost` line under `serve --json` |
| L4b | A signal that could not be delivered | Sent again up to five times over about 15 minutes under the same key, then refused and audited |
| L4a | Default `signal` grant for `service:lifecycle-trigger` | None; an operator grants it |
| L5 | `counts` in history | Yes |
| L5 | `--with-lifecycle-graph` on search and list | No, `get` only |

## Not in scope

- **The signals work:** swamp sending signals, a signal starting a workflow,
  and one waiting run per item. That is [signals](./signals.md). L4b depends on
  its `SignalSender`.
- **Requiring that a person, not a token, made a decision.** That's access
  control: a condition field for how the caller signed in. It's needed alongside
  this work but belongs in [access control](./access-control.md).
- **Remote transitions.** A transitioning method still can't run with remote
  placement (`lifecycle_remote_unsupported`). Nothing here changes that.
- **More than one target state per method.** Still one transition per method.
  L2's `then` is a fallback for when a limit is used up, not a branch.
- **A timer `signal` action.** See L4.

## Why

Each addition keeps the rule the lifecycle already has: one gate, inside the
method run, under the behavior's lock, that nothing skips. Limits and
conditions are checked there, not in method bodies, so every type gets them the
same way and `type describe` can show them.

Signals are how a lifecycle tells a workflow something, rather than a trigger
that starts workflows directly. A person's decision already reaches a workflow
as a signal, with a checked payload, its own permission, idempotency and
audit. Making a transition reach a workflow the same way means one route, one
permission and one audit trail for both.

Slice 0 comes first because the other slices add safety rules. A safety rule
that an older binary silently drops is worse than no rule, because people
believe they have it.
