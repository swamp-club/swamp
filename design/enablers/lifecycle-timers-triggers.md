---
audience: maintainer, extension-author
enables: [behaviors, serve]
last-verified: 2026-12-21 @ cc46b0000
---

# Lifecycle timers and triggers

A lifecycle timer runs a method when a behavior has been in one state for a set
time: "in `review` for 72 hours, run `escalate`". A lifecycle trigger runs a
method when something outside the behavior happens: a schedule comes due, or
another behavior changes state. Both build on [lifecycles](./lifecycles.md).
A firing is an ordinary method run. It passes the same gate as a person's run,
so the lifecycle stays the one place that decides what may happen next.

## Status

Generally available; no environment flag. A lifecycle may declare `timers` and
`triggers`, and registration validates them (`validateLifecycle`,
`src/domain/models/lifecycle.ts`). The leading serve fires them:
`LifecycleTimerService` with its index (`src/serve/lifecycle_timer_service.ts`,
`src/serve/lifecycle_timer_index.ts`) and `LifecycleTriggerService`
(`src/serve/lifecycle_trigger_service.ts`), each method run under the behavior
lock (`executeMethodRunWithLock`, `src/serve/deps.ts`), with claims, audit
events and a default grant for each service principal. `type describe` shows
both, and `doctor extensions` reports their cycles.

An operator stops them with `swamp serve --no-lifecycle-timers` and
`--no-lifecycle-triggers` (or `lifecycle-timers: false` and
`lifecycle-triggers: false` in `serve.yaml`), or with a deny grant on
`service:lifecycle-timer` or `service:lifecycle-trigger`.

### Known limits

- Only the leading serve fires, one firing at a time, so a slow method delays
  the rest.
- A transition recorded by a run on the leading serve reaches the trigger
  service on its next tick, also for a behavior created since the last rebuild.
  A trigger on another type's transition resolves its `target` at that look, so
  a target created after it is audited as `target_missing` and not fired. A
  transition written by another process, such as a CLI on a shared datastore, is
  found on the next rebuild, so a transition trigger it arms can fire up to
  about five minutes late. Timers notice any person's transition on the rebuild.
- A new leader's first look fires transitions from up to 15 minutes before it
  took the lead (`LIFECYCLE_TRIGGER_LOOKBACK_MS`, below the four-hour claim
  TTL, or serve refuses to start); one the previous leader fired is skipped as
  `claimed`. A transition older than that, made while no serve led, is missed.
- A look offers at most the newest 50 new versions of one behavior's record;
  older ones are audited as `versions_skipped` and never fired.
- A timer that executed is never retried: its claim stays while its anchor is
  current. A firing whose lock could not be taken, or one aborted before it
  executed, is tried again on the next tick. Any other failure before it
  executed is tried twice more, after one and then two minutes, and then is a
  failed firing repaired with `behavior lifecycle set`. The attempt count is
  kept in memory, so a restart or a new leader starts it again. Without a
  control plane that can claim, this holds only within one process.
- Triggers are at most once. A schedule slot missed while no serve led is not
  caught up, and a lead starts from now, so a slot between taking the lead and
  the first tick is skipped.
- Each new leader audits a `too_late` skip again.
- Not built: a per-type pause, a timers block in `behavior get`, draining at
  shutdown (stop aborts a firing that has not executed), and remote
  transitions.

## Optional, and free when absent

`timers` and `triggers` are optional fields on a lifecycle. When a lifecycle
leaves them out, it has none. Declaring one is the opt-in.

A lifecycle without timers or triggers, and every type without a lifecycle,
costs nothing extra. It adds no index entries, no serve work and no reads. This
holds for serve and for every command. The timers slice pins it with a
read-count test, as lifecycles pin the cost of a type without a lifecycle.

## Timers

### Declaring a timer

A timer is declared on the lifecycle, next to its transitions:

