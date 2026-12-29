# Lifecycle timers and triggers

Timers and triggers make a lifecycle act on its own: a timer runs a method when
a behavior has sat in a state too long, and a trigger runs one, or signals a
workflow, on a schedule or when a behavior reaches a state. Only `swamp serve`
fires them, on the serve that leads the datastore. Both are optional; a
lifecycle without them costs nothing. See [lifecycles.md](lifecycles.md) for
states and transitions.

## Contents

- [Declare a timer](#declare-a-timer)
- [Declare a trigger](#declare-a-trigger)
- [Send a workflow signal](#send-a-workflow-signal)
- [Load checks](#load-checks)
- [Where and how often they fire](#where-and-how-often-they-fire)
- [Stop them](#stop-them)
- [Known limits](#known-limits)

## Declare a timer

```typescript
lifecycle: {
  states: ["draft", "review", "escalated", "approved"],
  transitions: {
    submit: { from: ["draft"], to: "review" },
    escalate: { from: ["review"], to: "escalated" },
    approve: { from: ["review", "escalated"], to: "approved" },
  },
  timers: [{ in: "review", after: "72h", run: "escalate", maxLate: "1d" }],
},
```

- `in`: the state the behavior must be in.
- `after`: how long it must have been there (`30m`, `72h`, `7d`; at least `1m`).
  It counts from the `_lifecycle` record's `transitionedAt`, so every transition
  into `in` starts the clock again. A method with no `to` writes no record and
  leaves the clock running.
- `run`: a transition method that can run from `in` and leaves it.
- `maxLate` (optional): a firing later than this is skipped as `too_late`
  instead of run.
- A behavior with no `_lifecycle` record has no clock, so its timers are not
  armed until its first transition or `behavior lifecycle set`.
- An attached lifecycle may declare timers; they apply to every definition it
  selects.

## Declare a trigger

```typescript
triggers: [
  { on: { schedule: "0 9 * * 1" }, in: ["review"], run: "remind" },
  { on: { transition: { to: "approved" } }, run: "deploy" },
  {
    on: {
      transition: {
        type: "@acme/release",
        to: "shipped",
        target: "${{ self.globalArguments.change }}",
      },
    },
    in: ["approved"],
    run: "close",
  },
],
```

- `on.schedule`: a cron expression. It fires for every selected definition in
  one of the `in` states.
- `on.transition` without `type`: fires when this behavior reaches `to`, and
  runs `run` on the same behavior. It takes no `in`.
- `on.transition` with `type`: fires when a behavior of that other type reaches
  `to`. `target` is one `${{ }}` expression over that source behavior naming the
  definitions of this type to run on, when they are in an `in` state.
- `in` is optional: without it, a trigger fires from every state `run` may run
  from (`"*"` means every non-final state). An explicit `in` must be a subset.

## Send a workflow signal

A trigger takes `signal` instead of `run` to wake or start a workflow:

```typescript
triggers: [
  {
    on: { transition: { to: "approved" } },
    signal: {
      workflow: "deploy",
      key: "change-approved",
      scope: "${{ self.name }}",
      payload: { change: "${{ self.name }}", from: "${{ lifecycle.previousState }}" },
    },
  },
],
```

- `workflow`: a name or ID in the same workspace. `key`: the literal key its
  `wait_for_signal` step or `trigger.signal` declares.
- `scope` (optional): one `${{ }}` expression naming the item, for a workflow
  whose wait or trigger has a scope.
- `payload` (optional): each value is a literal or one whole `${{ }}`
  expression, never text around one.
- Expressions read only `self` and `lifecycle`, never `self.data`.
- `on` is a schedule (one signal per behavior in `in`, by default every state
  that is not final) or this behavior's own transition, never another type's.
- Upgrade every host first: an older swamp refuses the lifecycle, and serve
  holds signals while an instance too old for them is live.
- Grant the signal, since there is no default. Without it each firing is refused
  as `forbidden`, and a grant added later does not send it again:

  ```yaml
  grants:
    - subject: "service:lifecycle-trigger"
      effect: allow
      actions: [signal]
      resource: "workflow:deploy"
  ```

- Before relying on a trigger, run `swamp doctor extensions --server <url>`. It
  warns, without failing, of a missing or denied grant (`signal_grant_missing`),
  a workflow that does not exist or load (`signal_workflow_missing`) and a key
  the workflow does not declare (`signal_key_undeclared`). A local run cannot
  see serve's settings: it warns under auth mode `none` and for a grants file
  serve has not loaded, and misses `signal-requires-explicit-grant`.
- A signal that is lost is a warning in serve's log, `Lifecycle signal lost`,
  with the reason. The audit log has it too, when serve audit is on.
  `serve --json` prints a `{"kind":"lifecycle_signal_lost",...}` line instead,
  with `behaviorName`, `trigger`, `event`, `workflow`, `key` and `code`. One
  still unsent when serve stops is reported with the time by which serve must
  lead again (`sendableUntil`).
- Two signal triggers on one event send two signals. A run that waits once takes
  the first and refuses the second as `no_open_wait`.
- Editing `payload` sends nothing again. A new `workflow`, `key` or `scope`
  value also gets the transitions of the 15 minutes before serve restarts.
- A loop back to the same state through the workflow is allowed. It stops at the
  chain limit; give the transition a `limit` to stop it sooner.

## Load checks

An invalid timer or trigger stops the type loading with `lifecycle_invalid`,
listing every issue:

- Timers: `timer_state_unknown`, `timer_method_unknown`, `timer_not_from_state`,
  `timer_keeps_state` (it must leave `in`), `timer_after_invalid`,
  `timer_max_late_invalid`, `duplicate_timer`.
- Triggers: `trigger_state_unknown`, `trigger_method_unknown`,
  `trigger_not_from_state`, `trigger_keeps_state`, `trigger_cycle`,
  `trigger_schedule_invalid`, `trigger_target_missing`,
  `trigger_target_invalid`, `trigger_target_unexpected`,
  `trigger_in_unexpected`, `duplicate_trigger`.
- A `limit` that ends a trigger loop makes it valid, but its `then` must not
  lead back into the loop: give `then` a state that no timer or trigger returns
  from. Keep `times` under 10: a trigger fires on one behavior at no more than
  10 depths in one chain, so an unattended loop stops there, short of `then`.
- Signal triggers: `trigger_action_missing`, `trigger_action_both`,
  `trigger_signal_cross_type`, `trigger_signal_key_invalid`,
  `trigger_signal_scope_invalid`, `trigger_signal_payload_invalid`.
- A run started by a trigger chain more than 100 deep is refused with
  `trigger_chain_too_deep`. The chain's depth is kept on the lifecycle record,
  so it carries on across a serve restart or a new leader; a person's run starts
  a new chain. A trigger that would fire on one behavior at more than 10
  distinct depths in one chain is skipped as `trigger_chain_repeated`.
  `swamp doctor extensions` reports timer and trigger cycles and timers no
  transition can arm. It misses a loop that needs a timer, schedule or signal as
  well as triggers. Give a transition that can loop a `limit`.

`swamp behavior type describe <type>` shows a type's timers and triggers.

## Where and how often they fire

- Only the leading serve fires; the CLI and follower serves never do. A serve
  checks every 30 seconds.
- A timer runs as `service:lifecycle-timer` and a trigger as
  `service:lifecycle-trigger`. With token auth, both may run a behavior's method
  with no grant (`builtin:lifecycle-timer-default`,
  `builtin:lifecycle-trigger-default`), except on an admin-only type. A deny
  grant overrides either.
- A timer fires at most once per entry into its state: the firing is claimed,
  then runs under the behavior lock, and is skipped as stale if the behavior
  moved on. A firing that ran and failed is never retried; repair the behavior
  with `swamp behavior lifecycle set` (see [lifecycles.md](lifecycles.md)).
- A trigger fires at most once per event (schedule slot or source record); it
  may be missed but never doubled.
- After a restart or a leader change, an overdue timer fires once, late. Missed
  schedule slots are not caught up.
- Each firing, skip and failure is in serve's audit log.

## Stop them

- Off for a serve: `swamp serve --no-lifecycle-timers` and
  `--no-lifecycle-triggers`, or `lifecycle-timers: false` and
  `lifecycle-triggers: false` in `serve.yaml`. Restart serve to change them.
- Deny in a grants file; narrow `resource` to stop only some behaviors:

  ```yaml
  grants:
    - subject: "service:lifecycle-timer"
      effect: deny
      actions: [run]
      resource: "model:*"
    - subject: "service:lifecycle-trigger"
      effect: deny
      actions: [run]
      resource: "model:*"
  ```

## Known limits

- Firings run one at a time, so a slow method delays the others.
- A transition recorded through the leading serve reaches its transition
  triggers on the next tick (about 30 seconds), also for a behavior just
  created. Create a trigger's `target` before its source transitions: a target
  missing at that tick is skipped as `target_missing`. A transition written by
  another process, such as a CLI on a shared datastore, and any transition a
  timer waits on, is noticed within about five minutes.
- A new leader fires transitions from up to 15 minutes before it took the lead;
  one the previous leader already fired is not fired again. Each version of the
  record fires its triggers, newest 50 per look; a same-type trigger for a
  version the behavior already moved past is skipped as `stale`.
- A trigger's run that was denied, or a firing refused as
  `trigger_chain_too_deep`, is not tried again when the deny is lifted. Only a
  new leader within those 15 minutes picks it up; after that, run the trigger's
  method, or send its signal, by hand to move the behavior on. While a serve
  from before the limit was 100 leads, it refuses past depth 10, so upgrade
  every instance.
- A timer firing that fails before its method executes is tried at most three
  times (then after one and two minutes), each attempt audited; after that it is
  a failed firing to repair with `swamp behavior lifecycle set`.
- A signal that meets a datastore fault, a cap on signal-started runs, a busy
  item that already holds one, or an outdated instance is sent again for about
  15 minutes, then refused and audited. It can arrive after a newer one. A
  scheduled one still waiting when serve stops or loses the lead is refused
  then.
- No per-type pause yet; use the switches or a deny.
- A transitioning method placed on a remote worker is refused, so a firing
  always runs on the serve.
