---
audience: maintainer, extension-author
enables: [workflows, behaviors, serve]
last-verified: 2026-12-28 @ f1216bdea
---

# Signals

S1, S3 and S2 have landed. This document is the companion to
[lifecycle rules and events](./lifecycle-rules-and-events.md), whose L4 slice
builds on it.

Today a signal is how a person's decision reaches a waiting workflow. This
document makes signals the way swamp itself tells a workflow that something
happened, so a long process can run with nobody driving it. It adds three
things:

| #  | What                          | In one line                                                                |
| -- | ----------------------------- | -------------------------------------------------------------------------- |
| S1 | Swamp sends a signal itself   | Swamp's own services send a signal through the same path as a person.      |
| S2 | A signal starts a workflow    | A workflow can declare that a signal starts a run when none is waiting.    |
| S3 | One waiting run per item      | Many runs of one workflow wait on the same key, one for each item.         |

Together they close a loop. A lifecycle change on an item sends a signal for
that item. The signal wakes the item's waiting run, or starts one. The run's
steps move the item's lifecycle, and the chain of firings goes with them.

Nothing here is specific to one use. The examples are a change request, a
deploy and an incident.

## Contents

- [Where things are today](#where-things-are-today)
- [S1: swamp sends a signal itself](#s1-swamp-sends-a-signal-itself)
- [S2: a signal starts a workflow](#s2-a-signal-starts-a-workflow)
- [S3: one waiting run per item](#s3-one-waiting-run-per-item)
- [The SignalSender contract](#the-signalsender-contract)
- [Delivery](#delivery)
- [Decisions](#decisions)
- [Not in scope](#not-in-scope)
- [Why](#why)

## Where things are today

- A `wait_for_signal` step suspends a run until a payload arrives that passes
  the step's schema. The step's timeout is required and bounded.
- A signal is addressed by wait id, or by workflow and a literal `key`. One open
  wait of a workflow holds a key at a time. A second run that reaches the same
  key fails its wait as `wait_key_held`. Claims live in the control-plane store
  under `wait-keys/` (`claimWaitKey` in
  `src/domain/workflows/wait_key_claim.ts`).
- A `wait_for_signal` step under `forEach` cannot declare a key, because every
  iteration would claim the same one (`validateWaitKeys` in
  `src/domain/workflows/validation_service.ts`).
- Sending a signal needs the `signal` permission on the workflow. A signal may
  carry an idempotency key: a repeat is answered with the signal already
  received and marked `duplicate`.
- With `acceptEarly`, a signal by key that finds no open wait is held for a
  bounded time and taken by the next wait on that key. Held signals live under
  `wait-pending/` (`src/domain/workflows/pending_signal.ts`).
- On arrival, serve continues the run.
- Only three things send a signal: the CLI, serve's WebSocket handler and its
  HTTP route. All of them go through `workflowSignal`
  (`src/libswamp/workflows/signal.ts`). Serve's two go through
  `deliverSignalForCaller` first (`src/serve/signal_delivery.ts`), which checks
  permission, decides what the caller may learn, and audits a delivered or held
  signal.
- Each of serve's transports then does two more things itself. It audits the
  request and its outcome, including a denial (`emitResponseAudit` in
  `src/serve/signal_http.ts`, `recordAuditedResource` on the WebSocket). It
  calls `continueAfterSignal` (`src/serve/signal_delivery.ts`), which resumes a
  run the signal woke. A run nobody continues waits for the continuation sweep.
- A workflow's `trigger` holds only a schedule, with its `inputs`
  (`WorkflowObjectSchema` in `src/domain/workflows/workflow.ts`). A webhook
  route also starts a run, resolving `trigger.inputs` against its payload
  (`executeWorkflowWithLocks` in `src/serve/deps.ts`).

So, before this work, swamp could not send a signal of its own, a signal could
only wake a run that was already there, and only one run of a workflow could wait
on a key at a time.

## S1: swamp sends a signal itself

**Status.** Landed. The port is `SignalSender` in
`src/domain/models/signal_sender.ts`, owned by the lifecycle context that calls
it (a port in workflows would make access and workflows depend on each other).
Serve's implementation is `createSignalSender` in `src/serve/signal_sender.ts`.
`src/cli/commands/serve.ts` builds it for the lifecycle trigger service (L4b), and `src/serve/event_sources/event_source_wiring.ts` for
[event sources](event-sources.md#when-an-event-counts-as-taken), whose signals carry no chain. Before delivering, it refuses a sender that is
not a service principal, a `scope`, an idempotency key or chain out of form, and a cancelled send, and stores nothing for any of them.

**The problem.** A lifecycle trigger (L4) needs to send a signal. There is no
way for swamp's own services to send one, so L4 is built against a port that
nothing provides.

**What to do.** Add a `SignalSender` port that swamp's own services call. Its
shape is in [The SignalSender contract](#the-signalsender-contract). Serve
provides it.

- **One delivery path.** The sender is a third transport, beside the HTTP route
  and the WebSocket handler. Each transport used to deliver, audit the response
  and continue the run in its own code. `deliverAnswerAndContinue` in
  `src/serve/signal_delivery.ts` now runs that sequence:
  `deliverSignalForCaller`, then the caller's answer hook, then
  `continueAfterSignal`. The HTTP route, the WebSocket handler and the sender
  all call it, and `integration/signal_delivery_rules_test.ts` keeps it the only
  caller of the other two.
- **The audit is a hook.** The two transports audit a response differently: the
  HTTP route through `emitSignalResponseAudit`, the WebSocket through the
  socket's request audit. The answer hook runs before the run is continued, so
  the WebSocket sends its reply there, ahead of the continuation, as it always
  has. The sender uses the HTTP route's audit, with the service principal as
  the caller, so a denied lifecycle signal is audited as a denied person's
  signal is.
- **Continued at once.** The sender has no reply to send, so the shared
  function continues a woken run as soon as delivery returns. The run does not
  wait for the continuation sweep.
- **A server-level context.** `deliverSignalForCaller` takes a connection's
  context. The sender has no connection, so serve builds one context for it at
  startup, as the continuation sweep does
  (`src/serve/continuation_sweep_service.ts`).
- **A service principal.** The caller is the sending service, for L4
  `service:lifecycle-trigger` (`src/domain/access/service_principal.ts`).
  Service principals have no `signal` grant by default. An operator grants it.
- **Held, not refused.** The sender always passes `holdEarly` and
  `acceptsReceipt` as true. A signal for a wait that hasn't opened is held when
  the step allows it.
- **The outcome.** `deliverSignalForCaller` answers a person with what they may
  read. A service principal usually cannot read the workflow, so it gets the
  receipt-only `accepted` answer for both a woken run and a held signal. The
  sender reads the server-only fields instead:

  | `SignalDeliveryResult`                            | `SignalSender` outcome       |
  | ------------------------------------------------- | ---------------------------- |
  | `delivered`, or `accepted` with `run`             | `accepted`                   |
  | `pending`, or `accepted` without `run`            | `held`                       |
  | any of the above with `duplicate`                 | `duplicate`                  |
  | a run started by the signal (S2)                  | `started`                    |
  | `not_found` because the sender has no grant       | `refused`, with code `forbidden` and the grant to add, or `failed` when the workflow could not be read, since a grant may exist |
  | `not_found`, `invalid_payload`, any other refusal | `refused`, with that status  |
  | `failed`                                          | `refused`, with code `failed` |

  `upgrade_required` cannot happen, because the sender accepts a receipt.

**Carrying the chain.** A lifecycle chain bounds loops of trigger firings (see
[Bounding a chain](./lifecycle-rules-and-events.md#bounding-a-chain)). A loop
through a workflow is only bounded if the chain survives the trip. So:

- The sender's request carries the chain id and depth.
- Delivery stores the chain on the signal's receipt, or on the pending signal
  when it is held, which carries it onto the receipt of the wait that takes it.
  `receiptForCaller` and `receiptForRunView` leave it out, so no step output,
  reply or run view shows it.
- The run's chain is the one on the receipt of the wait it settled last, by
  when the step settled, not when the signal arrived (`WorkflowRun.wokenChain`).
  A run's own tags would not do: a resume passes its steps only the tags it was
  given, and a continuation gives none.
- Each method step reads it as the step starts, since an early signal can be
  taken without the run suspending. The step's method run carries it as
  `TRIGGER_CHAIN_TAG` and `TRIGGER_DEPTH_TAG`
  (`src/domain/models/lifecycle_trigger_firing.ts`).
- A transition recorded by such a step then continues the chain.

Two rules keep the chain honest:

- **Only the sender can set it.** Today a method run's chain is trusted only
  when the run was initiated by `service:lifecycle-trigger` (`trustedRunChain`,
  `src/domain/models/lifecycle_trigger_firing.ts`), because anyone can tag a
  run. A run that a lifecycle signal wakes may have been started by a person, so
  that rule would drop the chain. Only delivery writes the receipt, and
  `trustedRunChain` takes the run's latest wake as well: once a signal has woken
  the run, the wake decides. The HTTP and WebSocket bodies have no chain field,
  so a person cannot send one.
- **The latest signal decides.** A woken run carries the chain of the signal
  that woke it, for the steps after that wake. A person's signal carries no
  chain, so it clears the chain: the steps after it start a new one, as a
  person's run does today. A wait that times out or is cancelled is not a wake
  and changes nothing. The latest wake is the run's, across all its jobs, so a
  wake in one job decides the chain for steps in another; a nested model
  invocation from a woken step carries the same chain.
- **Nested workflows carry the chain.** A nested workflow step hands its child
  run the chain the step itself carries: the run's latest wake, or the chain a
  trigger-started run was tagged with. The child records it (`inheritedChain`)
  so a resume keeps it, and a wake of the child's own replaces it.
- **A woken child moves its parent on.** When a lifecycle signal wakes a nested
  child, the parent resumes after the child finishes, as it does for a person's
  signal. The resume is decided for `service:lifecycle-trigger` from its own
  grants: a service principal holds no token, and only serve can name one.
- **A child's wake is its parent's too.** When a nested step settles, the
  parent step records the latest wake its child took, the child's chain or none
  for a person's (`nestedWake`), whether the child succeeded or failed. The
  parent counts it as a wake settled when the nested step settled, the same
  scale its own waits use, so the parent's later steps carry it until a later
  wake of the parent's own. The child's `inheritedChain` is not a wake and is
  never passed back.

An older swamp drops the chain from a receipt, a held signal, a run's
`inheritedChain` or a step's `nestedWake`, and writes the record back without
it; a stored chain outside this release's limits reads as none. Either way, the
next transition starts a new chain at depth 1
(`src/serve/lifecycle_trigger_service.ts`), so neither `MAX_TRIGGER_DEPTH` nor
the repeat limit, which is counted per chain, bounds a loop that passes through
such a binary. Only a transition's own `limit`, which is counted on the
behavior's record, still does. Upgrade every instance before any lifecycle
declares a `signal` trigger: serve holds a lifecycle's signals while an instance
that does not advertise `lifecycle-signals-1` is live, but it cannot see an older
CLI.

Reading an out-of-limits chain as none, as `LifecycleRecordSchema` does, keeps
the run, receipt or held signal readable, so a later release that widens the
limits can still be rolled back. It does not keep a loop bounded: the rule above
applies. The sender checks a chain strictly before it is stored.

**Where.** `deliverSignalForCaller` and `continueAfterSignal`
(`src/serve/signal_delivery.ts`, about lines 385 and 864) and the new shared
function beside them; the HTTP route's `emitResponseAudit`
(`src/serve/signal_http.ts`) and the WebSocket signal handler
(`src/serve/handlers/workflow_handlers.ts`, about line 2294), which both move
onto it; `workflowSignal` (`src/libswamp/workflows/signal.ts`, about line 1301);
the receipt and pending signal schemas (`src/domain/workflows/signal_wait.ts`,
`src/domain/workflows/pending_signal.ts`); `WorkflowRun.wokenChain` and the step
context that carries it (`src/domain/workflows/execution_service.ts`);
`trustedRunChain` (`src/domain/models/lifecycle_trigger_firing.ts`);
`createSignalSender` in `src/serve/signal_sender.ts`, wired in
`src/cli/commands/serve.ts` by L4b.

**Done when.**

- A service principal with a `signal` grant wakes a waiting run, and the
  outcome is `accepted`.
- Without the grant the outcome is `refused`, and the denial is audited as it
  is for a person.
- A run the sender wakes continues without waiting for the continuation sweep.
- The HTTP route and the WebSocket handler call the shared function, and their
  replies and audit events are unchanged.
- With `acceptEarly`, a signal before the wait opens is `held`, and the run
  takes it when it reaches the wait.
- The same idempotency key twice answers `duplicate`, and the run sees one
  signal.
- A transition recorded by a method step after the wake continues the signal's
  chain, at the next depth.
- A run a person started, woken by a lifecycle signal, continues the chain. A
  person's signal on a run that carried a chain clears it.

**Size.** Small to medium.

## S2: a signal starts a workflow

**The problem.** A signal can only wake a run that is already waiting. "When a
change request is approved, start the deploy" needs a signal that starts a run.

**What to do.** A workflow's `trigger` gains a `signal` form:

```yaml
trigger:
  signal:
    key: change-approved
    scope: change
    inputs:
      change: ${{ signal.payload.change }}
      approvedBy: ${{ signal.payload.approvedBy }}
```

- `key` is a literal wait key, with the same rules as a step's key
  (`isWaitKey`, `src/domain/workflows/signal_wait.ts`).
- `scope` is optional and names one of the workflow's inputs. It says which
  item a started run is for (see S3).
- `inputs` maps the signal's payload onto the workflow's inputs, as a webhook
  route does today with its payload.

**Delivery.** A signal for the workflow's trigger key, with a scope value, is
decided in this order:

1. If a run of the workflow is waiting on that key for that scope value, the
   signal wakes it (`accepted`).
2. If a run for that item is already in flight but not waiting, the signal is
   held for that run's next wait on the key, or until the run ends (decision 2,
   `held`).
3. Otherwise it starts a run (`started`).

A signal for a key the trigger doesn't declare is handled as today.

- **Inputs are checked first.** The mapped inputs are checked against the
  workflow's inputs schema before any run is created. A payload that fails is
  `refused` as `invalid_payload`, and no run exists.
- **One run per item.** A run started for a scope value holds that item until it
  ends. The hold is claimed in the control-plane store beside the wait-key
  claims, atomically with the signal's idempotency key. Two signals for one item
  at once start one run.
- **Never a second run.** The same idempotency key twice answers `duplicate`,
  never a second run.
- **The run path.** A started run goes through the same path a schedule or
  webhook run takes (`executeWorkflowWithLocks`, `src/serve/deps.ts`), with
  `triggerSource` set to `signal`.
- **The start is a dependency.** The wake-or-start decision lives in
  `workflowSignal`, in libswamp, which the CLI also calls. Starting a run is
  serve's, and libswamp does not import serve. So `WorkflowSignalDeps` gains an
  optional `startRun`. Serve supplies it where it builds its signal deps on top
  of `createWorkflowSignalDeps` (`src/serve/signal_delivery.ts`).
- **The local CLI never starts a run.** `swamp workflow signal` builds its deps
  without `startRun` (`src/cli/commands/workflow_signal.ts`). With no run to
  wake, it answers as today: held when the step allows it, otherwise
  `no_open_wait` (decision 5). Through serve, a person's signal can start a run
  (decision 3).
- **Who started it.** The run is initiated by and audited as the signal's
  sender. Its steps and vaults are decided for the `service:signal-trigger`
  principal, as a webhook run's are for `service:webhook`, never for the sender.
- **Permission.** Starting needs only the `signal` permission on the workflow,
  not `run` (decision 1). Declaring a signal trigger is the author's consent, as
  a webhook route is. A sender holding only `signal` can reach exactly what the
  trigger declares: this workflow, its steps and the inputs the trigger maps.

**Where.** `WorkflowObjectSchema.trigger` (`src/domain/workflows/workflow.ts`,
lines 110 to 129) and its validation; the wake-or-start decision in
`workflowSignal` and `WorkflowSignalDeps` (`src/libswamp/workflows/signal.ts`,
about line 270); serve's `startRun` where it builds its signal deps
(`src/serve/signal_delivery.ts`); the item claim beside
`claimWaitKey` (`src/domain/workflows/wait_key_claim.ts`); the start through
`executeWorkflowWithLocks` (`src/serve/deps.ts`); the `started` outcome in
`SignalDeliveryResult` (`src/serve/signal_delivery.ts`).

**Done when.**

- A signal for a declared trigger key with no run starts one, with its inputs
  mapped from the payload, and the outcome is `started`.
- A payload that fails the inputs schema is refused, and no run is created.
- Two signals for one item sent at once start exactly one run.
- A signal for an item whose run is busy is held, and that run takes it at its
  next wait on the key.
- The same idempotency key twice starts one run and answers `duplicate`.
- A sender with `signal` but no `run` on the workflow starts a run.
- A workflow with no signal trigger behaves exactly as today.
- A local `swamp workflow signal` for a declared trigger key with no waiting run
  starts nothing, and answers as it does today.

**As built.**

- **The item.** A scoped trigger's item is one scope value; an unscoped
  trigger's item is the whole workflow. The claim is a generation record under
  `signal-starts/` (`src/domain/workflows/signal_start_claim.ts`): a `start`
  names the run, and an `end` releases it. Only runs a signal started hold an
  item, so a run started by hand or a schedule never blocks one. Each end prunes
  the item to its last four records, the ones a repeated idempotency key is
  looked for in. The records of an item that ended more than 7 days ago are
  removed (see [Removing old items](#removing-old-items)).
- **Held for a run.** A signal for a busy item is a pending signal tagged with
  the run it waits for (`forRun`). A step that waits on the trigger key claims
  its key with `acceptEarly: 0` when it declares none, so its wait reads that
  slot; a signal held for a run is taken by that run whenever it arrived.
- **When the run ends.** The run repository's save hook releases the item when
  the run reaches an ended status (`closeWaitsOfEndedRun`), reading only the
  item the run recorded at launch (`signalItem`: its key and scope hash); a run
  with none, written by an older serve, lists its workflow's records. Deleting
  runs or the workflow releases or removes the records. A held signal the run
  never took starts the item's next run, once: the start records which hold it
  came from (`src/libswamp/workflows/signal_trigger_start.ts`). A signal for a
  free item starts such a hold first and is held for its run, so held signals
  start runs in the order they came; while such a hold cannot start its run yet,
  the new signal is refused `busy`. The continuation sweep repeats both, in case
  a hook was missed (`src/serve/signal_start.ts`).
- **A clean stop keeps the item.** A run serve's shutdown cuts off is saved
  `cancelled`, with the shutdown's reason, before it is saved `interrupted`. That
  first record is not an end (`cancelledByShutdown`,
  `src/domain/workflows/run_interruption.ts`): the hook, the launch and the sweep
  all keep the item, so the next serve continues the run still holding it. A run
  a user cancelled frees its item at once.
- **Whose grants.** Serve decides the run, and its vault and step access, as the
  service principal `service:signal-trigger`, the way a webhook run is decided
  as `service:webhook`, and attributes the run to the sender. A service may run
  a workflow unless a grant denies it, so an operator stops signals starting a
  workflow with a deny on that principal. That refusal is `start_denied` (HTTP
  `403`), which no retry clears; a server that cannot start a run now answers
  `busy` (`503`). Neither stores anything. A held signal whose run the deny
  refuses is dropped, not retried.
- **Bounded.** At most `--max-concurrent-signal-runs` (default 20)
  signal-started runs execute at once on an instance, and about 1000 items of
  one workflow are held by runs that have not ended (`MAX_OPEN_SIGNAL_STARTS`,
  counted before the claim, so signals for new scopes at one moment can pass it
  by a few); past either a signal is refused `busy`. The items are counted from
  a marker each open item has under `signal-open/`, so a start costs the same
  however many items have finished. A marker says nothing about who holds an
  item, and the sweep adds one that is missing and deletes one left over.
- **What a signal is checked against.** A signal that would start a run must map
  onto the inputs. One held for a busy run must map too, since it starts the
  next run if that run never takes it, and is also checked against the waiting
  step's schema when a step waits on the key. A held signal is dropped only if
  the workflow changes or a deny refuses its run; each drop is logged and
  audited as `workflow.signal.hold_dropped`, with its sender and receipt.
- **The launch keeps a suspended run's item.** After the launch returns, serve
  reads the run record and releases the item only when the run ended or never
  got a record; a suspended or parked run keeps it.
- **A launch that fails before its run is recorded is no start.** Serve stays up,
  but the launch ends with no record, for example because the first save failed.
  The item is released as not started (`releaseUnrecordedStart`), so a retry under
  the same idempotency key starts a run, and the release is audited as
  `workflow.signal.start_released` with `reason=launch_failed`. The kept payload
  is marked lost, and the next sweep starts the run again as it does for a run its
  serve lost, below, a signal that was held for a busy item included. A retry that
  is accepted first, whether started, held or taken by a wait, removes that
  payload, so the signal runs once. With no kept payload the run is given up on,
  audited as `workflow.signal.start_dropped` with `reason=payload_not_kept`. A run
  that was saved, or that failed here for good after a step may have worked, is
  never started again, even when its record is missing, and a run whose first save failed but which was then saved as `failed`
  is a start like any other. If the release cannot be written either, the next
  sweep makes it.
- **A run its serve lost.** Each start records the serve that claimed the item
  (`owner`: instance, pid and host). Once the item is claimed, the signal's
  payload is kept under `signal-start-payloads/`
  (`src/domain/workflows/signal_start_payload.ts`), and it is removed once the run
  is saved: on S3 and GCS, once a published head covers its record. A record only
  this serve has is lost with it (swamp-club#6532), so the sweep confirms a record
  before it removes a payload, and a run's end before it releases the item. When a sweep finds a start with no run record whose owner
  is gone, it reads the record once more, releases the item and starts the run
  again under the same run ID (`restartLostStart`). The sender's run ID stays
  true, and a signal held for the run is still taken by it. The owner is judged
  by its process on the same host, and by its heartbeat elsewhere.
- **When a kept payload is removed.** The store has no conditional delete, and a
  serve that lost the lead can stall just before a delete and make it long after.
  So a payload is removed only on a fact that stays true: its run is saved (its
  record is committed, not only a file, and a published head covers it) or was
  cancelled, its signal was accepted again and that start is over, or its start
  has an end after which the run never starts again. A live start is no such fact,
  since its run can still be lost. A run is given up on under a claim of its own,
  whose end says `givenUp`; the payload goes only if that end is the one stored. A
  restart does not write the payload again: it stays marked lost until the run is
  saved, so a stalled serve has no older copy to put over a newer one.
- **A claim released before its payload was kept.** The claimant keeps the payload
  and then looks at its claim; whoever releases a claim ends it and then looks for
  a payload again. So one of the two sees the other. If the releasing serve has the
  payload, it starts the run, and the sender is answered `started` with that run
  ID. Otherwise the claimant starts nothing, removes the payload and answers
  `busy`, and the sender sends again.
- **What a restart checks.** The payload is mapped again, and the workflow must
  still have its name and trigger. The run is decided for
  `service:signal-trigger` under the grants in force then, and attributed to the
  original sender. A run a user cancelled is not started again, nor is one whose
  signal was sent again under its idempotency key and was accepted. A run is
  started again three times at most, so a launch that ends serve, or that always
  fails, cannot loop. A server with no room tries again at a later sweep.
- **The kept payload is plaintext**, as a held signal's is, in the same store.
  It is never logged or audited.
- **When the sweep looks.** On its first pass, then every ten minutes. While a
  start with no run record belongs to another serve that still counts as alive,
  it looks again after the stale TTL (90 seconds by default), since a serve that
  has just ended on another host still has a fresh heartbeat.
- **Who is told.** A caller who may not read the workflow, or a WebSocket client
  that does not send `acceptsStarted`, gets the receipt alone (`accepted`). The
  HTTP action route sends no `acceptsStarted`, so released integration clients
  keep reading `accepted`. The HTTP signal route answers `202` with
  `status: started`. Serve advertises the `signal-start` capability.
- **Known limits.** Some starts with no run record still hold their item, with
  every signal for it held, for an hour after the claim, and their run is not
  started again:
  - one whose owner cannot be judged: a claim an older serve wrote, or, on a
    filesystem datastore, where serve writes no heartbeats, an owner on another
    host or in another container;
  - any on a synced datastore, such as S3 or GCS, where a serve that ended may
    have run steps without pushing the run's record;
  - one in a repository that keeps its run records outside the datastore.

  A run also stays lost when the store fails just as a takeover looks for its
  payload the second time. A signal answered `busy` because its claim was
  released can still run, if the releasing serve marks the payload in the moment
  the claimant removes it, or if the claimant cannot read its claim while that
  serve is already starting the run again. Sending it again then runs it twice.
  A crash between claiming the item and keeping the payload releases the item
  without starting the run; the sender had no answer yet. A run whose record a
  v3 failover lost releases its item too, and is not started again, since its
  payload is gone once it is recorded. A signal that arrives between the release
  and the restart can start its run first, and the lost one waits for that run
  to end. After a failed launch that restart waits for the next sweep, up to ten
  minutes, and a signal held for the lost run waits with it unless the item's
  next signal starts it sooner. A signal sent again without an idempotency key
  cannot be matched to its lost run, so both run. A serve on another host that
  is alive but writes no heartbeat for the stale TTL counts as gone, so a run it
  has not recorded yet can start twice. With the continuation sweep off (an
  interval of 0), nothing here runs.

  A signal held for a run starts the next run as soon as the serve that ends
  the run has committed that end, whether the run ended in its launch, after a
  resume, or by a cancel or reject while it was suspended
  (`startSignalsHeldForEndedRun` in `src/serve/signal_start.ts`). A run ended
  by a local command or by another process, or whose serve stops before that
  start, leaves the signal to the next sweep or the item's next signal, and to
  the item's next signal alone with the sweep off. Instances sharing a
  datastore see only their own runs in flight, so one whose run has written no
  record an hour after its claim, still queued on locks, can have its item
  released by another's sweep. A held signal starts its run under the grants in
  force when it was held, as an early signal does. An item holds one signal
  while its run is busy (`pending` with `heldForRun: true`); another is refused
  `already_pending` until that run ends. A caller who may only signal gets the
  receipt alone, but the refusals it can get (`busy`, `start_denied`,
  `invalid_payload` against the mapping, `already_pending`) still tell whether
  the item's run is busy or absent. A WebSocket client too old to read `started`
  is refused `upgrade_required` for any signal on a trigger key, an open wait's
  included. A run interrupted by a crash that serve refuses to continue for a
  cause only an operator lifts (a cut-off step with no guard) gives up its item
  at the next sweep, audited as `workflow.signal.start_released`, and a held
  signal starts the next run; recovering and resuming the old run later runs it
  outside the item, beside the new one. A run whose `interrupted` record never
  follows its shutdown's `cancelled` one, as when serve is killed between the
  two, keeps its item for an hour; a signal sent meanwhile is answered as held
  and starts its run once the sweep frees the item. On a datastore several
  serves share, an `interrupted` record that arrives after that hour can still
  give the item two runs. An older swamp ignores `trigger.signal`:
  it validates the workflow, shows `trigger: {}`, and `workflow edit` saves the
  file without it, and an older serve sharing the datastore reads a signal held
  for a run as an early signal held for an hour, so every host and instance is
  upgraded before a workflow declares one. With `signal` a swamp root,
  `${{ signal.* }}` text outside `trigger.signal.inputs` no longer passes
  validation as foreign text, as with `webhook`.

**Size.** Medium.

### Removing old items

The continuation sweep removes the records of an item that ended more than 7
days ago (`SIGNAL_START_RETENTION_MS`), on every control plane. An item with a
running or suspended run, with a signal held for it, or with a lost run still to
be started again, is never removed.

**The limit bounds idempotency keys.** A retry under a key is answered with the
run it started only while the item's records exist. Sent after they are removed,
it starts a new run. A sender that may retry later than 7 days must detect the
repeat itself.

A control-plane store has no conditional delete, so a delete that arrives late
removes whatever is under its name by then. An item therefore never uses a
generation twice, and a removal follows this order:

1. **Floor.** Raise the workflow's floor (`signal-start-floors/`,
   `src/domain/workflows/signal_start_floor.ts`) past the item's generations. It
   only rises. An item with no records starts above it.
2. **Retire.** Create a `retired` record at the generation after the end. A
   claimant wants the same generation, so exactly one of them gets it. If the
   claimant does, the removal stops. A retired record reads as an empty item, so
   a removal cut off here blocks nobody and the next sweep finishes it. A record
   that does not count can hold that generation, such as an end written late for
   another run. No end or claim fits there then, so the removal retires the item
   above every record that does not count.
3. **Delete.** Remove the records lowest first and the retired one last, so the
   generation after an end is never free while that end is still there.

A claimant can read the item before a removal and create its start after it. So
it reads the item again after its create, and gives its start up unless:

- its start is the item's highest record that counts. A start names the run of
  the end it was claimed over (`after`), and one whose end is gone counts for
  nothing, for every reader;
- for an item with no records, the floor is still the one it read before the
  item. A floor that moved may have let another claimant start above it.

The claimant of a start with no run record may have stopped before that second
look, and nothing may be claimed over a start that never held the item. So
another serve that releases such a start ("A run its serve lost" above, or an
hour after the claim) looks for it (`releaseUnrecordedSignalStart`). If the start
held the item it is ended, and otherwise the item is retired. A claimant that
releases its own start, as after a failed launch, has looked already and ends
it. Two serves can release one start at once and one be slow, so every end made
for a run with no record is marked `unrecorded` and counts only while its start
is still under it, and so does a start claimed over that end.

- **Bounded passes.** A pass removes at most 100 items and reads at most 500
  ended ones it has not read before. While some are left, the next continuation
  pass goes on instead of waiting for the sweep's interval.
- **Mixed versions.** An older serve does not look again after its create, and
  cannot read a retired record. Nothing is removed while a live instance does
  not advertise `signal-start-removal-1`. This cannot see an older serve that
  starts later, or one on a shared filesystem datastore, which keeps no
  heartbeats: once items have been removed, do not run an older serve on the
  same datastore as a newer one.
- **Where the sweep does not run.** With `--continuation-sweep-interval 0`
  nothing is removed, and on a synced datastore whose run records cannot be
  compared with the remote it happens only at boot. Until the first sweep after
  an upgrade, items already open have no marker, so the limit of 1000 can be
  passed.

## S3: one waiting run per item

**Status.** Landed. "Scopes" in [workflows](../primitives/workflows.md) describes
it as built, with the limit on early signals and what an older build does. The
form, the hash and the address every claim and pending record is kept under are
in `src/domain/workflows/wait_scope.ts`.

**The problem.** One open wait holds a key at a time. Twenty change requests
waiting for approval need twenty runs waiting on `approved`, and only one of
them can.

**What to do.** A wait's `key` stays a literal, so the workflow file still
lists every key it accepts. A `wait_for_signal` step gains `scope`, which names
one of the workflow's inputs:

```yaml
- name: wait-for-approval
  task:
    type: wait_for_signal
    key: approved
    scope: change
    timeout: 259200
    schema:
      verdict: { type: string }
```

- Each run holds the key for its own value of that input. Twenty runs, one per
  change, wait on `approved` at once.
- A signal names its key and its scope value. The HTTP and WebSocket signal
  bodies gain `scope`. The CLI gains a matching flag.
- A signal with a scope finds the run waiting on that key for that value. A
  signal without one, for a scoped key, is refused.
- A key with no `scope` behaves exactly as today.
- Early signals are held per key and scope value, under `wait-pending/`.
- **The scope value is untrusted.** It arrives in a request body. It is bounded
  in length and form, and refused before any lookup, as wait keys and
  idempotency keys are. It is compared as the exact string the run's input
  holds, with no normalisation, so one item cannot have two scopes.
- **Hashed in storage.** Claim and pending-signal paths use a hash of the scope
  value, so any value the bound allows is safe in a path.
- **`forEach` stays refused.** A scoped wait under `forEach` is still refused
  (decision 4). Every iteration of one run shares the run's inputs, so they
  would share a scope.

**Where.** The `wait_for_signal` step schema (`src/domain/workflows/step_task.ts`);
`claimWaitKey` and `declaredWaitKeyStep`
(`src/domain/workflows/wait_key_claim.ts`);
`src/domain/workflows/pending_signal.ts`; `validateWaitKeys`
(`src/domain/workflows/validation_service.ts`); the signal bodies in
`src/serve/signal_http.ts` and `src/serve/connection.ts`.

**Done when.**

- Twenty runs of one workflow wait on one key at once, each for its own scope
  value, and a signal for one value wakes only that run.
- A second run for the same scope value fails its wait as `wait_key_held`, as
  today.
- An early signal for a scope value is held and taken by that value's wait, not
  another's.
- A scope value past the bound, or of the wrong form, is refused before any
  lookup.
- A workflow with no `scope` behaves exactly as today, and its stored claims
  and held signals are still read.

**Size.** Medium.

## The SignalSender contract

This document owns the contract. [What L4 needs from
signals](./lifecycle-rules-and-events.md#what-l4-needs-from-signals) holds the
same text, and any change is made in both.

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
  WebSocket: delivery, the response audit and the run's continuation, as S1
  describes.
- `accepted` means it woke a waiting run. `held` means it was kept for a wait
  that hasn't opened. `started` means it started a new run (S2). `duplicate`
  means the idempotency key was seen before. The outcome is derived from the
  delivery result as S1's table says.
- `recorded` tells a run whose record exists from one that was only launched and
  may yet be lost. `started` is answered at once, so it is usually `false` then.
  A `duplicate` carries it when the earlier signal started a run. A sender that
  drops its own copy of an event on this answer drops it only when `recorded` is
  `true`; until then it sends again under the same key, after a delay and up to a
  limit of its own, since a run whose record was deleted reads `false` for good.
- It carries the chain onto the run it starts or wakes, and onto every method
  step that run executes after that.
- `workflow` is passed as given. The delivery path resolves a name or an id and
  checks permission on the canonical name.

## Delivery

Each slice is one pull request through the issue lifecycle. The order respects
the dependencies:

| Order | Slice                              | Depends on      | Size         | Unblocks                                |
| ----- | ---------------------------------- | --------------- | ------------ | --------------------------------------- |
| 1     | S1: swamp sends a signal itself    | —               | small–medium | L4b; any service that signals           |
| 2     | S3: one waiting run per item       | —               | medium       | S2; many items in one workflow          |
| 3     | S2: a signal starts a workflow     | S1, S3, decision 1 | medium    | L4b's `started`; lifecycles starting work |

S2 comes last because its wake-or-start decision uses S3's scope. L4b, the slice
that lets a lifecycle declare a signal trigger, merges once all three have
landed (see
[Delivery](./lifecycle-rules-and-events.md#delivery) in lifecycle rules and
events).

**Every pull request lands on main without breaking anything.** S1 is inert
until a service calls it. S3 and S2 change nothing for a workflow that declares
no `scope` and no signal trigger.

**Design docs.** Each slice updates [workflows](../primitives/workflows.md),
which describes wait keys and triggers as they are today, and this document's
status, when it lands. Each slice assesses the manual and `swamp-uat` when it is
filed.

**Issues.** One issue per slice, filed when that slice starts. Before starting
S2, confirm decisions 1 to 5 below.

## Decisions

Confirmed before S2 started.

| # | Question                                                       | Recommended                                                         | Alternative                          |
| - | -------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------ |
| 1 | Is the `signal` permission enough to start a run?              | Yes, when the workflow declares a signal trigger for that key       | Also require `run` on the workflow   |
| 2 | A signal for an item whose run is busy, not waiting            | Held until that run waits on the key, or ends                       | Refused as `scope_busy`              |
| 3 | Can a person's signal start a run?                             | Yes. One path for people and swamp                                  | Only a service principal can start   |
| 4 | `scope` under `forEach`                                        | Still refused in this work. Per-iteration scope may come later      | Scope per iteration now              |
| 5 | Can a local `swamp workflow signal`, with no serve, start a run? | No. It has no `startRun`, and answers as today                     | Start one through the CLI's own run path |

These are settled by this document:

| Slice  | Question                                         | Decision                                                                 |
| ------ | ------------------------------------------------ | ------------------------------------------------------------------------ |
| S1     | How the sender tells woken from held             | It reads the server-only `run` field, not what a caller may read          |
| S1     | Which chain a woken run carries                  | The latest waking signal's. A person's signal clears it                  |
| S1     | Who may set a chain on a run                     | Only delivery, through a field the request bodies don't have             |
| S1     | What the sender reuses                           | The whole transport sequence: deliver, audit the response, continue, in one function the HTTP route and WebSocket also call |
| S2     | Where the start lives                            | A `startRun` dependency of `workflowSignal`, supplied by serve           |
| S2     | Under whose grant a started run's steps run      | The `service:signal-trigger` principal's, as a webhook run's are `service:webhook`'s. The run is attributed to the sender |
| S2, S3 | A workflow with no signal trigger and no `scope` | Unchanged                                                                |

## Not in scope

- Signals across workspaces. A signal reaches a workflow in its own workspace.
- A webhook that sends a signal.
- A timer that sends a signal. A timer runs a method, whose own trigger can send
  one (see L4's Timers in lifecycle rules and events).
- Proving that a person, not just a token, sent a decision. That is
  access-control work.

## Why

A signal is already the one way a decision reaches a waiting run, with a
permission, an idempotency key and an audit. Letting swamp send one through the
same path means a lifecycle and a person are checked and recorded the same way.
A second path for swamp would need its own permission and its own audit, and
the two would drift.

Starting a run from a signal, rather than from a separate "start" action, means
a sender doesn't need to know whether a run is waiting. It says what happened,
and the workflow decides whether that wakes a run or starts one.

Scope is an input, not an expression on the key, so the workflow file still
lists every key it accepts and the claim stays a lookup on a literal.