```ts
lifecycle: {
  states: ["draft", "review", "escalated", "approved"],
  initial: "draft",
  final: ["approved"],
  transitions: {
    submit: { from: ["draft"], to: "review" },
    escalate: { from: ["review"], to: "escalated" },
    approve: { from: ["review", "escalated"], to: "approved" },
  },
  timers: [
    { in: "review", after: "72h", run: "escalate" },
  ],
}
```

- `in` is the state the behavior must be in.
- `after` is how long it must have been there, in the duration format the
  schedule `catchUp.maxDelay` already uses (`parseDataDuration`,
  `src/domain/workflows/schedule_catch_up.ts`).
- `run` names a transition method of the same lifecycle.

An attached lifecycle may declare timers too. They belong to the lifecycle, so
they apply to every definition the attachment selects, and `owner` is reported
as it is for the rest of the lifecycle.

### What load checks

`validateLifecycle` gains timer checks and keeps its rule of returning every
issue at once. Registration refuses an invalid lifecycle with
`lifecycle_invalid`, as it does today (`src/domain/models/lifecycle.ts`).

- `timer_state_unknown`: `in` is not one of `states`.
- `timer_method_unknown`: `run` is not a transition of the lifecycle.
- `timer_not_from_state`: the transition named by `run` cannot run from `in`.
  A `from` of `"*"` matches every state except a final one, as it does for any
  run.
- `timer_keeps_state`: the transition has no `to`, its `to` is `in`, or its
  limit's `then` is `in` and no `resetOn` state is. A timer must leave its state,
  so it can never re-arm itself.
- `timer_after_invalid`: `after` does not parse, or is shorter than the minimum
  of one minute.
- `duplicate_timer`: two timers share both `in` and `run`.

Several timers may share one state with different `after` values. The first to
fire leaves the state, so the others become stale and are skipped.

### What a timer measures from

A timer measures from the `_lifecycle` record: its `transitionedAt`, and the
record's data version, which is the anchor a firing carries. A transition with
a `to` always writes a new record, even to the same state, so every entry into
a state starts a new anchor. A method with no `to` writes no record, so it
leaves the clock running (`LifecycleRecord`, `src/domain/models/lifecycle.ts`).

A behavior with no record has no time to measure from. `since` is null before
the first record, because a definition records no creation time. Its state then
comes from `adopt`, or from `initial` (`LifecycleView`,
`src/domain/models/lifecycle.ts`). Such a behavior's timers are not armed. A
first transition, or `behavior lifecycle set`, which always writes a record,
arms them. This was [decided](#decided).

## Where firings run

Timers and triggers fire only under `swamp serve`, and only on the serve that
holds the datastore's writer lease. This is the rule scheduled workflows follow
today. `leadsScheduledFires` is true only for a serve that is not following and
holds the current writer lease (`src/cli/commands/serve.ts`). A follower never
fires. A leader that loses the lease shuts down and restarts as a follower, so
two serves never fire at once for long (`ServeLeadership`,
`src/serve/serve_leadership.ts`).

A `LifecycleTimerService` is owned the way `ScheduledExecutionLifecycle` owns
the scheduler. It is turned on when this serve starts to lead and turned off
when it stops (`src/serve/scheduled_execution_lifecycle.ts`). `swamp serve
--no-schedule` turns off scheduled workflows. `--no-lifecycle-timers` (or
`lifecycle-timers: false` in `serve.yaml`) turns off lifecycle timers, and
`--no-lifecycle-triggers` turns off triggers, under every auth mode: the
service is never built.

### Finding due timers

The service keeps an index of armed timers: behavior, timer, anchor version and
due time. It builds the index when the serve starts to lead, from the
`_lifecycle` record of each behavior whose type has timers. That costs one
record read per such behavior, once per rebuild. It refreshes a behavior after
each firing, and rebuilds every `LIFECYCLE_TIMER_REBUILD_TICKS` ticks. It checks
the index on a fixed tick of 30 seconds, so a firing can be up to one tick late.
With no type declaring timers, a rebuild lists and reads nothing.

A type's behaviors are its definitions under `models/` and its
auto-definitions, the ones running a method by type creates
(`findAllIncludingAuto`, `src/infrastructure/persistence/yaml_definition_repository.ts`).
A definition under `models/` shadows an auto-definition with its id, or one an
older swamp left under its name (swamp-club#6580), as every lookup does, and of auto-definitions sharing an id the one `findById`
reads is listed, so the index and the firing see the same definition. The
trigger service watches the same set. `behavior search --state` searches it too,
and plain `behavior search` with `--auto` (swamp-club#6152).

A transition can arrive without the timer service seeing it: a person's run
through serve, or a CLI run in another checkout of the same datastore. The next
rebuild picks it up, so such a transition delays a firing by at most about five
minutes. Until then the index may hold an old due time. That is safe: a firing
reads the latest record under the behavior lock, so an old entry is found stale
and skipped. A transition the service has not seen yet can only delay a firing,
never cause a wrong one.

### Restarts and leader changes

A timer needs no watermark. Its due time is a function of the record, so a new
leader rebuilds the index and finds the same due times. Anything overdue fires
once at lead, after pending runs are replayed and interrupted runs continue.
That is the order `atLead()` uses for the scheduler today
(`src/serve/scheduled_execution_lifecycle.ts`). A timer that was due while no
serve led fires late, once, and its audit event records how late. A timer with
`maxLate` skips a firing later than that, as `too_late`. This was
[decided](#decided).

### Claiming a firing

Before it runs a firing, the leader claims it with `putIfAbsent` on
`timer-fires/<behavior id>/<timer>/<anchor version>`. This mirrors the
scheduler's `fire-records/<workflow id>/<fire time>` claim. If a timer's claim
fails, or the store cannot claim, the firing runs anyway. Compare-and-run,
below, makes a second attempt harmless.

A firing whose method fails is not retried. Its claim is kept, so no serve fires
that anchor again, and the failure is audited as a firing with outcome
`failure`. A firing whose lock could not be taken, or one aborted before it
executed, gives its claim back and is tried again on the next tick. Any other
failure before the method executed, such as a datastore read that failed, gives
its claim back and is tried again after `LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS`
(one minute, then two), each attempt audited as a failed firing. After the last
attempt it keeps its claim, a failed firing a person repairs with `behavior
lifecycle set`. The wait runs from when the attempt failed, so a slow setup
does not use it up. The service authorizes a firing before it claims it, so a
refused firing holds no claim once its grant changes. The leader reaps a claim
only once it is past the fire-claim TTL and the index has read a newer record
for its behavior.
A behavior the index does not know, or could not read, keeps its claim. The
fire-record reaper lists only `fire-records/`, so it never touches a timer
claim.

A firing is a registered run, so shutdown keeps its writer markers and
`swamp cancel` reaches it. When serve stops, it aborts a firing in progress. A
firing aborted before it executed is tried again; one aborted after keeps its
claim and is audited as a failed firing, and a person repairs it with
`behavior lifecycle set`, as after a crash. Without a control-plane store that
can claim, nothing outlives the process: a restart or a new leader can fire a
failed firing again. Firings run one at a time, so a slow method delays the
others, and a `too_late` skip is audited again by each new leader. Triggers
follow a stricter rule, under
[Triggers are at most once](#triggers-are-at-most-once).

## Safety: compare-and-run

A firing is a method run, so the gate already refuses it from a state whose
transitions do not allow the method, with `wrong_state`
(`decideTransition`, `src/domain/models/lifecycle.ts`). That alone is not
enough. A method allowed from several states could still run from the wrong
situation. The behavior may have left `in` and come back, or reached another
state that also allows the method, after the timer was armed.

So a timer firing is compare-and-run. It carries its anchor: the expected
state `in` and the data version of the record it was armed from. Under the
behavior lock, before the method runs, the fire path reads the latest record.
If its state or its version differs from the anchor, the firing is stale. It
does not run, and it is recorded as skipped with reason `stale`. The gate
already runs under the behavior lock, so this check adds a field to the gate's
input, not a new lock (`MethodExecutionService.executeWorkflow`,
`src/domain/models/method_execution_service.ts`).

For timers, this makes a late, repeated or duplicated firing harmless for every
method:

- a duplicate firing finds the record the first firing wrote, and is stale;
- a late firing after the behavior moved on is stale, even if it came back;
- a firing while a transition is pending is skipped with reason
  `transition_pending`. A lost transition is never retried by a timer. It
  refuses the next run as today, until `behavior lifecycle set` repairs it.

One limit remains: side effects before the gate. The fire path writes nothing
before the gate, but resolving the method's inputs runs first. An input that
reads a vault or calls an extension's resolver does so before the firing is
found stale.

## Who a firing runs as

A timer-started run executes as a new in-process service principal,
`service:lifecycle-timer`, defined beside `SCHEDULER_PRINCIPAL` and
`WEBHOOK_PRINCIPAL`. No credential can be minted for a service principal, so it
exists only inside serve (`src/domain/access/service_principal.ts`). A
trigger-started run executes as `service:lifecycle-trigger`.

Authorization follows `createTriggerAuthorizer`. It decides once per run, when
the run starts executing, against current policy, so a replayed firing is
checked again. It allows everything under `authMode: none`, and otherwise asks
the decision service for the same action on the behavior that a person running
the method through serve needs. A lookup error refuses
(`src/serve/trigger_authorizer.ts`). Built-in defaults let
`service:lifecycle-timer` and `service:lifecycle-trigger` run any behavior's
method with no grant, so under token auth a timer or trigger fires where a
person without a grant could not. A deny on the principal overrides its
default, scoped to the behaviors an operator chooses, and an admin-only type
still needs `admin` on `access`, which neither default covers
(`builtin:lifecycle-timer-default` and `builtin:lifecycle-trigger-default` in
[access control](./access-control.md)).

The run records `initiatedBy` as the service principal and carries runtime tags
naming the timer and its due time, as scheduled runs carry
`swamp.trigger.scheduledFor` (`src/libswamp/workflows/scheduled_execution.ts`).

Audit events mirror the scheduler's `workflow.schedule.*` events, in the
`execution` category, with the behavior as the resource
(`src/serve/trigger_audit.ts`, `design/enablers/serve-audit.md`):

- `behavior.lifecycle.timer.fire`: timer, `in`, `run`, anchor version, due
  time, lateness and run id;
- `behavior.lifecycle.timer.skipped`: reason `stale`, `wrong_state`,
  `transition_pending`, `claimed`, `too_late`, `paused`, `remote_unsupported`
  or `requires_not_met` (the method's condition is false: the claim is kept and
  nothing is retried, so the timer fires again only when it is next due; a
  condition that cannot be evaluated is a failed firing, retried as any
  refusal before the method ran);
- `behavior.lifecycle.trigger.fire` and `.skipped`, the same for triggers, plus
  reason `claim_failed`.

A refusal is an `access` event with outcome `denied`, as `emitTriggerDenial`
writes for schedules today.

## Loops

Load refuses the loop a single timer could make: `timer_keeps_state` means a
timer always leaves its state. Cycles through several states remain possible:
`review` times out to `escalated`, and a timer on `escalated` returns to
`review`. A cycle like that may be intended, such as a reminder. Two rules bound
it instead of refusing it:

- The one-minute minimum `after` bounds how often any timer can fire.
- `doctor extensions` reports every endless cycle made only of timer edges, with
  the shortest time around it (`timerCycles`,
  `src/domain/models/lifecycle_doctor.ts`). A timer's edge goes to its
  transition's `to`, and to its `limit`'s `then`. A loop a limit ends is not
  reported, unless it enters a `resetOn` state; a loop through a limit's `then`
  is. The check judges the graph and does not count `times`, so it can report a
  loop that stops: one with a `resetOn` whose limit is used up before the reset,
  or one through a `then` that no run can reach. It misses a loop that needs a
  trigger or a person, such as one where only they reset the count.

Triggers can loop across types: a transition of A triggers B, whose transition
triggers A. Load cannot see every type at once, so a run carries a trigger
chain: an id and a depth, in the `swamp.lifecycle.trigger.chain` and
`swamp.lifecycle.trigger.depth` run tags. The transition the run records keeps
them as the record's `chain`, so a firing reads its chain from the record
version that fired, one deeper, and a chain survives a change of leader. A
record with no chain, written by a person, a timer or an older binary, starts
one at depth 1. A nested `runModel` run inherits its caller's tags, so a
transition it records continues the chain. Only a run started as
`service:lifecycle-trigger`, and runs nested in it, may carry a chain: the
chain tags on any other run are ignored, so a caller cannot set a depth that
stops other behaviors' triggers.

Two limits bound a chain (`src/domain/models/lifecycle_trigger_firing.ts`):

- **Repeats stop a loop.** A trigger that would fire on one behavior at more
  than 10 distinct depths in one chain (`MAX_TRIGGER_REPEATS`) is refused with
  `trigger_chain_repeated`. The depths are kept in the control-plane store, and
  a store that fails while counting fires anyway. A count idle for longer than
  the claim TTL, four hours, is deleted, so a loop with slower laps is stopped
  by depth instead.
- **Depth stops a chain that never repeats but never ends.** A run past a depth
  of 100 (`MAX_TRIGGER_DEPTH`) is refused with `trigger_chain_too_deep`. Depth
  is not a count of firings: a chain that branches fires several triggers at
  one depth.

A firing refused as `trigger_chain_too_deep`, or a `run` denied by a grant,
takes no claim, and the serve that refused it does not offer it again. Only a
new leader's first look does, and only for a transition in the last 15 minutes.
(A signal refused as `forbidden` keeps its claim, so no leader sends it.) So:

- **Raising the limit restarts chains.** The first leader with the higher limit
  carries on any chain the old one stopped in that time, a loop included.
- **In a mixed fleet the leader's limit applies.** Releases before the raise
  refuse past depth 10. If one leads, during a rolling upgrade or after a
  rollback, it stops every chain at that depth or deeper. A newer leader carries
  a chain on only if it takes the lead within 15 minutes of the chain's last
  transition; after that the chain stays stopped.
- **Lifting a deny restarts nothing.** A chain it stopped stays stopped until a
  new leader looks, within the same 15 minutes. The longer a chain, the likelier
  a deny lands in the middle of it.

To move a stopped chain on, run the refused trigger's method, or send its
signal, by hand; that starts a new chain at depth 1. Serve's audit log, off by
default, names the trigger. Without it, `behavior get` shows the state the
behavior stopped in, and `behavior type describe` the triggers on that state.

The service runs a chain's firings one after another inside one tick. An event
that arrives meanwhile waits for the whole chain, which can be 100 methods deep,
and of the slots one schedule passes meanwhile only the first fires. Keep the
methods of a long chain short.

`doctor extensions` also reports trigger cycles across the types it has loaded
(`triggerCycles`, `src/domain/models/lifecycle_doctor.ts`). It starts from every
move a trigger can make, and drops, until none is left to drop, each move the
others cannot make happen again: nothing reaches the state that fires it,
nothing brings the behavior back to a state it fires from, or its transition's
`limit` is used up and nothing enters a `resetOn` state. A cycle among the moves
left is reported; a chain that moves each behavior once and stops is not.

It judges types, not behaviors. It ignores `requires` conditions and the order
triggers fire in, so it can report a loop that stops. It follows only `run`
triggers on a transition, so it misses a loop that needs a timer, a schedule, a
signal or a person. The chain limits do not stop a loop through a timer either,
because a timer's run starts a new chain; the one-minute minimum `after` only
slows it. Loops within one type are left to load, which refuses them, one
through a limit's `then` included.

## Triggers

### Declaring a trigger

A trigger is declared on the lifecycle and names the method it runs:

```ts
triggers: [
  { on: { schedule: "0 9 * * 1" }, in: ["review"], run: "remind" },
  { on: { transition: { to: "approved" } }, run: "deploy" },
  { on: { transition: { type: "@acme/release", to: "shipped" } },
    in: ["approved"], run: "close" },
]
```

- `on.schedule` is a cron expression, validated with the same croner check as a
  workflow schedule (`WorkflowObjectSchema`, `src/domain/workflows/workflow.ts`).
  It fires for every selected definition in one of the `in` states.
- `on.transition` with no `type` fires when this behavior reaches `to`, and
  runs the method on the same behavior. It needs no expression and no `in`:
  the behavior is in `to` when it fires.
- `on.transition` with a `type` fires when a behavior of that other type
  reaches `to`. It runs the method on the definitions of this type that an
  expression over the source behavior names, such as a global argument holding
  the related definition's name, when they are in one of the `in` states. This
  was [decided](#decided). The expression is its `target`, one `${{ }}`
  expression, as a workflow step's `guard` and `forEach.in` are. Load checks
  only that it parses; it is never evaluated at load.
- `in` is optional. Without it, a trigger fires from the states `run` may run
  from, with `"*"` meaning every state that is not final, so it fires only where
  the gate would allow the method. An explicit `in` narrows that and must be a
  subset of those states. A same-type transition trigger takes no `in`: it fires
  in its `to`.

`type describe` shows triggers with the rest of the lifecycle.

A trigger on a schedule or on this behavior's own transition can send a workflow
`signal` instead of running a method: exactly one of `run` and `signal`. The
checks on `run` below do not apply to it, and it is refused on another type's
transition. See
[L4: transitions send signals](./lifecycle-rules-and-events.md#l4-transitions-send-signals).

Load checks a same-type transition trigger the way it checks a timer. The
transition named by `run` must be allowed from `to`. It must not have `to` as
its own `to`, or every run would reach `to` again and fire the trigger again:
`trigger_keeps_state`. A cycle made only of same-type triggers, where each
`run` reaches the next trigger's `to`, is refused as `trigger_cycle`. Both loops
are visible inside one lifecycle, so load refuses them rather than leaving them
to the depth limit.

A transition's `limit` counts in both checks:

- `then` equal to the trigger's own `to` is `trigger_keeps_state`: once the
  limit is used up, every run would fire the trigger again. It is accepted when
  `resetOn` holds that state, since the count is then always zero there and
  `then` is never taken.
- `trigger_cycle` first refuses a loop no limit can end: one with no limited
  step, or one through `to` states with a trigger that names its own type. Such
  a trigger runs on other definitions, whose counts load does not have.
- It then follows the other loops with the gate's own counts (`targetOf` and
  `nextLifecycleCounts`), from every state a trigger fires in and with each limit
  used up or not. A loop is refused when it returns to the same state with the
  same counts. A loop its limit ends is accepted. In an
  unattended one whose `times` is 10 or more, the repeat limit stops the firings
  before the item reaches `then`. A
  trigger that names its own type is followed as if it targets the item that
  fired it, when its method can run from that state.
- `times` has no upper bound, so that second step gives up on a start after a
  fixed number of steps, and altogether after a larger one. A loop longer than
  that, or any loop in a lifecycle with many such long ones, can go unreported;
  the chain limits still bound it.

Load reports every trigger issue at once, as it does for timers:
`trigger_state_unknown`, `trigger_method_unknown`, `trigger_not_from_state`,
`trigger_keeps_state`, `trigger_cycle`, `trigger_schedule_invalid`,
`trigger_target_missing`, `trigger_target_invalid`, `trigger_target_unexpected`,
`trigger_in_unexpected`, `trigger_signal_cross_type`,
`trigger_signal_key_invalid`, `trigger_signal_scope_invalid`,
`trigger_signal_payload_invalid` and `duplicate_trigger` (`validateLifecycle`,
`src/domain/models/lifecycle.ts`). A trigger with neither action or both is
refused earlier, with the shape (`trigger_action_missing`,
`trigger_action_both`). The cron check is the one a workflow
schedule uses (`src/domain/cron_expression.ts`).

### How triggers relate to workflow triggers

Workflow triggers stay as they are. A workflow schedule and a webhook route
still start workflows. A webhook can only run a workflow today: its route entry
names a workflow and nothing else (`WebhookEndpoint`, `src/serve/webhook.ts`).
A workflow remains the tool for anything with more than one step, and a
workflow step can already guard on `data.lifecycleState`.

A lifecycle trigger reuses the machinery, not the declaration:

- schedule triggers use the scheduler's cron evaluation, `fire-records` claim
  and `catchUp` policy (`src/domain/workflows/schedule_catch_up.ts`);
- transition triggers use the same claim records, keyed by the source record.

There is no webhook lifecycle trigger. A webhook keeps starting a workflow,
whose trigger inputs already map a payload to a definition and its inputs, and
a workflow step can run the method.

`on.transition` replaces the earlier idea of a serve `state` trigger. A trigger
on another type's transition is that idea, declared where the state machine
lives.

### Triggers are at most once

A trigger can be missed, but never doubled. A schedule trigger, and a
transition trigger on another type, have no anchor on the target behavior, so
compare-and-run cannot catch a second attempt. The gate refuses a method from a
state that does not allow it, but a method that writes no record, such as
`remind`, would run twice.

So a trigger runs only once its claim succeeds. The claim key is the event: the
schedule slot, or the source record that reached `to`. A trigger whose claim
fails or times out does not run. It is skipped with reason `claim_failed`, an
audit event records it, and `doctor extensions` counts such skips. This is the
opposite of a timer, which runs anyway because compare-and-run protects it.

A same-type transition trigger does have an anchor: the record that reached
`to`. It is compare-and-run as well. It is skipped as `stale` unless that record
is still the latest when it runs, so a late firing after the behavior moved on
does nothing.

Each look offers every record version newer than the last one seen, oldest
first, as its own event. A same-type trigger for a version that is no longer
the latest is skipped as `stale` without a claim. A trigger on another type's
transition fires for each version, resolving its `target` against the record
version that fired.

## Remote transitions

A transitioning remote step is refused today. Placement belongs to a workflow
step, never to a method or a type, and a firing runs its method directly on the
serve that fires it, so a firing never carries placement. `remote_unsupported`
stays a skip reason for the run that is refused anyway, and `doctor extensions`
has no remote check: nothing in a type says a method runs remotely. This
changes only if remote transitions are supported first
([lifecycles](./lifecycles.md), "Known limits").

## Surfaces

- `behavior get` adds `timers` to the lifecycle block: each timer with `in`,
  `after`, `run`, whether it is armed, and its due time. The log view shows the
  next timer and when it fires. The due time is computed from the record, so it
  shows outside serve too, with a note that only serve fires it.
- `type describe` adds `timers` and `triggers` to the lifecycle graph.
- `doctor extensions` reports endless timer cycles with the shortest time around
  each, trigger cycles across the types it has loaded, and timers no transition can
  arm. The commonest is a timer on the initial state that no transition returns
  to: it arms only after `behavior lifecycle set`. A state a transition limit's
  `then` can enter counts as entered; a `then` whose `resetOn` holds every state
  the transition runs from can never be taken, so it does not. These are
  advisory and never fail the run. Failed firings and skipped triggers are in
  serve's audit log, which doctor does not read: the audit sink is serve's, and
  may not be local.
- `behavior history` and the audit log show `initiatedBy` as the service
  principal.

## Delivery

Timers and triggers shipped behind one experimental environment flag each, and
general availability removed both, as it did for lifecycles. A lifecycle
without timers or triggers loads and prints exactly as before.

A swamp from before the timers slice does not refuse a lifecycle that declares
`timers`. Its lifecycle schema drops keys it does not know, so it accepts the
lifecycle, gates its methods, and the timers silently never exist. A swamp
from before the triggers slice does the same with `triggers`.

Serve resolves types on demand, so the timer service cannot find every type
with timers without importing every extension. The timer service slice adds an
additive catalog column for it, read statically from source like
`attaches_lifecycle` and trusted only while its fingerprint matches, with the
same limit for a lifecycle built through a spread.

## Decided

Each decision below has its reason.

1. **What a timer measures from with no record.** It is not armed until a
   record exists. A first transition or `behavior lifecycle set` arms it.
   Firing from a creation time would need a time no definition records. Firing
   from when a serve first saw the behavior would differ between leaders unless
   that moment were stored as new state.
2. **A very late timer.** By default it fires once however late, and the audit
   event records the lateness. "In `review` for at least 72 hours" is still
   true when it is late. A timer may set an optional `maxLate`, validated like
   `after`. A firing later than `maxLate` past its due time is skipped with
   reason `too_late`, and an audit event records it.
3. **Which triggers to support.** Schedule and transition triggers only.
   Webhooks keep starting workflows, because mapping a payload to a definition
   and its inputs is what workflow trigger inputs already do.
4. **How a transition trigger finds its definitions.** An expression over the
   source behavior, such as a global argument that names the related
   definition. Firing for every definition in the `in` states is simpler but
   rarely what a user means.
5. **Timer resolution.** A 30-second tick and a one-minute minimum `after`.
6. **Opting in and turning off.** Timers and triggers are optional, and
   declaring them is the opt-in. A lifecycle without them costs nothing. For
   operators, a serve-wide setting turns lifecycle timers off, mirroring
   `--no-schedule`. One type's timers and triggers can also be paused. The
   pause mirrors a schedule pause: a record in the control-plane store, keyed
   by the type, holding a bounded reason, who paused it, when, and an optional
   `until`, so every serve sharing the store sees it and it survives restarts.
   A schedule pause needs `write` on the workflow it resolves to. There is no
   type resource kind to grant on today (`ResourceKindSchema`,
   `src/domain/access/resource_selector.ts`), so the timers slice decides who
   may pause a type: `admin`, as `behavior lifecycle set` of a restricted type
   requires, or a kind-level check. Recommended: `admin`. A paused firing is
   skipped with reason
   `paused` (`SchedulePause`, `src/domain/workflows/schedule_pause.ts`;
   `ControlPlaneSchedulePauseRepository`,
   `src/infrastructure/persistence/control_plane_schedule_pause_repository.ts`;
   the pause handler in `src/serve/handlers/workflow_handlers.ts`).
7. **Principals.** One service principal for timers and one for triggers,
   scoped by grants. A principal per type would give finer audit, at the cost
   of many principals to grant.

## Why

Making a firing an ordinary method run keeps one gate. Timers and triggers add
no path that writes state directly, so everything the gate guarantees holds for
them. Compare-and-run closes the one gap the gate leaves for timers: a method
that is allowed from several states. Triggers without an anchor run at most
once instead, so a lost claim misses a firing rather than doubling it. Reusing
the scheduler's leadership rule, its claim records and its replay order means
high availability and restarts need no new coordination.
