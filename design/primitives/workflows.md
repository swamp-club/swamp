---
audience: maintainer, operator
last-verified: 2026-10-23 @ 645153e9d
---

# Workflows

A workflow defines what to execute. Each execution is a _Workflow Run_.

A workflow is made up of one or more _jobs_, and each job of one or more
_steps_. A step calls a method on a behavior or invokes another workflow.

Jobs can depend on each other. A job runs only if its dependency condition is
met, for example only when one of its upstream dependencies fails. Like steps,
jobs have conditions that trigger them.

Steps within a job, and jobs within the workflow, run in a weighted topological
sort for maximum parallelism. An optional `concurrency` field caps how many jobs,
steps, or iterations of one `forEach` step run at once. This helps with
`forEach` expansions that hit rate-limited APIs.

## Step Task Variants

A `behavior` step task has two mutually exclusive variants.

### Existing Definition (`behavior`)

Refers to an existing definition by name or ID:

```yaml
task:
  type: behavior
  behavior: my-vpc
  methodName: create
  inputs:
    cidr: "10.0.0.0/16"
```

### Direct Type Execution (`behaviorType` + `behaviorName`)

Creates the definition if it doesn't exist. The type's schemas decide which
inputs are global arguments and which are method arguments:

```yaml
task:
  type: behavior
  behaviorType: "@swamp/aws/ec2/vpc"
  behaviorName: my-vpc
  methodName: create
  inputs:
    region: us-east-1
    cidr: "10.0.0.0/16"
```

A step cannot have both `behavior` and `behaviorType`. Auto-created
definitions are stored in `.swamp/auto-definitions/`.

The optional `globalArgs` field passes global arguments directly and skips
schema-based input routing. When it is set, `inputs` are method arguments only:

```yaml
task:
  type: behavior
  behaviorType: "@myorg/deployer"
  behaviorName: my-deployer
  methodName: deploy
  globalArgs:
    region: us-east-1
  inputs:
    version: "1.0"
```

`globalArgs` is valid only with direct type execution. The schema rejects it
for `behavior` tasks that name an existing definition.

`definitionTags`, also valid only with direct type execution, sets tags on the
definition when the step creates it. Each value may hold expressions and resolves
with the task target. An empty, sensitive or non-scalar value fails the step
before anything is created. An existing definition keeps its tags, and the step
warns if it lacks one:

```yaml
task:
  type: behavior
  behaviorType: "@acme/work-item"
  behaviorName: item-${{ inputs.id }}
  methodName: open
  definitionTags:
    factory: my-team
```

`inputs` and `globalArgs` each accept a literal YAML record or a single CEL
expression that evaluates to a record at runtime:

```yaml
# Literal record (individual values may contain expressions)
inputs:
  host: ${{ self.host }}
  port: 443

# Whole-field expression (must evaluate to a record)
inputs: ${{ self.item.implementation.inputs }}
globalArgs: ${{ self.item.implementation.globalArgs }}
```

A whole-field expression is validated after evaluation. If it produces a
non-record value (null, array, number, string), the step fails with an error.
`swamp workflow validate` cannot know which keys an `inputs` expression yields,
so it passes the step's required inputs with the note
`(inputs resolved at run time, not checked)`. At run time a behavior step fails
when a required argument is missing. A nested workflow starts without a missing
required input and fails only if it reads that input.

For `forEach` steps, `self.*` CEL template expressions resolve in the step
`name`, `inputs` and `globalArgs`, and in every task target field:
`modelIdOrName`, `modelName`, `methodName`, and (for workflow tasks)
`workflowIdOrName`:

```yaml
- name: scan-${{self.host}}
  forEach: { item: host, in: "${{ inputs.hosts }}" }
  task:
    type: model_method
    modelType: "@swamp/cve/dirtyfrag"
    modelName: fleet-scanner
    methodName: scanFleet
    inputs:
      host: ${{ self.host }}
```

A task target (`modelIdOrName`, `modelName`, `workflowIdOrName`) resolves when
its step runs, not at run start, if it reads `data.*` or `steps.*` or its step
has a `guard`. It then sees records that earlier steps in the same run wrote.
See "Task-target deferral" in
[../enablers/expressions.md](../enablers/expressions.md).

Another templating system's `${{ ... }}` text, such as GitHub Actions
`${{ github.sha }}`, passes through to the method unchanged when it is nested
in a step's `inputs` or `globalArgs` and every root swamp does not bind is a
known foreign root (`github`, `matrix`, `secrets` and the others listed in the
section below). `swamp workflow validate` warns about it, and a run logs a
warning. Any other root, such as `${{ nonexistent.variable }}` or
`${{ input.region }}`, fails the run with `Unknown variable` and fails
validate; text meant for another system is then written with `literal()`.
In a task target, a whole-field `inputs` or `globalArgs` expression, or step
placement, another system's text fails whatever its root.
See "Definition Evaluation" in
[../enablers/expressions.md](../enablers/expressions.md).

### Model spelling

`type: behavior` is the preferred spelling of `type: model_method`
(swamp-club#3334). The fields map one to one: `behavior` is `modelIdOrName`,
`behaviorType` is `modelType` and `behaviorName` is `modelName`. The other
fields are the same. Swamp converts a `type: behavior` task to `model_method`
when it reads the workflow. A task that mixes the two spellings is refused.

The model spelling is the stored form and stays accepted. `swamp workflow
edit`, and anything else that saves a workflow, writes each step back as
`model_method`, so older swamp releases can read the file. A file written by
hand in the behavior spelling needs a swamp release that accepts it. The
examples outside the two variants above use the model spelling.

### Manual Approval (`manual_approval`)

Pauses the workflow at a step boundary and saves the run to disk. The operator
or another user approves or rejects it through the CLI. The original operator
then resumes the workflow to run the remaining steps.

```yaml
steps:
  - name: verify-ssh
    task:
      type: manual_approval
      prompt: "Verify Tailscale SSH access from your laptop before proceeding"
      timeout: 3600
```

**Fields:**

- `prompt` (required, string): message shown to the operator.
- `timeout` (optional, number): seconds. Checked at both approve and reject
  time against when the step was suspended (`evaluateApprovalTimeout` in
  `src/domain/workflows/approval_timeout.ts`). The step run records the
  timeout its gate was requested with (`approvalTimeout`), and that is the one
  checked (`gateTimeoutSeconds`): a gate expanded by `forEach` expires like
  any other, and editing the workflow does not move the deadline of a gate
  that is already waiting. A run record written before the step run held it
  is answered by the definition instead — the step of the run step's name,
  or the step a `forEach` iteration was expanded from — so a gate requested
  with no timeout takes one the definition gains later. Once it expires,
  approve and reject are both refused and the gate is an **expired gate**: the
  run stays `suspended` and can only be cancelled.
  `swamp workflow approvals` (`src/libswamp/workflows/approvals.ts`) lists it
  in an `expired` list beside `approvals`, with the run, the step, when it
  suspended, the timeout and when it expired. It is never counted as pending.
  Log mode prints it in its own section with the command that cancels the run
  (for a run `swamp serve` started,
  `swamp workflow cancel --run <id> --server <url>`, since a local cancel
  refuses it). Through serve, the `expired` list is filtered like `approvals`:
  a row is returned only to a reader of its workflow, and a nested run's row
  names its parent only to a reader of the parent's workflow. The handler
  builds the reply from the lists it filtered, so a list added to the
  generator later is withheld until the handler filters it. An expired gate on
  a nested run leaves its parent suspended when the child is cancelled; the
  row says so.

**Lifecycle: suspend → approve → resume**

1. `swamp workflow run` executes until it reaches a `manual_approval` step,
   marks it `waiting_approval`, and sets the run to `suspended`. Parallel
   siblings already in flight run on to a terminal state (succeeded, failed,
   or skipped); the executor drains all generators at the current level before
   saving. The saved record is a consistent checkpoint: each step is
   completed, parked in `waiting_approval`, or not started.

   Before starting, `workflow run` **supersedes** suspended runs of the same
   workflow whose resolved inputs deep-equal the new run's. They are cancelled
   with reason "Superseded by new run with matching inputs", their unfinished
   work settled as any cancel settles it (see [Cancellation](#cancellation)).
   Runs with
   different inputs are separate intents and are left alone, as are
   serve-owned runs (cancel those through serve:
   `swamp workflow cancel --run <id> --server <url>`). `--no-supersede`
   opts out. The CLI exits once the new run suspends.
2. `swamp workflow approve <workflow> <step> --run <id>` marks the step
   succeeded in the saved record; nothing executes. The local command does no
   authorization. It records `decidedBy` from `$USER`/`$USERNAME`, or
   `"unknown"` (`src/libswamp/workflows/approve.ts`), and no client. Through
   serve, the decision also records the `client` of the caller's token, as the
   run records the client that started it (see "Clients" in
   `design/enablers/access-control.md`). When serve knows the caller's
   username, the decision records it as `decidedByUsername` beside
   `decidedBy`, as a run serve starts records `initiatedByUsername` beside
   `initiatedBy` (see "Usernames on runs" in
   `design/enablers/serve-audit.md`). Only the `--server` path authorizes: the `workflow.approve` handler checks the `approve` action, not
   `run`. A `run` grant implies `approve`, so existing grants keep working, and
   an `approve`-only grant can decide gates without being able to execute the
   workflow. With `--approve-requires-explicit-grant`, serve stops counting
   `run` grants, so only a grant naming `approve` can decide a gate (see
   "Actions" in `design/enablers/access-control.md`). `--run` is optional when
   only one run is suspended. A refusal through serve (a step not awaiting
   approval, say) reads as the local one: serve's error carries the local
   code in its details (`refusalCode`), and the CLI shows serve's message
   with that code and no `Server reported` prefix. An authorization denial,
   or a serve that sends no `refusalCode`, keeps the prefixed form. `reject`
   does the same.
3. `swamp workflow resume <workflow> --run <id>` re-enters the executor, skips
   completed steps, and runs the pending ones. The dashboard's Resume action
   on an approved run sends the same `workflow.resume` request, with no new
   inputs (like a CLI resume without `--input`). If the workflow was edited
   while the run was suspended, in a way the resume would walk into, resume
   refuses before anything changes and says how to clear the run (see the
   [structure check](#resume-from-failed-step---from) for suspended runs).
   Approve and reject are not checked, so a gate can still be decided.

**Approve with `--resume`.** `swamp workflow approve --resume` runs steps 2
and 3 in one invocation. The approval is decided and saved in its own root
unit, as without the flag; then, only if it left `allGatesDecided`, the
command resumes the run through the same code as `workflow resume`
(`resumeRunLocally` and `resumeRunOverServer` in
`src/cli/commands/workflow_resume.ts`), with no inputs, and exits with the
resume's exit code. The two take separate run claims, so a resume that
another process started first is refused as any second resume is, after the
approval was reported. When gates remain, the approval carries
`pendingGates` (approvals, signal waits and nested runs, each by job and
step) and the command exits 0 without resuming. With `--json` the approval
document gains `resuming`, followed by the documents `workflow resume`
prints. Through serve, the CLI sends a `workflow.resume` only when the reply
carries neither `autoResumed` nor `ownerResumes`; serve authorizes that
request against `run`, so an `approve`-only caller gets the approval saved
and the resume refused.

**Decision receipts.** Approve and reject accept an optional `--idempotency-key`
with a full `--run` ID and `--suspended-at` time. If a step name appears in
more than one job, name the job with `--job`. The key uses the same
character rules as signal keys. A retry by the same caller for the same gate
attempt returns the original decision and decision time with `replayed: true`.
A changed decision or reason is refused. A replay does not resume the workflow.
Receipts survive gate reset and remain with the run until it is deleted. A run
holds at most 1024 receipts. Once full, it refuses new keyed decisions.
Serve checks authorization on every request. Local actor names follow the local
CLI convention and do not authenticate the caller.

**Auto-resume.** Approve and resume are separate so that resume can take
inputs. Most gated workflows need none, so serve can continue the run itself.
When a `workflow.approve` decides the run's last gate (`allGatesDecided` on
`WorkflowApproveData`), serve launches a detached resume
(`autoResumeAfterApproval` in `src/serve/resume_launcher.ts`, which shares
`startDetachedResume` with `handleWorkflowResume`). The policy is
`Workflow.shouldAutoResume(serverDefault)` (`src/domain/workflows/workflow.ts`):

- A workflow's own `autoResume: true | false` always wins.
- Otherwise `swamp serve --auto-resume` (`SWAMP_AUTO_RESUME`, serve.yaml
  `auto-resume`; default off) applies, but **only to a workflow that declares
  no inputs**. Resume-time inputs are never declared separately, so a workflow
  with inputs may rely on a late input supplied at resume (Resume inputs
  below). It must opt in with `autoResume: true` itself.

`autoResume` does not govern a run a serve restart cut off. That is
`autoContinue` (default on), and see
[automatic continuation](#recovery) under Recovery.

The resume uses the workflow name and run id the approval resolved, not the
request fields. It counts against the approver's principal for the
`ActiveRunRegistry` caps, and the run keeps its original `initiatedBy` and
`client`. With
auto-resume on, an `approve` grant releases a run that was authorized when it
started; that is the point of the opt-in. The approver cannot supply inputs on
this path.

Serve audits the launch as `workflow.auto_resume`, and the approve response
carries `autoResumed: true`. If the launch is refused or the resume fails,
serve logs and audits `workflow.auto_resume_failed`, and the run stays
`suspended`, awaiting resume. The same happens if two sibling gates are
approved concurrently and neither approval sees the other. The continuation
sweep below then launches it. A launch refused
because the workflow changed shape since the run is refused before it is
registered or charged, and a manual resume is refused the same way: that run
has to be cancelled, or, when serve started it, the change reverted.

The resume that follows an approval at once needs the approval to go through
serve (the dashboard, or `swamp workflow approve --server`). A local
`swamp workflow approve` on the same repository launches nothing itself,
unless given `--resume`, which resumes in the CLI process; otherwise the
continuation sweep finds the run on its next pass. That holds on a
filesystem datastore. On a synced one an approval changes the run record,
which serve does not pull after boot, so a local approval is seen only by the
instance it was made beside, or after a restart; a local signal is seen
everywhere, since outcomes are read from the control-plane store. An
approval through serve on a run that also waits for a signal launches nothing
either (`allGatesDecided` requires no signal waits); the sweep continues that
run once its waits are settled. A suspended run with every
gate decided carries the derived `awaitingResume: true`, so the run index and
`workflow.run.search` can list it.

**Continuation.** Serve also continues a suspended run nobody is about to
decide anything more on (swamp-club#3108). `decideContinuation`
(`src/domain/workflows/run_continuation.ts`) reads the run record together
with the wait outcome records: the run is suspended, no step is still
running, no gate is undecided, no step waits on a nested run, and every wait
for a signal has an outcome of any kind. A caller allowed to move a parent
past a finished child passes `NestedRunLink` as a third argument, and then a
nested wait no longer blocks once its child is read here and has finished
(`childrenState`). An unfinished child blocks with `nested_run`. A child whose
record is unreadable or missing, or a broken link, blocks too, since a record
not yet copied to this instance reads as missing and resuming over it would
fail the step for good; it is reported as `nested_run_unread`, but only when
nothing else holds the run back.
`continueSettledRun` (`src/serve/resume_launcher.ts`) passes it for a signal,
and then applies the same `Workflow.shouldAutoResume` policy and launches the
resume through `startDetachedResume`. For the sweep it passes it only to report
a parent whose own wait timed out, and never launches on that verdict. It is
called from two places:

- The instance that accepts a signal calls it once the caller has its reply
  (`continueAfterSignal` in `src/serve/signal_delivery.ts`), charged to the
  signaller. When that instance has no record of the run and its datastore is
  synced, it first fetches the record. Only a record that is missing is
  fetched: a pull overwrites a local file that differs from the remote, and a
  record that is here may hold a change not pushed yet. The download is made
  under the sync gate and given 30 s (`RUN_RECORD_HYDRATE_TIMEOUT_MS`); a
  run it gives up on is left to the sweep. A run still in `ActiveRunRegistry`,
  because a sibling step is running or it saved `suspended` and has yet to
  commit, is continued once it leaves (`continueOnceRunLeaves`), without holding
  the signal's reply; later signals for it join that one wait, which is charged
  to the latest signaller. A run aborted meanwhile, by a cancel or its max
  duration, is not continued. The sweep passes a registered run over.
- The continuation sweep (`src/serve/continuation_sweep_service.ts`) offers
  it every suspended run this instance has, at boot and then every
  `--continuation-sweep-interval` (default 30 s; `0` disables). The boot pass
  runs in the background: it reads every suspended run, and serve does not
  hold its readiness on that, nor its shutdown on a run index rebuild that
  read needs (swamp-club#3472, see the run index cache). The sweep is
  what retries a launch lost to a full registry, a shutdown or a crash, and
  what continues a run signalled, or on a filesystem datastore approved, by a
  local command. It is also what notices a deadline under serve
  (swamp-club#3109, see "Timing out" under Wait for Signal): a run held back
  only by a wait past its deadline has that wait settled as `timed_out` and
  continues, so the step fails with `wait_timeout` and its `failed` handlers
  run with nobody asking. A wait past its deadline on a run held back by a
  nested run is settled too, but that run is not continued (see "Gates inside
  a nested workflow"). On its first
  boot after an upgrade it therefore launches every run that was already
  settled and left suspended, when the workflow's policy allows.

Nothing is authorized at the launch. The stored outcome is the authorization,
as an approval is for its own auto-resume: with auto-resume on, a `signal`
grant releases the rest of a run that was authorized when it started. A wait
settled by the local `swamp workflow signal`, or as timed out, releases it
with no principal at all. No inputs can be supplied on this path, which is
why a workflow that declares inputs must opt in itself, and why
`swamp workflow validate` fails a workflow that waits for a signal, declares
inputs and leaves `autoResume` unset.

A run the launcher cannot continue stays suspended. Each reason is logged and
audited once per suspension, as `workflow.auto_resume_skipped` (the workflow
is gone, a local command left its claim behind) or
`workflow.auto_resume_failed` (the registry refused, the workflow changed
shape, the claims could not be read, the resume failed), and the next pass
tries again. A resume that finds the run no longer suspended, or its claim
held by another, lost a race to a peer or a person and is not reported.
Neither is a run whose auto-resume policy is off: left suspended is what its
owner asked for.

A suspended run with a cancelled wait is never continued. Only a run being
saved as ended cancels its waits, so a record that still says `suspended`
beside a cancelled wait is a copy from before a peer cancelled the run. No
claim marks a cancel, so the wait's outcome is what tells such a copy from a
run to resume: resuming it would fail the wait, run the steps that follow a
failure, and push over the cancelled record. The auto-resume of a parent
(`autoResumeParentAfterChild`) refuses a cancelled wait of the parent's own
for the same reason.

A resume that was launched and then failed, leaving the run suspended, is a
different case from a launch that was refused: the run is still settled, and
whatever failed is likely to fail again. Serve tries that suspension again
only after a backoff that doubles with each failure, from 30 s to 15 min, and
audits the launch and the failure once each. The backoff is kept in memory
per instance, so a restart or a change to the run's suspension starts it
over. It does not hold back a manual `swamp workflow resume`.

A claim left by a local `workflow resume` that died before saving the run is
never replaced by serve, which cannot tell a dead local command from a live
one. Where its run records are current, serve reports such a claim once it is
a minute old (`held_by_local_command`); a manual resume replaces it.

**Continuation claims.** Two serve instances on one datastore must not both
resume a run, and on a synced datastore each reads its own cached copy of the
run record, which can still say `suspended` after a peer resumed the run. The
run's lock serialises two resumes but does not refresh a copy. So every
resume of a suspended run, from serve or from `swamp workflow resume`,
creates a continuation claim inside the run's claim, in `takeOverRun`
(`src/domain/workflows/continuation_claim.ts`):

- The claim is keyed by the run and a suspension key, a digest of the run
  record's step statuses, times, wait IDs and gate decisions
  (`suspensionKeyOf`). Every host derives the same key from the same record,
  and a copy from before a resume derives the key that resume already
  claimed. A resume refused because a wait is still open or a gate undecided
  changes no step, so it is refused before the claim: a claim kept on an
  unchanged key would hold off every later resume.
- It is created once (`putIfAbsent`) in the control-plane store serve writes
  its heartbeats to, and kept until the run is deleted. A resume that is
  restored before anything ran releases it.
- A claim held by a serve instance with a live heartbeat refuses every other
  resume, manual ones included, with a message naming the instance. Serve
  writes a heartbeat only to a remote control plane, so this applies on a
  synced datastore alone: on a filesystem datastore a serve instance's claim
  always reads as dead, and the run's lock and its record, which every
  process there reads directly, are what refuse a second resume. A manual
  resume replaces any other holder. Serve replaces only a holder known to be
  dead, and only when its own run records are current: on every pass on a
  filesystem datastore, and on a synced one only in the boot pass, which
  follows the boot hydration. A replacement creates the next generation of the
  claim and never deletes the old one, so two instances that both see a dead
  holder cannot both take its place.

Serve's resume also takes the run's lock-backed claim, which only
`swamp workflow resume` took before. On a filesystem datastore that lock and
the shared run record already give a single resume; the continuation claim is
what gives it on a synced one.

Limits on a synced datastore: the sweep does not start when the boot
hydration failed, or when the datastore has no shared control-plane store
that can create a record atomically, where serve takes no claims, since a
claim on one host's disk tells its peers nothing and no claim at all leaves
two instances free to resume one run from their own copies; a run whose latest suspension only a dead instance had, or
whose claim a dead instance holds, waits until some instance restarts; and
taking over a dead holder's claim resumes from the stored record, so steps
that holder ran and never pushed run again, as they do when a person resumes
a run after a crash. A datastore whose control-plane store cannot create a
record atomically has no claims, and a resume there takes none.

A claim does not cover every copy that is behind. A peer that cancels a run
after its last wait was signalled, or ends a run that had only decided gates,
takes no claim, and wait outcomes are written once, so this instance's copy
still reads as suspended and settled. Before serve continues a run by itself
on a synced datastore it therefore compares its record of the run with the
remote one, byte for byte (`RunRecordCurrency`, built by
`runRecordCurrencyOver` over the sync service's `fetchContent`, which reads
the remote file without replacing the cached one). `continueSettledRun` looks
once before it registers the run, and the resume looks again under the run's
lock-backed claim (`requireCurrentRecord`), which is what decides. A record
that differs is left alone without an event, like a claimed one, and looked
at again after ten minutes; that includes a record with a change this
instance has not pushed yet. A remote that cannot be read leaves the run
suspended with one `workflow.auto_resume_failed` event
(`run_record_unreadable`). The comparison covers the continuation of a
settled run, by a signal or by the sweep. The auto-resume after an approval
is not compared, since the approval it follows is a change this instance has
not pushed yet, and neither is the auto-resume of a parent. A peer's
change that is saved and not yet pushed is not seen.

A repository that keeps its run records out of the datastore
(`runsLiveInDatastore`) has one copy of each and is not compared. A sync
service without `fetchContent` gives serve nothing to compare with
(`@swamp/s3-datastore` and `@swamp/gcs-datastore` have it from
`2026.10.07.1`).
There the sweep runs its boot pass, which follows the boot hydration, and no
later one (`bootPassOnly`): a lost launch, or a run signalled by a local
command, then waits for a restart or a manual resume. A signal that arrives
at the instance is still continued at once.

A run suspended by `swamp workflow recover` is never continued. Recovery
marks the run record (`recovered: true`, `WorkflowRun.awaitsResumeAfterRecovery`)
and `continueSettledRun` leaves a marked run alone without a word: the steps
recovery reset had an unknown outcome, and no signal or approval released
them, whatever gate was decided earlier in the run. Any resume clears the
mark, so a later suspension of the same run is continued as usual. A run
recovered by a build without the mark has none. The auto-resume after an
approval and of a parent do not read the mark.

On a synced datastore every copy of a run a peer resumed stays `suspended`
on this instance until it restarts, and their number only grows. Serve
remembers a suspension it found held by another and looks at it again every
ten minutes, not on every pass, since each look reads the datastore.

Every resume serve starts by itself takes its claim as an automatic one, the
auto-resume after an approval and the resume of a parent included: none of
them replaces the claim of a holder it cannot prove dead. A serve holder is
dead once its heartbeat is older than its own `--stale-ttl`, which it
publishes in the heartbeat so that a peer or a local command with other
settings judges it the same way.

Serve registers the resume before it saves the run as `running`, so a search
right after an approval can still list the run as suspended and awaiting
resume. The dashboard therefore takes "serve is driving this run" from the
health stream's active runs, not from the approval that started it
(swamp-club#3005). A run listed there shows as being resumed, with no Resume
action, whoever approved it. A view refetches its runs when a run starts or
stops, or while a run serve drives still reads suspended. Without a health
snapshot, only an approval made in the same view (its `autoResumed: true`)
hides Resume.

`swamp workflow reject <workflow> <step> --run <id>` marks the step and the run
as failed. No resume is needed. Before the run is marked failed, the work the
rejection leaves unfinished is settled as a cancel settles it (see
[Cancellation](#cancellation)): every other waiting gate fails with error
`cancelled`, pending steps are skipped or fail as `cancelled`, and their jobs
end, so the failed record holds no job `running` and no step
`waiting_approval` (swamp-club#2905). As on a cancel, a step with a `guard`
whose `dependsOn` is met stays `pending`, and its job stays `pending` or ends
`unknown`: its guard never decided.
The run still reports the rejected gate
as its failed step. `swamp workflow resume <workflow> --run <id> --from <gate>`
reopens that settled work along with the rejected gate: each gate asks again,
with its approval `timeout` counted from the new wait. Each attempt has its own
start time, which a decision can name with `suspendedAt` (`--suspended-at`): a
decision for an earlier attempt is refused with `gate_reopened`. With no job
named, the time also picks among gates that share a step name.

**Gates inside a nested workflow (swamp-club#2736).** A workflow step runs its
child workflow as a run of its own. When the child suspends at a gate, the
parent suspends too: `runWorkflowStep` keeps the child's `suspended` event out
of the parent's stream, as it does the child's `completed` and `cancelled`,
and parks the parent's step in `waiting_approval` with a `nestedRun` link to
the child (`StepRun.waitForNestedRun`). The child records the step that
started it as `parentRun`, with its nesting depth and the names of the
workflows above it, so a resume of the child keeps the depth limit and cycle
detection. Every child records `parentRun` when it starts; the parent's step
records `nestedRun` only once its child suspends, so the parent of a nested
workflow without gates is unchanged, and an interrupted parent recovers as
before. The exception is a serve shutdown: it links each child it cut off, so
the interrupted parent waits on that child instead of re-running its step
(swamp-club#4802; see the shutdown section of `design/primitives/serve.md`).
Both links are validated from both ends before they are followed
(`NestedRunLink` in `src/domain/workflows/nested_run_link.ts`); a malformed
link is kept as written and never followed. The parent emits its own
`suspended` event, naming the step and, in `nested`, the child run. The
child's `approval_requested` event still reaches the parent's stream, and
carries the child's workflow name, so its approve hint names the child. In
`--json` output the suspended document's `approvalRequired` names the gate to
decide with its `workflowName` and `runId`: the gate the child, or a run below
it, requested in the same stream. When the stream carried none (a resume that
found the child suspended again), it names the waiting step of the parent.
`waitingOnNestedRun` names the child the step waits on. A direct gate's
`approvalRequired` names its own run the same way.

The child stays an ordinary suspended run. It is approved, rejected, resumed
and cancelled on its own run, with today's commands and authorization:

1. `swamp workflow approve <child> <gate> --run <child-run>`, then
   `swamp workflow resume <child> --run <child-run>`.
2. `swamp workflow resume <parent> --run <parent-run>`.

Nothing writes the parent while this happens. Whether the parent can resume is
derived from the child. `findWaitingApprovalStep` reports gates only, and a
nested wait keeps the persisted `awaitingResume` false. `workflow.run.search`,
`workflow history get` and the dashboard derive it from the child runs instead
(`nestedWaits`, and `awaitingResume` once every child finished). A parent
resume, from any entry (CLI, serve, auto-resume, and serve's recover, which
resumes), first checks every nested wait and refuses, changing nothing, while a
child has not finished
(`NestedRunPendingError`, naming what settles each child: approve, resume,
recover, or cancel). A child whose record cannot be read (a file that does
not parse, or a read that fails) may or may not have finished, so the same
check refuses with `NestedRunUnreadableError`, naming the child and the two
ways on: repair the record and resume, or cancel the parent. The read error is
logged as a warning and kept out of the message, since a parse error quotes
the record. The derived `awaitingResume` stays false for such a parent, and
serve names the child only to a principal that may read its workflow, as for
`NestedRunPendingError`. `swamp workflow recover` never resumes: it resets an
interrupted parent to suspended, and the resume that follows is refused until
the children finished. Once the children finished, the resume re-enters the
nested step without evaluating its trigger or guard again and reads the
child's outcome (`settleNestedWait`):

- succeeded: the step adopts the child's outputs, as a child that never
  suspended gives them (see [Steps](#steps)). The step output records the
  key names of any inputs the child's resume was given, and the adoption is
  logged. Who could resume or retry the child is governed by the child
  workflow's own authorization; nesting it accepts that.
- failed on a rejected gate: the step fails as a rejected approval, so a plain
  retry of the parent refuses it, as it does a direct gate.
- any other failure, cancelled, missing, or a broken link: the step fails.
- running again (resumed or retried since the check): the parent suspends on
  it again.
- unreadable since the check: the parent suspends on it again, so a record
  that can be repaired never fails the step.

Rejecting the child therefore needs a parent resume to take effect. In serve,
once a child's resume or reject ends, the parent is resumed for the same
caller (`autoResumeParentAfterChild` in `src/serve/resume_launcher.ts`) when
the parent waits on that exact child and no other, has no gate of its own or
step still running, every wait for a signal of its own has an outcome, its
workflow's auto-resume policy is on, and the caller still holds a grant on
the parent: `approve` when the child was continued by an approval, `signal`
when it was continued by a signal (swamp-club#3108). The continuation sweep
never resumes a parent that waits on a nested run, finished or not, since it
has no caller to decide that grant for, so a child the sweep continued leaves
its parent to be resumed by hand, and serve logs the command when that child
ends. A wait of the parent's own that timed out releases nothing past the
child: a step that depends only on the nested step would otherwise run on
output the child's caller drove, with no grant on the parent. The sweep settles
such a wait while the parent still waits on its child, and once every child has
finished, logs the resume command and audits `workflow.auto_resume_skipped`
with `reason=nested_run`, once per suspension. When a child's record cannot be
read it says so instead, with `reason=nested_run_unread`. Either comes only
after the continuation claim and the record comparison a launch makes first, so
a copy of a run a peer has already resumed is not named. The command carries
the workflow's current name and the address of this serve, since a v3 datastore
refuses a resume that does not go through it. A child whose caller holds the
grant still resumes the parent after the timeout, as above. That grant is
decided again, with no socket, from the caller's server-token record as of the
last membership refresh (`decideSubjectAccess` in `src/serve/handlers/shared.ts`).
A parent this instance still drives is awaited first. Each skip is audited as
`workflow.auto_resume_skipped`; no auto-resume starts once shutdown began.

When the child finishes first and the parent's own signal arrives last, that
signal continues the parent instead (`continueSettledRun` with a signal cause),
as an approval of the parent's own gate already does: whoever acts last needs
a grant on the parent, and the signal's sender was authorized to signal the
parent's workflow, so the child's caller is not asked about the parent then.
Before it decides, `continueAfterSignal` fetches the record of any child the
instance does not have, as it fetches a missing parent, under the sync gate
and best effort. A parent held back only by a child whose record still cannot
be read stays suspended: serve logs the `swamp workflow resume` command for it
on each such signal that passes the same checks, and audits
`workflow.auto_resume_skipped` with `reason=nested_run_unread` once per
suspension. A parent whose last signal was sent by a local command, or whose
signal-driven launch was lost, is left to be resumed by hand as well, since the
sweep does not move it past its child.

When a parent ends while a step still waits on a child (a reject of its own
gate, a cancel, a supersede), the parent settles itself first: `cancelAndSettle`
and `completeAndSettle` mark each such step failed with `detachedNestedRun`.
The step's error names the child but not its state, which may have changed
since the parent last read it. Such a child is a *detached nested run*. Two
things then keep it from continuing (swamp-club#2867).

**The cascade.** A cancel, a reject and a supersede cancel the detached
children with the parent (`createNestedCascade` in
`src/libswamp/workflows/nested_cascade.ts`, injected into
`workflowCancelSuspended`, `workflowReject` and `supersedeSuspendedRuns` as
their `cascade` dependency). It is best effort and never changes the parent:

- It follows only a link both runs agree on: the parent's step names the
  child, and `NestedRunLink.resolveChild` finds the child naming that step
  back. A run that does not link back is left.
- A suspended child is cancelled under its own claim, read again there, and
  the cascade then recurses into the runs that child waited on, down to the
  nesting depth limit.
- Whether a suspended child's owner still runs is read from its run tracker
  row (`suspendedRunOwnerStillRuns`), never from the record's status or pid:
  a run saved suspended can still have sibling steps running, and a resumed
  run that suspends again restores the pid of its first owner.
- A running child is asked to stop only by a caller that drives it (serve,
  for a run registered in that instance), and is not waited for.
- With a `RunRecordCurrency` (a synced datastore whose sync service has
  `fetchContent`), a child whose local record is not the datastore's is left:
  a peer may have approved it.

The command reports three lists: `cancelledNestedRuns`,
`stopRequestedNestedRuns`, and `detachedNestedRuns` for every child left
unfinished, each with the command that cancels it (the `--server` form when
serve owns it). A child that already finished, or no longer exists, is in
none of them; one that cannot be read is reported as left. The local CLI
leaves a child a serve instance owns, and one another local process is
running, to their own cancel.

**The refusal on the child.** A suspended nested run asks, before it is
approved, rejected or resumed, whether the runs above it still wait
(`NestedRunLink.parentVerdict`, walking up `parentRun`; applied by
`settleOrphanedNestedRun` in `src/domain/workflows/orphaned_nested_run.ts`,
called from approve, reject and the resume's take-over under the run's
claim). An *orphaned nested run* is one where a run above ended, or where the
parent's step moved on to another child. It is cancelled there and the
command fails saying so: the run writes its own record, so the rule that no
run writes another run's record holds. This covers every path the cascade
does not reach: a run aborted in its own process, the stranded-run reaper,
serve's bulk cancel and supersede, a child owned elsewhere, and a cascade
that failed part way. A delivered signal continues a run through the same
resume, so it is refused there too.

- A parent that has not saved its wait yet (it records the link only once
  the child has suspended) still awaits a child its step started. An
  interrupted parent still awaits.
- A parent that cannot be read, or no longer exists, refuses and writes
  nothing: a missing record is not proof that the parent ended.
  So does a parent whose step holds a nested run link that cannot be read:
  it does not show which run the step waits on.
- The cancel reason stored on the run names no other run. The reason is
  shown to any reader of the run, and its `parentRun` link, which serve
  returns only to a reader of the parent's workflow, names the parent.
- With a `RunRecordCurrency`, a verdict of awaited is confirmed against the
  datastore for every run above. One whose local record differs refuses with
  nothing written, and the command can be tried again. A verdict of ended is
  terminal and is trusted from the local copy, but the run's own record is
  confirmed before the cancel is written: a copy behind the datastore's may
  show a suspension a peer already finished.
- A resume leaves a run whose owner still saves it to its own refusal: a
  cancel written then would be saved over.
- A failed nested run is finished: its retry is left alone.

`swamp workflow approvals` marks an orphaned run's row `parentEnded` and
offers only its cancel. A row whose parent has no record is marked
`parentMissing` and offers only its cancel too; the cancel is not refused.
Listed through `--server`, such a row keeps every command: serve fetches a
parent record it does not hold before it decides, so the record may only not
be local yet.
Run garbage collection keeps a finished run while a nested run one of its
steps started has not finished or cannot be read, so cleanup does not remove
the record a child's refusal depends on. A run whose `parentRun` an older binary dropped is
not seen as nested by the refusal; the cascade still reaches it from the
parent's step.

Not done: finding the children of a parent that crashed before saving its
wait (they carry a `parentRun` but the parent has no link to them; the
refusal cancels them when they are next touched), and ending an interrupted
nested run with its parent (it is recovered first, and the resume that
follows cancels it).

Supersede skips runs that have a `parentRun`. Run cleanup keeps a finished child while its
parent exists and has not finished (an interrupted parent still counts).
A child inherits its parent's serve instance id, `initiatedBy` and
`initiatedByUsername`, so its cancel is routed as its parent's is, and its
`run.initiatedBy` names the parent's initiator.

Older binaries drop `nestedRun` and `parentRun` when they save a run, and see
a nested wait as a gate: approving it there would succeed the step without the
child's outputs. An older binary that approves or resumes the child saves it
without `parentRun`. `NestedRunLink.resolveChild` still accepts a child with no
`parentRun` at all when the fields such a save keeps agree with the waiting
step: no trigger source of its own, the parent's `initiatedBy`, and a start no
earlier than the step's. The parent's resume logs that it read the child this
way. A malformed or mismatched `parentRun` is never accepted. Serve does not
auto-resume a parent from such a child, since the child no longer names it:
resume the parent yourself.

`swamp workflow approvals` lists suspended runs awaiting approval, one row per
run, leaving out runs whose gate timed out. Each row names the first waiting
gate (`findWaitingApprovalStep` in `src/domain/workflows/workflow_run.ts`) and
shows the run id, suspended-at time, inputs digest, and ready-to-run
`--run <id>` approve/reject/resume commands. It supports `--server` /
`SWAMP_SERVE_URL` / `SWAMP_SERVER_URL` through the read-only
`workflow.approvals` wire-protocol endpoint (`read` authorization verb).

The listing finds suspended runs before it reads any definition: one
`findGlobalByStatus("suspended")` pass over the workflows that have runs,
bounded by the search scan permits and cancelled with the request, then
`findById` for each workflow one of those runs belongs to. With nothing
suspended it reads no definition, which matters because the dashboard sidebar
asks for it on every page. The pass takes each workflow's suspended runs from
its run index snapshot (see "Run Index and Run Search"), which holds what a
whole read of the index would, so a run with nothing changed since costs two
stats, not a read of the index. Rows are ordered by workflow name, then oldest
run first. A suspended run whose definition is gone is not listed.

**Programmatic gate control (not wired):** `MethodContext` declares
`context.approveWorkflowGate()` / `context.rejectWorkflowGate()`, but nothing in
production builds the `WorkflowGateService` behind them.
`createWorkflowGateService` (`src/libswamp/models/workflow_gate.ts`) is called
only from tests. `src/libswamp/workflows/run.ts` leaves it unwired on purpose,
because behavior code bypasses authorization. On a remote worker both return
`{ ok: false }` (`src/worker/remote_method_context.ts`). Use the CLI or the
`workflow.approve` / `workflow.reject` WebSocket requests instead.

**Resume inputs (`--input`):** `swamp workflow resume` accepts `--input`,
`--input-file`, and `--stdin`, parsed as in `swamp workflow run`. They supply
values not available at the original run, such as the vault key name of a
credential minted during the gate. As on a run, each
supplied value is coerced to its declared input type, and its value merged over
the stored inputs is checked against the workflow's input schema; a mismatch
is refused before the run changes (`coerceResumeInputs` in
`src/domain/workflows/execution_service.ts`). The local CLI reports the refusal
as `input_validation_failed`; serve reports every resume error as
`workflow_resume_failed`. Resume inputs are deep-merged
over the inputs captured at suspension (`deepMerge`): existing keys stay,
nested records merge key by key, and the resume `--input` wins on a collision.
The merged set is on the expression context before evaluation, so post-gate
`inputs.*` expressions see the new values.

Evaluation stays strict: the whole workflow is evaluated at run start, so a
plain read of an input the run does not have, such as `${{ inputs.authKey }}`
in a step after the gate, fails the run at start with `No such key`. A late
input, one the run starts without and a resume supplies, is declared in the
input schema, not `required` and with no `default`, and read in a form that
tolerates its absence: `${{ has(inputs.authKey) ? inputs.authKey : '' }}`,
`${{ inputs.?authKey.orValue('') }}`, or inside `vault.get(...)`, which is
resolved when the step runs. The resume re-evaluates the workflow with the
merged inputs, so the step sees the supplied value. For audit, the run record's
`resumeInputs` lists the key names supplied at resume.

A run's inputs are write-once (swamp-club#3583). A resume may add a key the run
does not have. A key the run has keeps its value: a gate that checked it, an
approval that showed it, or a nested workflow step that forwarded it would
otherwise let the steps after it act on a value nothing before them saw.
`checkResumeInputOverrides` (`src/domain/workflows/resume_input_guard.ts`)
compares each supplied top-level key with `run.inputs`, after type coercion and
deep merge, and reads nothing else: not the workflow file, not the behavior
definitions, not the evaluated caches, not what any step read. A key
re-supplied with its stored value is no change; `cfg={"a":1}` merged over a
stored `{"a":1,"b":2}` is no change; a schema default counts as a value the run
has. A different value is refused before anything changes, coded
`resume_input_immutable` locally, with the run id, the refused keys and the way
out, never a value: for a suspended run the cancel command (`suspendedWayOut`:
`swamp workflow cancel <wf> --run <id>`, or `--run <id> --server <url>` for a
run serve started) and then a new run, for a failed run a new run. A `--from`
retry makes no difference: a changed value always needs a new run. The message
stays under serve's 512-character error limit.

The guarantee covers values, not absence. A step before the gate can read a
late input in the same tolerant forms and see its absence, or a fallback such
as `orValue('dev')`, and the resume may still add the input. Telling whether a
finished step did that needs to know what it read, which is the inference this
rule does not do ([input-pinning](../enablers/input-pinning.md)). The pattern
that makes a late input safe: a late input that must be checked or approved
gets its own check and gate after it arrives. One gate suspends the run, the
resume supplies the input, a step checks it, a second gate shows it, and the
second resume runs the rest. The input is a value the run has before the second
gate, so the write-once rule pins it from there. A step before the input
arrives does not read it; a fallback belongs only in a step after the gate that
supplies the value.

A run started with `--last-evaluated` replays the evaluated workflow cache,
whose steps were resolved when it was written, so it runs and records the
inputs the cache was evaluated with. Runtime expressions (`vault`, `env` and
clock reads such as `now()`) are kept raw in the cache, so a replay reads the
current clock rather than the time the cache was written
(`design/enablers/expressions.md`, Clock). The cache records them (`evaluatedInputs`,
written by `workflow evaluate` and by every fresh run, after type coercion and
schema defaults; `{}` for a workflow evaluated with none). The cache is read
once per start, in the libswamp run path, through the supersede deps'
`evaluatedCache`, a required field so no caller that supersedes can leave it
out (`src/libswamp/workflows/run.ts`), and that one copy serves the input check,
superseding and execution: a `workflow evaluate` or fresh run in between cannot
replace the cache after predecessors matching the first copy were cancelled.
The execution service takes the loaded cache as a run option (`evaluatedCache`)
and loads it by name only for a caller that superseded nothing. Before the run
starts, each supplied `--input` must equal its recorded value after coercion
and merge; a differing key, or one the cache was evaluated without, refuses the
run, naming keys only, with a pointer to `workflow evaluate` again or a run
without the flag (`replayInputs` in `src/domain/workflows/persisted_workflow.ts`).
A cache that recorded no inputs is refused too, and the cache says why:
`evaluatedInputsOmitted: sensitive` when an input held a sensitive value, which
the cache file must not carry (`recordableEvaluatedInputs`), so the cache is
never replayable and running fresh withholds them again; neither field when the
cache was written before inputs were recorded, so running the workflow fresh
once rewrites it. A parent starts nested child runs fresh, never with
`--last-evaluated`, so the non-replayable refusal only meets a secret-input
workflow run directly with the flag. Superseding matches a `--last-evaluated`
run on the inputs it will record, the loaded cache's under the supplied ones,
and a run the check refuses supersedes nothing (`supersedeMatchInputs` in
`src/libswamp/workflows/supersede.ts`). The run records that it replayed the
cache (`replayedEvaluatedCache`), and a resume of it is an ordinary resume: it
re-evaluates the workflow on disk with the run's inputs and takes new keys
under the write-once rule.

A behavior step of a `--last-evaluated` run evaluates its definition fresh, as
a fresh run does: against the run's inputs, the step's own arguments and the
outputs of the steps before it. Those inputs equal the ones the cached workflow
was resolved with, so the step and the workflow agree, and no definition cache
is read, so another workflow's run or `model evaluate` rewriting the by-name
definition cache cannot change what the step runs. The definition caches are
still written by fresh runs and by `model evaluate`, and
`swamp behavior run --last-evaluated` keeps reading its own behavior's cache. A
replayed run still skips the workflow's evaluation, forEach expansion included;
it no longer skips each definition's.

The run records the merged inputs it resumes with (`captureInputs` in
`resumeWorkflow`, after the resume's provenance is derived), so the run record,
its summary and the history index show the values the remaining steps ran with.
`run.inputs` holds the same merged set, so a step still to run sees one value
through `inputs.X` and `run.inputs.X`. A child's deferred bindings leave out
every key supplied at resume under both (`resumeDerived` names `inputs.<key>`
and `run.inputs.<key>`), on every later resume too. A vault selector using one
of those keys is bound in the parent before handoff. The child retains the
selected reference and checks its own vault access when resolving it, even
after it suspends and resumes. This also covers selectors from resume-derived
`forEach` items. Other resume inputs remain absent from the deferred bindings.

Resume inputs are ordinary inputs once merged. Their values are substituted and
persisted wherever run inputs are: evaluated definitions, step data of behaviors
that record their arguments, the run record, and child runs they are forwarded
to. They are not a secret channel. A credential minted during a gate is stored
with `swamp vault put` while the run is suspended, and the post-gate step reads
it with `vault.get(...)`, which is resolved per step, redacted in step data, and
left raw in evaluated definitions. Resume passes at most the vault key name
(swamp-club#2585).

**Input persistence:** A run's effective inputs are captured on the run record
at run start (`run.captureInputs` in
`src/domain/workflows/execution_service.ts`, saved by the first `saveRun`) and
again at suspension. Every run's `inputs` block is on disk, so post-gate steps
can resolve `inputs.*` on resume.

**Execution report:** `swamp workflow history get --json` shows who approved or
rejected, when, and why a rejection was made. The step view has an `approval`
block with `status` (`approved` | `rejected` | `timed_out`), actor identity,
timestamp, and optional reason (`ApprovalView` in
`src/libswamp/workflows/workflow_run_view.ts`).

**Persistence:** The run record survives process restarts, a crash included:
on a v3 datastore the run checkpoints as it saves its record, so it
comes back at its last checkpoint (swamp-club#3587). Approve and resume
can happen from any machine with access to the repo (or a synced datastore).

**forEach compatibility:** A `forEach` expansion of a `manual_approval` step
creates N parallel gates, each approved by its expanded step name. `resume()`
refuses to start while any step is still `waiting_approval`
(`src/domain/workflows/execution_service.ts`), so all N must be decided first.

### Wait for Signal (`wait_for_signal`)

Pauses the workflow until a small JSON message arrives or a deadline passes. The
message becomes the step's output, so later steps branch on it with ordinary
guards. A `manual_approval` gate answers yes or no; a wait carries a value.

```yaml
jobs:
  - name: release
    steps:
      - name: review
        allowFailure: true
        task:
          type: wait_for_signal
          timeout: 86400
          schema:
            type: object
            additionalProperties: false
            required: [verdict]
            properties:
              verdict:
                type: string
                enum: [ship, fix, abandon]
      - name: ship
        dependsOn:
          - step: review
            condition: { type: succeeded }
        # A guard skips the step when it is truthy:
        # skip unless the verdict is ship.
        guard: ${{ steps.review.outputs.payload.verdict != "ship" }}
        task:
          type: model_method
          modelIdOrName: release
          methodName: deploy
      - name: escalate
        dependsOn:
          - step: review
            condition: { type: failed }
        task:
          type: model_method
          modelIdOrName: release
          methodName: escalate
```

```sh
swamp workflow run release              # runs to the wait, prints the wait ID, exits suspended
swamp workflow waits                    # lists waits: ID, workflow, step, deadline, schema
swamp workflow signal <waitId> --payload '{"verdict":"ship"}'
swamp workflow resume release           # continues the run
```

**Task fields** (`src/domain/workflows/step_task.ts`):

- `timeout` (required): seconds the wait stays open, at most 31536000 (one
  year). A wait never stays open forever. `swamp serve` can lower the maximum
  for the waits it opens (`--max-signal-wait-timeout`, see "Timing out").
- `schema` (required): the payload schema, checked by the same
  `InputValidationService` as workflow `inputs`
  (`src/domain/inputs/input_validation_service.ts`). It must declare
  `type: object` or `properties`: the flat form that `inputs` also accepts (a
  bare map of properties) is refused when the workflow is parsed, because it is
  ambiguous with the schema's own keywords. `type: object` alone accepts any
  object.
- The schema may use only keywords a payload is checked against: `type`,
  `enum`, `required`, `properties`, `additionalProperties`, `items`,
  `minItems`, `maxItems` and `uniqueItems`, plus the annotations `description`,
  `title`, `examples` and `$comment`. Any other keyword (`pattern`, `minimum`,
  `format`, `oneOf`, ...) is refused when the workflow is parsed. So is
  `default`, which is never applied to a payload; an empty `enum`, which the
  validator skips; and an object or array keyword on a nested schema that does
  not declare `type: object` or `type: array`, which the validator would not
  read
  (`unenforcedSchemaKeywords` in `src/domain/workflows/signal_wait.ts`). A
  payload comes from outside the workflow, so a schema never promises a check
  that is not made. `additionalProperties: false` closes an object at any
  depth, whether or not it declares `properties`. Workflow `inputs` keep accepting and ignoring such
  keywords.
- The schema may read `inputs.*`, which is resolved before the wait captures
  it. It may not read `self`, `steps`, `data`, `env` or `vault`: those are not
  resolved in a schema and would be compared with payloads as literal text.
  `workflow validate` refuses such a schema, and a step that reaches its wait
  with an expression still in its schema fails instead of opening a wait no
  payload could satisfy.

- `key` (optional, swamp-club#3209): a name at most one open wait of the
  workflow holds at a time. A literal of 1 to 64 lowercase letters, digits,
  hyphens and underscores, starting with a letter or digit, and not a
  Windows device name (`con`, `prn`, `aux`, `nul`, `com0` to `com9`, `lpt0` to
  `lpt9`), which could not be a directory of a filesystem datastore there
  (`isWaitKey` in `src/domain/workflows/signal_wait.ts`). It takes no
  expression, so the workflow definition is the list of its valid keys. See
  "Keys" below.
- `scope` (optional, needs a `key`): the name of one workflow input. Each run
  then holds the key for its own value of that input, so many runs wait on one
  key at once, one per value. It is a literal name, not an expression.
  `workflow validate` refuses a name the workflow does not declare and an input
  that is not `type: string`, and warns about one that is neither required nor
  given a default. See "Scopes" below.
- `acceptEarly` (optional, swamp-club#3212): the number of seconds a signal by
  key may arrive before the wait opens, at most 3600. It needs a `key`, and a
  wait that sets it may hold no expression in its schema, `inputs.*` included:
  an early payload is checked against the schema in the definition, before any
  run exists to resolve one. `workflow validate` refuses both. See "Early
  signals" below.

**Terms.** A _wait_ is one pause of one step for one message. Its _wait ID_ is a
random UUID issued when the step starts waiting. A _signal_ is the message
delivered to a wait. The _receipt_ is what swamp records about the signal. The
_deadline_ is when the wait stops accepting one. A wait's _registration_ is the
record that says where it lives and what it accepts. Its _outcome_ is how it was
settled: an accepted signal, `timed_out` or `cancelled`. A wait's _key_ is the
name its step declared, if any; a _claim_ is the record that says which wait
holds a key, and a _release_ is the record that takes the place of a removed
claim and leaves the key free. A key's _pending signal_ is a signal by key
that arrived while no wait held the key and is kept for the next one. Its _age
limit_ is the step's `acceptEarly`, which is separate from a wait's deadline:
the deadline says how long an open wait takes a signal, the age limit how long
before the wait opens a signal may have come. A pending signal is stored in a
_slot_, the generation of the claim it is meant for, and a _lapse_ is the
record that takes the place of a pending signal no wait took. These are
distinct from an approval gate and its `waiting_approval` status.

**Who sends a signal.** A person, through the CLI, serve's HTTP route or its
WebSocket, and serve's own services, through `createSignalSender`
(`src/serve/signal_sender.ts`), which lifecycle triggers will call. Serve's three
transports all go through `deliverAnswerAndContinue`
(`src/serve/signal_delivery.ts`): the same authorization, response audit and
continuation. A service's signal carries its lifecycle chain on the receipt,
which no reply, step output or run view shows. The method steps a run executes
after a wake carry the chain of the signal that settled its latest wait, and a
person's signal clears it. A wake inside a nested child counts as the parent's
once the nested step settles (see [signals](../enablers/signals.md)).

**The wait is state on the step, and its outcome is a record of its own.**
`WorkflowRun` stays the aggregate root and the run record stays the only source
for history and `steps.*`. `SignalWait` (`src/domain/workflows/signal_wait.ts`)
is a value object on the step holding the wait ID, the schema captured when the
step started waiting, the deadline and, once a signal was applied, the receipt.
The schema is captured, so a later edit to the workflow file does not change
what an open wait accepts.

Two write-once records live outside the run record, in the datastore's
control-plane store (`src/domain/workflows/signal_wait_records.ts`):

| Key                      | Written by                                     | Content                                                                    |
| ------------------------ | ---------------------------------------------- | -------------------------------------------------------------------------- |
| `waits/<waitId>`         | The executor, before the step is marked waiting | Workflow, run, job, step, deadline, captured schema                        |
| `wait-outcomes/<waitId>` | Whoever settles the wait first                 | An accepted signal (receipt and payload), `timed_out`, or `cancelled`      |

A keyed wait has a third family,
`wait-keys/<workflowId>/<key>/<generation>`, described under "Keys"; a scoped
one adds a segment for its scope, described under "Scopes".

A signal, a timeout and a cancel each try to create the same outcome key with
`putIfAbsent`, and exactly one succeeds. Every later attempt reads what is
stored and answers from it. The run record changes only inside a resume, which
holds the run's claim and applies the stored outcome to the step. So delivering
a signal never races a save of the run: it is safe while the process that
started the run still saves it, and from any host on the datastore.

`SignalWaitStore` (`src/domain/workflows/signal_wait_store.ts`) is the port for
the two families; `ControlPlaneSignalWaitStore`
(`src/infrastructure/persistence/control_plane_signal_wait_store.ts`) implements
it. `settle` creates the outcome and then reads the key back, and the caller
learns whether it won by comparing the stored outcome with its own, never from
the create's answer: a retried conditional write whose first reply was lost
reports the key as taken to the writer that took it. Both records are plaintext
in a store other writers can reach, so each is parsed on every read; one that
does not parse reads as unreadable, never as absent. Registrations larger than
256 KiB of encoded JSON are rejected before writing or suspending the step, so
every registration written fits the read limit.

The transitions live on `StepRun` (`src/domain/workflows/workflow_run.ts`):

- `waitForSignal(wait)` parks the step in the `waiting_signal` status.
- `applyWaitOutcome(outcome)` is the only way a wait ends: an accepted signal
  succeeds the step with the payload and receipt, `timed_out` fails it with
  error `wait_timeout`, `cancelled` fails it with error `cancelled`. The payload
  is checked again against the schema the step captured before it is kept; an
  outcome of another wait, or one whose payload the wait would have refused,
  changes nothing. An outcome that names another run, or whose payload does not
  survive parsing unchanged (a reserved key such as `__proto__` is dropped by
  it), reads as unreadable and fails the step.
- `failUnreadableWait()` fails a waiting step whose stored wait cannot be read
  with error `wait_unreadable`. The wait is parsed leniently so a hand-edited
  record never makes a run unloadable; such a step has no ID to signal and no
  deadline to pass, so a resume fails it and logs a warning.
- `failUnusableOutcome()` fails a waiting step with `wait_unreadable` when its
  outcome cannot be read or applied. The outcome is written once, so nothing
  would settle that wait another way.
- `cancelOpenWait()` fails the step with error `cancelled` when the run ends.
- `resetToPending()` clears the wait, so a retry gets a new wait ID. The old
  wait is closed first, so a signal for the old attempt is answered, not
  accepted.

What a wait accepts is decided by `decideSignal`, a pure function over the
registration, so the rule is in one place and needs no run record.

**The `waiting_signal` status.** A waiting step does not reuse
`waiting_approval`. An older binary would list the wait as an approval gate, and
approving it would succeed the step with no payload. A status the older binary
does not know makes it refuse the run instead. swamp-club#3068 stored such a
step as `waiting`. A binary of that build writes the run record directly and
never reads an outcome record, so it would time out a wait whose signal had been
accepted, or settle one without closing it. Waits opened since therefore use
`waiting_signal`, which that build cannot parse. `isSignalWait` is true for
both statuses, a run suspended by the earlier build is handled by the same code,
and every view shows the step as `waiting`, so command output is unchanged. The
kind of wait is recorded beside the status (`wait.kind: signal`), which leaves
room for other kinds of wait. `isUnfinishedStatus`
(`src/domain/workflows/trigger_condition.ts`) is the one predicate for "this
step has not reached an outcome"; code that only needs to know that uses it
rather than naming the statuses.

The cost of the new status is accepted and is wider than the one run: see
"Mixing builds" below.

**Which datastores support a wait.** Wait records must be visible to every
process that can settle the wait, so `resolveSignalWaitSupport`
(`src/cli/repo_context.ts`) keeps them with the datastore and never under the
repository:

| Datastore                                                             | Wait records                                                                 |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| filesystem (the default, or a custom path)                            | `<datastore path>/_control/`, below the namespace when one is set            |
| custom, with the `controlPlane` capability and a store with `putIfAbsent` | The extension's control-plane store                                       |
| any other custom datastore                                            | Not supported                                                                |

Starting a run of a workflow that contains a `wait_for_signal` step is refused
on an unsupported datastore, before anything runs, with a message naming the
datastore type. A store local to one machine would accept a signal the run's own
host never sees, which is worse than a refusal. A wait inside a nested workflow
is refused when the child run starts. `swamp serve` keeps its other
control-plane records where they were; only wait records follow this rule.

The extension's store is opened on first use, not when a command starts
(`lazyRemoteStore`). The S3 and GCS extensions bind their namespace for good on
the first sync or control-plane call, and older versions fix the store's list
prefix when it is created, so a store made before a namespaced pull would list
under the wrong prefix. Every command builds a repository context; only one
that uses a wait binds the namespace with a pull, as
`initializeControlPlaneVaultForCli` does, and then creates the store. Whether
the store has `putIfAbsent` is known only then, so a workflow with a wait opens
it before it starts, on a new run and on a resume alike, and is refused if it
has not. A failure to open for another reason, such as the network, is passed
on as it is. Serve has bound the namespace
at boot and skips the pull. A failed open is tried again by the next call.

A run already waiting on a datastore that cannot hold wait records, suspended
there by swamp-club#3068, cannot be signalled. Its resume is refused, saying so,
while the wait is open, and past the deadline fails the step with
`wait_timeout` so `failed` handlers run; cancel also ends it.

**Keys.** A `wait_for_signal` step may declare a `key` (swamp-club#3209). It
is a second way to name a wait, for a sender configured once with a fixed
address: a signal can name the workflow and the key in place of the wait ID
(swamp-club#3210, under "Signalling" below). The rule that keeps the key
unambiguous is one key, one open wait.

`workflow validate` refuses the same key on two steps of one workflow, in one
job or across jobs, and a key on a step under `forEach`, where every iteration
would share it (`validateWaitKeys` in
`src/domain/workflows/validation_service.ts`). Both messages name the steps.

A step claims its key before it registers its wait
(`src/domain/workflows/wait_key_claim.ts`). Claims of one key are numbered
records, `wait-keys/<workflowId>/<key>/<generation>`, each created once with
`putIfAbsent`, following the generation pattern of continuation claims. A
claim holds the wait ID, the run, job and step, and the wait's deadline. The
holder of a key is the wait of its highest claim for as long as that wait has
no outcome (`decideKeyHolder`, a pure function over the highest record and
that outcome). `claimWaitKey` reads the highest record, settles an overdue
holder as timed out first, as every reader of a wait does, and creates the
next generation. Two steps that claim a free key at the same moment create the
same generation and exactly one succeeds; the create is read back and compared
by wait ID, never trusted by its own answer.

A step that reaches its wait while another open wait holds the key fails with
error `wait_key_held`, so `allowFailure` and `failed` dependents apply. No wait
is opened and nothing is registered for it. The log names the holding wait,
step and run; the step's error is the bare `wait_key_held`. The run's output
names the holder too (swamp-club#3214): `step_failed` carries `waitKeyHolder`
(workflow, key, run, step and wait ID), taken from the holder's own
registration and only when its workflow, key and run agree with the claim, so
a registration that is missing, unreadable or disagrees names no holder and
never changes the failure. `workflow run` and `workflow resume` print it under
the failure and, with `--json`, collect them as `waitKeyHolders`. Through serve
it is sent only to a caller who may read the holder's workflow. A second run
does not replace the holder: a run never ends another run's wait. The same
failure is given when the highest record of the key cannot be read, since its
holder is then unknown, and when eight creates in a row were lost to other
claimants.

The key names the wait currently open under it, not one attempt. A step that
is reset closes its wait as before, and its next attempt claims the key again
as a new claim with a new wait ID. A step whose process stopped between its
claim and its registration finds the highest claim naming its own run, job and
step with no outcome, and opens the wait that claim names instead of a second
one. The key is kept on the wait in the run record and on the registration, so
a registration rebuilt from the run record keeps it. A store error in the claim itself or in the registration that follows it settles the wait the claim names as cancelled before the error is passed on. A create that landed and could not be read back, or a registration that failed, therefore does not leave the key held; where that settle fails too, the abandoned-claim rule below frees the key.

Claims live as long as outcomes, because the holder decision reads the
outcome: nothing is removed when a run ends. They are removed with the run's
records, by the run garbage collection, by deleting the workflow and by the
sweep (`releaseKeyClaims`, called before the outcomes are removed). The
highest record of a key is never deleted to be replaced. A deleted number
would come back into use, and a claimant that read the old highest and one
that read after the delete could both create a claim and both open a wait. A
claim that is the highest of its key is superseded first by a _release_, the
next generation of the same family, which names no wait and reads as free;
then the claim is deleted. A release below the highest of its key is removed
in the same pass, so at most one is left per key until the next claim.
Deleting a workflow removes every record under its `wait-keys/<workflowId>/`
prefix. A claimant that finds a key held reads the highest record once more
before it answers: a claim whose outcome went with its run was superseded
before that outcome was removed, so a holder that is still the highest record
is a wait that is open.

A claim can be left with no wait behind it: its process stopped, or failed
inside the claim, before the wait was registered; or a build from before key
claims collected the run, removing the wait's registration and outcome and
leaving the claim it does not know. Such a claim would read as an open wait
until its deadline. So a claimant that finds a key held by a claim older than
five minutes (`WAIT_KEY_UNREGISTERED_GRACE_MS`) whose wait has no registration
settles that wait as cancelled and claims the key (`settleAbandoned`). A step
registers its wait straight after it claims, and a registration is removed only once its wait has an outcome or its run is gone, so a wait with neither record is
not one a signal could reach. The outcome is what makes this safe, not the
clock: it is created once, like any other, so a step that was only slow and
registers after all holds a wait that is already closed. A signal for it is
answered closed and a resume fails the step with `cancelled`. A registration
that cannot be read is not absent, and its claim keeps the key. The step that
made the claim still takes its own wait over, whatever the claim's age.

**Scopes.** One open wait holds a key at a time, so twenty change requests
could not all wait on `approved`. A step that sets `scope: change` claims the
key for its run's value of the `change` input instead. The rule becomes one key
and one scope, one open wait: everything under "Keys" and "Early signals" then
holds for each scope on its own, claims, generations, slots, releases, lapses
and idempotency keys included. A second run for the same value fails with
`wait_key_held`, and the holder it names carries `scope`. A key with no `scope`
is stored and behaves as it did before scopes.

The scope is read from the run's inputs when the step opens its wait
(`scopeOfInputs` in `src/domain/workflows/wait_scope.ts`). It is 1 to 256
characters (UTF-16 code units) with no control, invisible formatting or line
separator character and no unpaired surrogate. It is compared as that exact
string: nothing trims it, folds its case or normalises it, so one item cannot
have two scopes by accident of spelling on swamp's side, and a sender must send
the string the run was started with. A run whose input is missing, is not a
string, is out of form or holds a value the run knows to be a secret fails the
step with `wait_scope_invalid` and opens no wait: a scope is stored and shown in
plaintext. The log says which, and never the value. A wait that is open keeps
the scope it opened with.

A scoped record adds one segment to its path,
`wait-keys/<workflowId>/<key>/s-<hash>/<generation>` and
`wait-pending/<workflowId>/<key>/s-<hash>/<slot>/<number>`. The hash is the
first 32 hexadecimal digits of the SHA-256 of the scope's UTF-8 bytes, so any
scope is safe in a path on every platform. The record holds the scope itself,
and one whose scope does not hash to its path is unreadable. The extra segment
keeps the two kinds apart both ways: a build from before scopes does not read a
scoped record as one of its own, and the records of an unscoped key never
include a scoped one's. Every caller passes one address, `ScopedWaitKey`, whose
`scopeHash` is required and undefined for an unscoped key, so code cannot drop a
scope by leaving it out.

A sender chooses the scope, and no run has to exist for it, so early signals
are limited per key: once 1000 scopes that no wait has claimed hold a pending
record (`MAX_UNCLAIMED_PENDING_SCOPES`), a scoped signal that would be stored is
refused `too_many_pending`. The refusal is the same for a scope a run once
waited for, so it says nothing about runs. An open wait still takes its signal.
The count is made from two listings of names and is not exact: signals that
arrive together can pass it together. For the same reason the sweep removes the
lapse of a scope no wait ever claimed once it is a day old, by the number it
read. A signaller that read that lapse as the highest record stores above it,
so its signal is not the one removed. A second signaller that reads the empty
slot right after the removal, and stores before the first does, is also told its
signal is held, though only the first one's is taken: the price of not keeping a
record for every scope a sender makes up. It needs two signals for one scope
within moments of a removal that comes days after its last signal.

A key under `forEach` stays refused with a scope: the iterations of one run
share its inputs, and so would share the scope.

The S3 and GCS datastore extensions need no change: key records use `get`,
`putIfAbsent`, `list` and `delete`, as wait records do.
`integration/signal_wait_records_rules_test.ts` holds that only
`wait_key_claim.ts` names the family.

**Signalling.** `swamp workflow signal <waitId> --payload '<json>'`
(`src/libswamp/workflows/signal.ts`) reads the wait's registration, decides the
payload against it, and creates the outcome. It takes no run claim, asks nothing
of the run's owner and never writes a run record
(`integration/signal_wait_records_rules_test.ts` holds it to that). The wait ID
is the identity of a wait: step names are unique only within a job and
`forEach` expands one step into many, so a name does not identify a wait. The ID
must be a UUID before a key is built from it.

A signal names its wait in one of two ways: by the wait ID, or by a workflow
and a key, `swamp workflow signal --workflow <id_or_name> --key <key>`
(swamp-club#3210). Exactly one form is given. A key is resolved to the ID of the
wait that holds it before anything is decided, and from there the signal is the
one a wait ID gets: the same decision, the same write-once outcome, the same
refusals. The result names the wait ID that took the signal, and the key of any
wait that has one, whichever way it was addressed.

Where swamp prints how to signal an open wait whose step declares a key, it
prints the command by key beside the one by wait ID (`signalByKeyCommand` in
`src/domain/workflows/signal_wait.ts`, swamp-club#3214): `workflow run` and
`workflow resume` for the run's own wait, a nested run's wait and the local
`signal_wait_requested` line, and `workflow waits`. Each carries `--server`
when the run or listing was on a server. `--json` adds `key` to
`signalRequired`, `signalWaits[]` and `nestedSignalWaits[]`. A scoped wait adds
`--scope=<value>` to the command, as one word so a value that starts with a dash
is read as the value, and `scope` beside every `key`.

A signal by key for a scoped step names the scope too, with `--scope` or the
`scope` field of a request. A scope out of form is refused before anything is
looked up. Whether the signal fits the step is then decided from the
definition, before any record is read: a signal with no scope for a scoped key,
or with one for a key that has none, is refused `scope_mismatch` and nothing is
stored. No message repeats the scope. Telemetry removes typed text from a
message but leaves values of one or two characters, so the messages say "that
scope" and the error's details carry it.

Resolving reads and never writes. The workflow is looked up by name, then by
ID, and must have a `wait_for_signal` step that declares the key in its
definition as it is now (`declaredWaitKeyStep`); the holder is then read from
the key's records (`findKeyHolder` in
`src/domain/workflows/wait_key_claim.ts`, over the same `decideKeyHolder` a
claimant uses). It does not settle an overdue holder: that wait is still the
one the key names, and the acceptance settles it as timed out and answers
expired. A holder settled between resolving and delivering gets the refusal for
what is stored; the signal is never moved on to the wait that claimed the key
since. Whatever record places the holder (its registration, its outcome, or
the step of a run record) must name the same workflow, and the same key where
it names one, or the signal is refused as unreadable before anything stored
about that wait is said: key records are plaintext in a store other writers can
reach, and a claim altered to name another workflow's wait must neither carry a
signal there nor be answered with that wait's step, run or receipt. A claim whose wait has no registration and
no run record on this host is answered not found, as that wait ID would be.

By key no message names the wait ID. Telemetry removes from an error message
what was typed, and by key the ID was not typed, while it is all a signal
needs. The messages name the workflow and key. The ID is in the error's
details for a caller of the use case; the command prints the message alone, so
its user finds the ID with `workflow waits`, which lists it beside the key.

Because the key is checked against the current definition, a key removed from
the workflow while a wait is open under it is not found by key; the wait still
takes a signal by ID. A key that is renamed strands its open wait the same
way: the old key is not found, and the new key is answered no open wait with
no `lastWait`, since nothing has held it. A sender that knows only the key
cannot reach that wait, so let the wait settle before changing a key, or
signal it by the ID `workflow waits` lists. A wait opened unclaimed by a build from before
swamp-club#3209 (see "Mixing builds") is likewise answered no open wait by key
and takes a signal by ID.

Each refusal has its own message:

| Refusal           | When                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| not found         | No registration, outcome or run record holds a wait with that ID. By key: the workflow does not exist, or no step of it declares the key. |
| no open wait      | By key only: the workflow declares the key on a step without `acceptEarly` and no open wait holds it. Nothing is stored. With `acceptEarly` the signal is held instead (see "Early signals"). While the claim of the wait that last held the key is still the key's highest record, the error's details carry `lastWait` (the wait ID, how and when it was settled, the receipt of a signal that settled it, and the deadline of one that timed out) and the message says how and when (for a timed-out wait, its deadline), which is how a sender that retries after a lost reply tells its signal landed from being early for the next run (`findSettledKeyHolder`, swamp-club#3211). The command's `--json` error carries `refusal` and `lastWait`. A pending answer on a step with `acceptEarly` carries the same `lastWait`. |
| expired           | The deadline has passed. The wait is settled as `timed_out` on the spot; the message names the resume that fails the step. |
| payload refused   | The payload is not allowed. The validation errors are listed and the wait stays open.                                |
| already settled   | A signal already settled the wait. The stored receipt is shown.                                                      |
| already pending   | By key only: the key's step sets `acceptEarly`, no open wait holds the key, and an earlier signal is pending within its age limit. The stored receipt is in the error's details. Nothing is stored. |
| scope mismatch    | By key only: the step sets `scope` and the signal names none, or the signal names one and the step sets none. Nothing is stored. |
| too many pending  | By key and scope only: 1000 scopes of the key that no wait has claimed already hold a signal. Nothing is stored. |
| closed            | The run ended, or its step was reset, before a signal arrived.                                                       |
| cannot be read    | The outcome does not parse, the registration does not and no run record here can rebuild it, or the run record here shows the step holding an unreadable wait. |
| not supported     | The datastore cannot hold wait records.                                                                              |

A signal that loses the create to a timeout, a cancel or another signal gets
the refusal for what is stored. The result reports `awaitingResume`, read from
the run record as this host has it together with the outcomes of the run's other
waits and the records of the nested runs it waits on, as serve's continuation
reads them: a nested run that finished holds nothing back. On a host that has no
copy of the run it cannot be known: it is reported `false` with
`runRecordAvailable: false`, and the log output says so instead of claiming the
run still waits on something else. When nested runs are all that is left,
`nestedRuns` says how they stand: `finished` (and `awaitingResume` is true) or
`unread`, when this host has no readable record of one (and `awaitingResume`
is false). The log output words each by who answered: after a local signal a
parent past finished nested runs is resumed by hand, since serve moves a parent
past one only on a signal it took itself; serve's own reply says it resumes the
run by itself, and for `unread` that it fetches the record where it can.

**Through `swamp serve`.** A signal can also be delivered to a server, with
`swamp workflow signal --server`, the WebSocket request `workflow.signal`, or
`POST /api/v1/signal/<waitId>` (swamp-club#3094). Each also takes a workflow
and a key in place of the wait ID (swamp-club#3211; over HTTP,
`POST /api/v1/signal` with both in the body), which is how a credential that
may only signal, and so cannot list waits, answers one. It is the same use case behind
an authorization boundary: the caller needs the `signal` action on the wait's
workflow, an unknown wait and a wait the caller may not signal are answered
alike, and the workflow, run and step are named only to a caller who may also
read the workflow. The use case takes an `authorize` callback for this, asked
once the wait is placed and before anything is stored or said, and each refusal
carries a machine-readable kind so the server maps it without reading the
message. Serve turns off the run-record fallback described below
(`scanRunRecords: false`). The routes, the answers and their status codes are in
[serve](serve.md) under "Signal"; the action is in
[access-control](../enablers/access-control.md).

A signal does not change what the run record says. Until the run is resumed its
step still shows `waiting`, the record's derived `awaitingResume` is unset, and
`workflow run` keeps the run instead of superseding it. `workflow waits` and the
signal's own result are where a settled wait shows. Serve resumes the run
itself once its last wait is settled, when the workflow's auto-resume policy
allows (see "Continuation" under Manual Approval).

**Early signals.** A signaller that holds a key can send before the run
reaches its wait: the event it reports can come first, or the steps ahead of
the wait can be slow. A keyed step that sets `acceptEarly` lets such a signal
be held (swamp-club#3212). Without `acceptEarly` an early signal is refused
`no_open_wait` and nothing is stored, as before.

_Records._ A pending signal is a record of its own,
`wait-pending/<workflowId>/<key>/<slot>/<number>`
(`src/domain/workflows/pending_signal.ts`), created once with `putIfAbsent` and
read back, never trusted by the create's own answer. The slot is the
generation the next claim of the key will have: the generation of the key's
highest record plus one, read when the signal arrives. The number counts the
pending signals of one slot from 1. A record holds the payload, the receipt ID,
who sent it, when it was received and the `acceptEarly` the definition
declared then. A slot belongs to one claim, so a signal a wait took is never
taken by a later wait; and neither a slot nor a number comes back into use,
because key generations do not and the highest record of a slot is never
deleted to be replaced. A record is plaintext in the store, like an outcome,
and must not carry secrets. It is validated on every read: one that is too
large, does not parse, is stored under another address than it names, or whose
payload does not survive parsing unchanged is unreadable.

A claim that is the highest record of its key can be superseded by a release
when its run is deleted. A signal that read the claim's generation and one that
read the release's then name different slots for the same next claim. So the
slots of a key that are _live_ are the generations above its last claim: one,
or two when the highest record is a release. A signaller reads both before it
writes, and a claim created over a release reads both.

_Arrival._ A signal by key whose workflow declares the key on a step with
`acceptEarly`, and whose key no open wait holds:

1. The payload is checked against the schema in the workflow definition, and
   under the limits of any payload. A refused payload is answered
   `invalid_payload` and nothing is stored.
2. The highest record of each live slot is read. A pending signal there that
   is within its age limit (received no more than its `acceptEarly` seconds
   before now) refuses this one as `already_pending`, with the stored receipt
   in the error's details. A key holds one pending signal; the first is kept.
   The command's `--json` error carries `refusal` and `pending` (`heldUntil`,
   and the receipt for a caller who may be told it), so a sender knows when
   it can send again without reading the message.
3. Otherwise the signal is created at the next number of the slot. Two
   signals at the same moment create the same number and one create wins; the
   loser reads the winner back and is refused as in 2.
4. The key's holder is read again:
   - the key is free and its highest generation is below the slot: the answer
     is _pending_, with the receipt and the time until which the signal is
     held (received plus `acceptEarly`);
   - a claim holds the key and reads this slot: the pending signal is taken
     for that wait (below), and the answer is the one a delivered signal gets.
     If the wait is not registered yet its captured schema cannot be read, so
     nothing is taken: the step registers before it reads the slot, and so
     has not read it yet. The claim keeps the wait's `early` and deadline, so
     the signaller applies the part of the taking rule they decide
     (`isReceivedForWait`, which `pendingOutcome` calls too). A signal
     received inside that window is answered pending. One received before it
     is refused `no_open_wait` and told to send again once the wait is open:
     every reader of that wait refuses the stored record the same way, so
     nothing takes it afterwards, and the record stays in a slot no later
     claim reads (swamp-club#3307). The workflow name the run recorded and
     the schema it captured are not on the claim. A signal the wait will
     refuse for either one is still answered pending here, and the wait runs
     to its deadline unless it is signalled again;
   - a claim holds the key and reads another slot, which takes a claim made
     and settled some other way than by this signal, and a second claim
     made: the signal is delivered to that open wait as a signal by key is
     today. The record it created stays in a slot nothing reads and goes
     with that slot;
   - the key's highest generation has reached the slot, and a claim that
     reads the slot was settled by this very signal: a step took it on
     opening its wait and its run went on, or another reader gave it to a
     wait that was open already. This is looked for among every
     claim of the key and not only the highest (`findTakerOf`), because the
     key may have been claimed again since: a signal a wait took is never
     delivered to another wait or stored a second time. The key's holder is
     read before the taker is looked for. A key that reads as free, or as
     held by a later claim, has the outcome of every claim that reads the
     slot written already, so a step cannot take the signal between the two
     reads and be missed by both. The answer
     is the one a delivered signal gets, built from the claim, since the run
     may have ended and its registration with it. The result says `taken`.
     Its `awaitingResume` is read from the run as for any delivered signal:
     false for a step that took the signal and went on, true for a wait
     whose run is suspended still, and the command then prints the resume;
   - the key is free and its highest generation has reached the slot some
     other way: the arrival runs again from 2 at the new slot, with the same
     receipt ID and received time, at most eight times
     (`WAIT_KEY_CLAIM_ATTEMPTS`), then the signal is refused.

The arrival is `holdEarlySignal` in `src/domain/workflows/early_signal.ts`,
over two pure decisions: `liveSlotsOf` and `decideEarlySignal`. The use case
(`arriveEarly` in `src/libswamp/workflows/signal.ts`) checks the payload,
calls it, and answers. A wait it finds is signalled through the same
`deliver` as any wait, so the caller is authorized against that wait and the
records that place it must name the addressed workflow and key.

A holder past its deadline with no outcome still holds its key to a reader
that writes nothing. A signal that finds one settles it as timed out, as every
reader of a wait does, and then arrives as above: it is early for the next
run, not late for that one. The same holds for a holder closed between the
resolve and the delivery. Without `acceptEarly` both are answered expired or
closed, as before.

_Opening._ A step with `acceptEarly` claims its key, registers its wait, and
only then reads the highest record of its claim's slot, and of the slot below
when its claim was created over a release. The wait keeps what a later reader
needs to do the same, in an `early` field on the wait in the run record, on
the registration and on the claim: the claim's generation, whether it was
created over a release, and the earliest time a signal may have been
received. A claim whose `early` names another generation than its own is
unreadable. A wait without `acceptEarly` keeps none of it and costs no read.

_Taking._ Whether a pending signal applies to a wait is decided from stored
facts alone (`pendingOutcome`, a pure function): it was received no earlier
than the claim's `recordedAt` minus `acceptEarly`, no later than the wait's
deadline, and the schema the wait captured allows the payload. No reader's
clock enters the decision, so every reader reaches the same one whenever it
looks. Taking creates the wait's `accepted` outcome through the same
write-once `settle` as any outcome, with the pending signal's receipt ID,
sender and received time and the wait's ID, and `heldAsPending: true` on the
receipt; whoever takes it creates the same outcome. A receipt from a signal by
wait ID never has the marker, and an older build that wins the same take
writes none, so the marker is then missing. It is shown only in the run view
(see "Showing a signal before the resume"): it is removed from the step's
outputs and from every reply to a sender (`receiptForCaller`), whose shapes
stay as documented. A pending record is taken only when it names the workflow
and key of the record that places the wait, in a slot that wait's own claim
generation allows. A claim, a registration or a pending record altered to
point elsewhere is unreadable and nothing is taken, by the rule that keeps a
signal by key from being carried to another workflow's wait. A pending signal
that does not apply is ignored and the wait opens as usual.

A step that took a signal on opening succeeds at once with the payload and the
receipt, in the outputs of any signalled step, and the steps after it in the
same run read them as after a resume. It emits `step_completed` and no
`signal_wait_requested`. The run does not suspend on it. If the slot cannot be
read when the step opens its wait, the step waits and logs a warning: the wait
is open and registered, and its next reader takes the signal.
Its registration stays until the run ends, so a retry of the signal by wait
ID is answered already settled. A retry by key is not: the key is free once
its wait is settled, so the retry is a second signal and is held for the
next run, unless it carries the first one's idempotency key (see
"Idempotency keys" below). Its pending answer carries `lastWait`, as a
`no_open_wait` refusal does, which is how a sender with no key tells that the
first one landed (see "Limits").

_Every reader finishes the job._ Whoever settles a wait takes an applicable
pending signal first, whether the deadline has passed or not: `outcomeAt`,
which `workflow signal`, `workflow waits` and `workflow resume` use; a claimant
judging a holder (`outcomeOfClaim`, which reads the wait's registration for
the captured schema and takes nothing without one); and serve's sweep, which
gives the open waits of a run held back only by its waits their pending
signals (`takePendingSignalsOfRun`) before it times any out
(`settleExpiredWaits`), and so continues a run whose signaller stopped between
its create and its second read. The sweep takes the signal and then asks
`decideContinuation` again; `decideContinuation` itself reads outcomes only,
so it stays a pure reading of what is stored. Under serve each take is
audited as `workflow.signal.taken` (see the Signal paragraphs of
[serve](serve.md)): `takePendingSignal` tells the `pendingTaken` listener of
the store it took through, with identifiers and never the payload.

Two readers recognise an applicable pending signal without taking it
(`applicablePendingOutcome`, which only reads): the check `workflow resume`
runs before it resumes, and the description of what a nested child still waits
on (`findUnsettledWait`). Neither holds the run's claim, and the resume they
lead to takes the signal under it, so a wait with its signal is never reported
as still waiting for one.

_The interleavings._ `S` is the signaller, `P` the step, `g` the highest
generation of the key before either starts, so the slot is `g+1`.

1. A signal and a wait at the same moment. `S` creates its record and then
   reads the holder; `P` creates its claim and registration and then reads the
   slot. Each writes before it reads, so at least one read comes after the
   other's write.
   - `S` creates, `P` claims, `P` registers, `P` reads the slot and takes;
     `S` reads the holder, finds the outcome carrying its receipt, and answers
     delivered.
   - `P` claims, `P` registers, `P` reads the slot (empty) and suspends; `S`
     creates, `S` reads the holder, finds the claim, and takes. The run is
     continued as after any signal.
   - `P` claims, `S` creates, `S` reads the holder, finds the claim with no
     registration yet and answers pending; `P` registers, reads the slot and
     takes. `P` registers before it reads, so a step that missed the record
     had registered before the record existed, and `S` then finds the
     registration.
   - As the second, but `S` stops after its create. The wait is open with an
     applicable pending signal. The next reader takes it: a signal, a
     listing, a resume or serve's sweep. It is not lost, and the wait cannot
     time out over it (2).
2. A pending signal against a timeout. The wait is at its deadline, with a
   pending signal received before it and not yet taken (the last case of 1).
   Any reader takes the pending signal before it would settle the wait as
   timed out, so the outcome is `accepted`. A reader on a build from before
   pending signals settles `timed_out` instead; see "Mixing builds".
3. Two early signals at once. Both read the slot empty and both create number
   1. One create wins. The loser reads the winner back, finds it is not its
   own, and is refused `already_pending` with the winner's receipt. Exactly
   one is stored.
4. Two steps opening at once with one pending signal. Both create the claim
   of generation `g+1` and one wins. The winner reads slot `g+1` and takes.
   The loser holds no claim, reads no slot and fails with `wait_key_held`.
   Once the winner's wait is settled, a later claim has generation `g+2` and
   reads slot `g+2`, never `g+1`.

_Removal._ Pending records are removed with the run that took them: when a
claim is removed (`releaseKeyClaims`), after it has been superseded, the
records of the slots it read go with it. Deleting a workflow removes every
record under its `wait-pending/<workflowId>/` prefix. The wait-record sweep
(`sweepPendingSignals`) removes the rest:

- A pending signal no wait took is _lapsed_ once its received time plus its
  `acceptEarly` plus 24 hours has passed: the sweep creates a lapse, a record
  with no payload, at the next number of the slot, and then deletes the
  numbers below it. That is how a claim is superseded by a release, and for
  the same reason: a number deleted to be replaced would let a signaller that
  read the old highest and one that read after the delete both store a
  signal. One lapse is left per slot until the slot is claimed.
- In a live slot the numbers below the highest are removed: each was past its
  age limit when the next was stored over it. The signaller that stores over
  a signal removes that one itself (`removeSupersededPendingSignal`), so a slot holds one
  record however many signals age out in it; the sweep removes what a
  signaller that stopped in between left.
- A slot the key has passed, with no claim left that reads it, is removed
  whole. A build from before pending signals leaves such slots when it
  collects a run. A slot whose claim still exists is left for that claim's
  removal. The claims that read a slot are two records of its own key at most
  (`claimsReadingSlot`): the claim of the slot's generation, with or without
  `acceptEarly`, and the claim one generation up when it was created over a
  release. Generations only grow and a claim reads no further than one below
  its own, so a claim made after the key's highest record was read cannot
  read a slot the key had passed by then. A slot is left as it is when either
  record cannot be read: a damaged claim keeps its slot's pending records
  until the workflow is deleted.

_What a sweep reads._ One listing of `wait-pending/`, then for each slot that
holds a record: the highest record of the slot's key, and either the slot's
highest pending record (a live slot) or the one or two key records that could
read it (a slot the key has passed). It never lists the key records of other
workflows (swamp-club#3308), so its cost follows the number of slots holding a
pending record, not the number of keyed workflows. A lapse stays until its
slot is claimed, so a key that lapsed once and is not waited on again is read
on every sweep from then on.

This part of the sweep reads key records and never a run record, so unlike
the rest it runs on every datastore. `swamp serve` runs it from the
continuation sweep (`heldSignalSweeper`), since a signal by key is held through
serve and nothing else there sweeps wait records: with the boot pass, and then
with the first pass after ten minutes have gone by since it last ran
(`HELD_SIGNAL_SWEEP_INTERVAL_MS`), not with every pass. Nothing waits on it
being prompt: a signal lapses a day after its age limit, and a signaller
removes the signal it stores over. The time of the last sweep is kept in the
process, so each instance keeps its own. Where the continuation sweep does not
start, it is left to `workflow waits` and the run garbage collection.
Nothing is audited: it reports a count (`WaitRecordSweep.pendingSignals`).

_Idempotency keys._ A sender may name a signal with an idempotency key
(`--idempotency-key`, the `Idempotency-Key` header over HTTP,
`idempotencyKey` over the WebSocket): 1 to 128 letters, digits, dots, colons,
hyphens and underscores (`isIdempotencyKey`). The key is kept on the pending
record and on the receipt, so it lives exactly as long as they do and needs no
record of its own. A signal whose key matches one already received is
answered with that signal's receipt, marked `duplicate`, and is neither
delivered nor held. A key names a signal of its sender only (the receipt's
`submittedBy`): another sender's signal under the same key is not a match, so
nobody is shown a receipt that is not theirs, and nobody's signal is dropped
for a key someone else used. It is looked for:

- By key, before the key's holder is asked (`findSignalByIdempotencyKey`): the
  pending signal of each live slot, while it is within its age limit, and the
  outcomes of the claims among the key's two highest records. A caller that
  cannot read a pending answer is not given one for a duplicate either. The second covers a retry that
  arrives once the next run has opened its wait, which would otherwise be
  delivered to that wait.
- At the wait (`deliver`): a wait whose accepted outcome carries the key
  answers a retry as delivered, by ID or by key, which also decides two
  copies sent at the same moment. A wait settled by ID whose registration is
  gone still answers already settled, with the receipt in the details.
- Two copies that both arrive early: one is stored, and the other is answered
  with it instead of `already_pending`.
- A copy that arrives early while another is delivered to the wait that
  opens: the early one finds its slot claimed and settled by a receipt that
  is not its own, under its key and sender (`findTakerOf`), and is answered
  with that one instead of arriving again for the next claim.
- A copy that reads the key as free because another copy just settled the
  open wait: it looked the key up before that outcome existed. A key that
  reads as free has the outcome of its last claim written already, so
  `holdEarlySignal` looks again once it reads the key as free and before it
  stores anything (`settledUnderKey`), and is answered with the other copy.

The answer is the first signal's: `pending` with its `heldUntil` while it is
held, or the wait and run that took it. A key is remembered until the run that
took the signal is removed, the key has been claimed twice since, or the held
signal passed its age limit untaken; after that the same key names a new
signal. A sender that sends no key gets what it got before.

**A wait with no usable registration.** When the registration is missing or
cannot be read, `workflow signal` falls back to scanning run records and
rebuilds it from the step that holds the wait (`ensureRegistered`);
`workflow waits` does the same for every such wait it meets. The run record
holds the whole wait, so a damaged registration file does not leave a wait
nothing can signal. This is also how a run suspended by swamp-club#3068, which
never registered its waits, takes a signal. A resume needs no registration: it
reads the outcome by the ID on the step.

**A step that registered a wait and never saved it.** A process killed between
registering a wait and saving the run leaves a registration the run record does
not know. `workflow waits` lists it and a signal for it is accepted. When the
step runs again, after `workflow recover` or a resume, it takes that wait over
instead of opening another (`adoptableWait` in
`src/domain/workflows/execution_service.ts`; only a run taken up again looks,
since the search reads every registration), so the accepted signal is applied
by the next resume. A wait that passed its deadline unsignalled is closed
instead and the step opens a new one, as a retry does.

**Mixing builds.** A binary from swamp-club#3068 cannot parse a run that holds
a `waiting_signal` step. While one such run exists in a repository or on a
shared datastore, that binary fails with a schema error, not a message naming
the cause, on:

- every command for that run and its workflow (`history`, `resume`, `cancel`,
  and `run` unless `--no-supersede` is given);
- the commands that read every run: `workflow approvals`,
  `workflow cancel --all`, `workflow waits` and `workflow signal`, for every
  workflow, also through an older `swamp serve`.

Its commands for other workflows by name, and its serve, keep working, and it
changes nothing in the run. This reaches people who do not use waits when they
share a repository with someone who does, so every host must be upgraded before
the first workflow with a wait is run. It was chosen over keeping the `waiting`
status, with which the older binary would read these runs and silently discard
accepted signals.

A binary from before swamp-club#3108 resumes a run without creating its
continuation claim. On a synced datastore, a serve instance on a newer build
whose cached copy of that run still says `suspended` then finds no claim and
resumes it again. Upgrade every host that resumes runs on a shared synced
datastore, serve instances and local commands alike, before relying on the
continuation sweep there, or keep it off with `--continuation-sweep-interval 0`
until they are.

A binary from before swamp-club#3209 does not know `key`. The task schema
drops a field it does not know, so that binary runs the workflow and opens the
wait with no claim: a second wait can then be open under a key another wait
holds, and a later build's claim does not see it. Its run garbage collection
and its workflow deletion also leave key records behind (see the limits
below). Upgrade every host that runs
a workflow before giving one of its waits a key.

A binary from before swamp-club#3212 does not know `acceptEarly`. It opens the
wait without reading the key's pending signal, and it settles a wait at its
deadline as timed out over one. A signal a newer host answered as pending is
then never taken, and the step times out. That binary's `workflow signal`
still refuses an early signal `no_open_wait`. Sent to a newer server, it
would read `data` of a reply that has only `pending`, so the server holds a
signal over the WebSocket only for a request that sets `acceptsPending`, which
`workflow signal` does from this build on: any other is refused
`no_open_wait` as before, with nothing stored. The HTTP route always holds;
202 is a status its callers read, not a shape. When it saves a run it drops the
slots a newer build recorded on a wait, which turns that wait into a plain
one. There is no guard: upgrade every host that runs, resumes, lists or sweeps
a workflow, serve instances included, before giving one of its waits
`acceptEarly`.

A binary from before scopes drops `scope` from the step and from a signal, with
no error. Running the workflow, it opens the wait under the key alone, so a
second run of it fails with `wait_key_held` and no scoped signal finds the wait.
Given a signal with a scope, it delivers it to whichever run holds the key
unscoped, or holds it for the next one: another item's run. `workflow signal
--server` guards against this: it asks for the leader's `signal-scope`
capability first, and sends nothing to a server without it. Two senders have no
such check: a plain HTTP caller to an older serve, and a newer follower that
forwards to an older leader. So upgrade every host and serve instance before a
workflow sets `scope`, and every sender that names one.

The `signal` access action (swamp-club#3094) has a mixed-build hazard of its
own: a build from before it drops any stored grant that names `signal`,
including a deny. See "Actions" in
[access-control](../enablers/access-control.md).

A run suspended by that build itself still has the status `waiting`, and that
binary still acts on it by writing the run record: its `workflow resume` does
not see a signal accepted as an outcome and past the deadline fails the step
with `wait_timeout`, and its `workflow signal` and `workflow cancel` settle the
step and leave the registration open. A later signal from this build finds the
step already past its wait in the run record on this host and is answered from
that record ("already settled" with its receipt, or "closed") instead of being
accepted.

Every refusal names the wait ID exactly as it was typed, and none names the
person who sent an earlier signal. Telemetry records the first line of an error
with the typed arguments removed, so the ID never reaches it; the receipt of an
already settled wait is in the error's details, not its message.

**The payload is untrusted.** It comes from outside the process, is stored in
plaintext in the outcome record and then the run record, and is later read by
guards. Before anything is stored
`SignalWait.validatePayload` requires, whatever the schema allows:

- a JSON object, no larger than 16 KiB serialised;
- no key named `__proto__`, `constructor` or `prototype` at any depth (the
  reserved keys), with the refusal naming the key;
- nesting no deeper than 16 levels;
- validity under the captured schema.

The stored payload is exactly what was sent. Schema defaults are never applied
to it, nothing is coerced, and no key is added or dropped: a payload is stored
unchanged or refused. A `null` value is refused for every property the schema
declares, and for an array item whose `items` schema is declared: only a
property with a default accepts one, and a wait schema may not declare a
default. A key the schema does not declare but allows, such as any key under
a bare `type: object`, is not checked and may hold `null`, as it may hold
anything else. The payload must not carry secrets.

**Output.** The step's outputs are:

```text
steps.review.outputs = {
  payload: { verdict: "ship" },
  signal: { id, waitId, receivedAt, submittedBy }
}
```

`signal` is written by swamp, never by the sender. `submittedBy` is the OS user,
as `decidedBy` is for a local approve. The step's stored `output` carries
`type: wait_for_signal` beside them, and `StepOutputResolver`
(`src/domain/workflows/step_output_resolver.ts`) restores the outputs on resume
without reading the datastore.

**Resuming.** `workflow resume` is the one writer of a suspended run. Under the
run's claim, `takeOverRun` reads the outcome of every waiting step
(`applyAcceptedSignals` in `src/domain/workflows/signal_wait_cleanup.ts`),
succeeds each step whose signal was accepted, and refuses while any wait has no
outcome, as it does for an undecided gate, naming the signal command. Otherwise
it continues, with the payload restored into `steps.<name>.outputs`. If the
resume fails before execution starts the run is restored as it was; the outcome
is still stored, so the next resume applies it again.

A resume is refused while the process that suspended the run is still running
the level it suspended in (`suspendedRunOwnerStillRuns` in
`src/domain/workflows/orphaned_run_reaper.ts`). That owner saves the record as
`suspended` before the level drains and keeps saving it from memory, without
the claim, until its last step finishes; a resume that took the run over then
would be saved over, and two processes would drive one run. The run tracker
shows it: the owner marks its row `suspended` only after its last save. The
refusal applies to every suspended run, one suspended on an approval gate
included. It is made only for a tracker row owned on this host with a live pid.
An owner killed mid-level does not refuse; the resume runs its abandoned step
again. An owner on another host cannot be checked and is not refused, which
leaves that case open. `swamp serve` does not make this check: a run it is
still executing is reserved in its active-run registry.

The owner's saves also overwrite an approval or rejection made in that window,
which was true before this check existed. So the refusal tells the user to
check the run once the owner has finished and give the decision again if it was
not kept; resuming straight after the owner exits can otherwise answer "still
awaiting approval".

**Timing out.** A deadline is enforced lazily, by whoever looks: `workflow
signal`, `workflow waits` and `workflow resume` each settle a wait as
`timed_out` when it has no outcome and its deadline has passed (`outcomeAt`).
The create decides between that and a signal arriving at the same moment, so
every reader agrees whatever its clock says, and a signal accepted before the
deadline still holds after it. A wait whose step set `acceptEarly` is first
given a pending signal that applies to it, so one received before the deadline
succeeds the step instead (see "Early signals"). The next resume fails the
step with error `wait_timeout`, so `failed` handlers run. `allowFailure`
decides whether that fails the job and the run.

Under `swamp serve` the continuation sweep is one more reader that looks
(swamp-club#3109). When `continueSettledRun` finds a run held back only by
its waits or its nested runs (`wait_unsettled` or `nested_run`: no step
running, no gate undecided), `settleExpiredWaits` (`src/domain/workflows/signal_wait_cleanup.ts`)
settles each wait that is past its deadline, has no outcome and is still
registered, and a run held back by nothing else then continues as a
signalled one does: same
auto-resume policy, claim, record comparison and backoff. The resume fails
the step. The deadline is absolute; how soon after it the handlers run
depends on serve being up and on the sweep interval, and a wait that expired
while no instance ran is settled by the first pass after boot. The
`workflow.auto_resume` audit event carries `waitsTimedOut=<n>` when the pass
that launched the resume settled waits. What the sweep does not do:

- It follows the auto-resume policy. A workflow serve may not resume keeps
  its expired wait unsettled and its run suspended, as it keeps a signalled
  run suspended.
- It settles only a wait whose registration can be read. A registration is
  removed when its run ends or is deleted, so a suspended copy of such a run
  is behind, and an outcome created for it would outlive the run. A wait
  with no registration (see the limits below) is still settled by a resume.
- Where the sweep does not start, or runs only its boot pass (see
  "Continuation claims"), a deadline that passes after boot is noticed as
  before: by the next signal, listing or resume.
- A nested run whose wait timed out fails, and its parent stays suspended
  until a manual resume, as after any child the sweep continued. A parent
  whose own wait timed out is not continued past its nested runs either; it
  is named for a manual resume (see "Gates inside a nested workflow").
- An approval gate past its timeout is not failed by the sweep. It stays
  suspended until an approve, a reject or a listing looks.
- Every instance reads the deadline against its own clock and the first
  create wins. An instance whose clock runs ahead closes a wait early for
  every reader, so serve hosts need synchronised clocks. There is no
  allowance for skew.

**Maximum timeout.** The task schema allows a `timeout` of up to one year.
`swamp serve --max-signal-wait-timeout <duration>` (env
`SWAMP_MAX_SIGNAL_WAIT_TIMEOUT`, at most one year) lowers that for the waits
this server opens. It is carried on the wait support serve gives its
executors (`SignalWaitSupport.maxTimeoutSeconds`) and enforced when a step
would open its wait, not when the workflow is validated: validation runs in
the local command, which has no server configuration. A step that asks for
more fails with a message naming both values, so `allowFailure` and `failed`
handlers apply. A wait already open, or taken over from an earlier
registration, keeps its deadline whatever the maximum is now.

A step that holds a wait re-enters the walk as a
nested wait does: its `dependsOn`, its `guard` and its start are not evaluated
again, because a guard that reads resume-time inputs could otherwise turn the
timeout into a skip, and starting the step again would open a second wait. A
waiting `forEach` iteration that the resume's collection no longer produces is
not walked, so it is settled when its job ends: it fails with `wait_timeout`
(or `wait_unreadable`) under the same `allowFailure` rule.

**Listing.** `swamp workflow waits` (`src/libswamp/workflows/waits.ts`) lists
the registered waits nothing has answered, soonest deadline first, with the wait
ID, workflow, run, job, step, deadline and schema, and the wait's key when its
step declared one, in log and JSON output. An open wait with a key also carries
`signalByKeyCommand`, the command that signals it by workflow and key, printed
under the wait beside `nextCommand`, which still names the wait ID
(swamp-club#3214). A registration is enough: a
wait is listed even when its run record has not reached this host. A wait past
its deadline is settled as timed out and listed with `expired: true` and the
resume command, so the run that needs a resume can be found. A wait a signal
settled is not listed. A waiting step whose stored wait cannot be read, or
whose outcome cannot, is listed apart, in `unreadableWaits`, with the resume
that fails it. The printed commands carry `--repo-dir` when the command was
given one. The command also registers waits of runs suspended before waits were
registered, and sweeps (see below), so it is not read-only.

Asked with `includeSignalled` (an option of the `workflowWaits` use case and of
serve's `workflow.waits` request; the CLI does not pass it), the listing also
returns `signalled`: each wait a signal has settled whose step still waits for
the resume that applies it, with the receipt, the resume command and
`awaitingResume`, which is true when nothing else holds the run back. A wait a
resume has applied is not listed, though its registration stays until the run
ends. A run or sibling wait that cannot be read lists the wait as not ready to
resume. The dashboard asks for it.

Asked with `--pending` (`includePending`, an option of the use case and of
serve's `workflow.waits`), the listing also returns `pending`: each signal held
for a key that no wait has taken yet, soonest `heldUntil` first, with the
workflow, key, receipt ID, received time, `heldUntil` and sender, never the
payload (`listHeldPendingSignals` in `src/domain/workflows/early_signal.ts`,
swamp-club#3214). The log output prints them in a section of their own. A
signal is listed while it is the head of a live slot and within its age limit,
the same test that refuses a second signal `already_pending`, and none is one
the sweep would remove or lapse at the same moment. It is held for the next
wait only while that step still sets `acceptEarly` and declares the key: a
signal whose step has since dropped either stays listed until `heldUntil`,
though no wait will take it. The workflow named is the one the sender was
authorized under (`authorizedFor`). A signal sent through the local command
records none and is listed only when exactly one workflow declares its id, so
a workflow id two definitions share never has it named after the wrong one. A
key or slot that cannot be read is left out, and a failure listing pending
signals is logged as a warning and returns none, so the waits are still
listed. Without `--pending` the output is as before.

Through serve, `workflow.waits` and `swamp workflow waits --server` run the same
listing for a caller with `read` and show the waits and pending signals of the
workflows that caller may read. The commands printed with `--server` carry it,
the by-key one included. A server that predates `includePending` replies
without `pending`: the log output warns that the server needs an upgrade, and
`--json` leaves the field out. It writes as the local listing does, for every
workflow and not only those shown: it registers unregistered waits, settles
overdue ones as timed out and sweeps. That is a write behind a read grant,
accepted because each write depends only on stored state, never on the
request, and because the listing is what makes a wait of an older run
reachable by a signal through serve, which does not scan run records.

**Cancel and reject** settle a waiting step as they settle a waiting gate: it
fails with error `cancelled`. See "Settling a cancelled run" below.

**When a run ends.** A run saved as `succeeded`, `failed` or `cancelled` first
closes its waits (`closeRunWaits`): a wait nothing settled gets a `cancelled`
outcome, so a later signal is answered closed, and every registration of the run
is removed. A wait with no registration is skipped, so later saves of an ended
run cost one read per wait. This runs from the run repository's `beforeSave` hook
(`YamlWorkflowRunRepository`, set by `attachSignalWaits` in
`src/cli/repo_context.ts`), so cancel, reject, supersede, an abort and the
executor all do it without each having to. A store that cannot be reached does
not stop the save: the run's outcome comes first, and the sweep closes its waits
later. A signal that reached the wait before
the cancel stays its outcome; the run is cancelled all the same and the receipt
remains readable.

**How long the records live.** A registration lives until its run ends. An
outcome lives as long as its run record, so a late retry of a signal is answered
with the stored receipt from any host, and it is removed with the run: the
workflow run garbage collection removes the wait records of the runs it deletes
(`src/libswamp/data/run_gc.ts`), and deleting a workflow removes those of its
runs (`src/libswamp/workflows/delete.ts`). `sweepWaitRecords` is the safety net
for a record nothing else removed. It acts only where the run records this host
reads are the datastore's own: a filesystem datastore that stores
`workflow-runs` itself (`runsLiveInDatastore` in `src/cli/repo_context.ts`).
There it closes the registration of a run that ended after the wait was
registered, and removes a registration or outcome whose run is gone once the
wait's deadline plus 24 hours has passed.

Everywhere else it does nothing, because a run record there is not evidence
about the wait:

- On a custom datastore a run record reaches this host later than the wait's
  records. A stale `failed` copy hides a retry, which reuses the run ID and
  whose new wait is already registered; closing it would cancel a live wait.
  Comparing when the wait was registered with when the run ended narrows this
  but depends on two hosts' clocks, so it is not relied on alone.
- On a filesystem datastore whose `directories` or `exclude` settings keep
  runs in each repository, another repository's run looks deleted; removing its
  records would delete an accepted signal.

There, waits are closed by the host that ends the run, and records are removed
with the run by its garbage collection or its workflow's deletion. A registration
left by a close that failed stays until then; a signal for it sent from a host
that has the run record is still answered from that record. A run file that
cannot be read is skipped, so one damaged run does not stop the sweep, and a
sweep that fails does not fail `workflow waits`.
The sweep runs from `workflow waits` and from the run garbage collection.
A pending signal lives as long as the claim that took it and is removed with
it; one no wait took is lapsed by the sweep, on any datastore (see "Early
signals").

**Supersede.** `workflow run` cancels suspended runs of the same workflow with
matching inputs. It leaves alone a run that has a step waiting for a signal, or
that waits on a nested run holding one at any depth, and
reports it as kept, with its wait IDs (`skippedRuns` on the `superseded_runs`
event). Otherwise a workflow with no inputs would cancel its own waiting run
each time it is started. A run whose wait is past its deadline is left alone
too: cancelling it would discard the `failed` handler that a resume runs. So is
a run whose wait a signal has settled: its step waits in the record until a
resume applies the signal, and cancelling it would discard one. Such a run stays
suspended until someone resumes it, so a workflow started repeatedly and never
resumed accumulates suspended runs.

A run started through serve is serve-owned (it records the instance's id), and
supersede leaves serve-owned runs alone (`isSuperseded`,
`src/libswamp/workflows/supersede.ts`). So runs started with
`swamp workflow run --server`, detached (`--detach`) or not, never supersede
one another: each one that reaches a gate stays suspended until it is approved,
rejected or cancelled, and a caller that starts many accumulates them. A run
started through serve still supersedes matching suspended runs that a local
`swamp workflow run` left, unless `--no-supersede` is given.

**Nested workflows.** A parent waiting on a child that waits for a signal is
told to signal the child's wait, then resume the child, then resume the parent.
Through serve with auto-resume on, the signal continues the child, and the
parent after it when the signaller may also signal the parent (see "Gates
inside a nested workflow").
The parent's `suspended` event names the wait in `nestedSignalWaits`
(swamp-club#3110): for each nested run still waited on, the open wait at the
innermost run that has to act, with its workflow, run, job, step, wait ID and
deadline, and the wait's key when its step declares one (swamp-club#3214).
The execution service reads it at suspension through
`NestedRunLink.pendingWaits`, the walk a refused resume uses, whichever step the
event itself names, so a parent suspended on its own gate names a nested wait
too. One action is named per nested run, a gate before a wait, so a nested run
with a gate to decide lists no wait, and one with two open waits lists the
first. A read that fails is logged and leaves the field off. `workflow run`
prints each named wait with its signal command, and for a keyed wait the
command that signals it by key beside it, and, with `--json`, reports it as
`signalRequired` and lists all of them under `nestedSignalWaits`, with `key`.
The resume refusal still names the wait ID, since it addresses the exact wait
it refuses.

A wait held further down than the nested run the step waits on is printed with
the resume of the run that holds it, which has to come first; the closing hint
then says to resume the direct nested run once the run it waits on finishes.
The client knows only those two runs, so with more levels the runs between them
are covered by that sentence and not named. When the direct nested run is not
shown to the caller (serve removed `nested`, see
[serve](serve.md)), the output says the step waits on a nested run, offers no
approve command, and still names a wait the caller may read; `--json` reports
it as `signalRequired`. A suspension is taken for one on a nested run when it
has no `nested`, no `wait` and an empty prompt, and its step does not show as
`waiting`: a gate's prompt is never empty.

The refusal to resume a parent whose nested run has not finished asks the wait
store whether the nested run's wait is still open (`resolveResumableRun` passes
it to `assertNestedWaitsSettled`), so after a signal it says to resume the
nested run, and with several waits it names the first still open.

**Showing a signal before the resume.** A signal never writes the run, so the
run record shows the step waiting until a resume applies it. `workflow history
get` reads the wait's outcome when it builds the run view and sets
`wait.receipt` on a step that still waits (`showAcceptedSignals`,
`src/libswamp/workflows/history_get.ts`); the log output says a resume applies
it. The record is not written. A team member's checkout cannot read serve's
wait outcomes, so it takes the receipt from serve's view of the run
(`acceptedReceipts`, one `workflow.history.get` request) and only onto a step
waiting on the same wait in its own copy; serve unreachable or refusing leaves
the step as its copy has it. The run view also carries the wait's `key`,
which the log output shows as `(key <key>)` on a waiting step, and keeps
`heldAsPending` on a receipt a pending signal answered, which the log output
shows as "held as a pending signal until the wait took it"
(swamp-club#3214). The run view is the one place the marker is shown:
`workflow history get`, the dashboard's run detail, the run in the `--json`
output of `workflow run` and `workflow resume`, and the run serve streams.
`steps.<name>.outputs.signal` stays `id`, `waitId`, `receivedAt` and
`submittedBy`, and no reply to a sender carries it. The local
command reads the store from its
read-only repository context, which carries it for a filesystem datastore only
(`requireInitializedRepoReadOnly`). A custom datastore's store pulls its
namespace when it opens, and that context neither syncs nor holds the lock, so
there the local command shows the step as the record has it; `workflow history
get --server` and the dashboard show the receipt. A wait that timed out, or whose outcome cannot
be read, is shown as the record has it. `awaitingResume` in `workflow history
get` and in run search is still false for such a run: only the waits listing
with `includeSignalled` reports that it can resume.
A parent's `steps.<nested>.outputs` holds the child's `model_method` step
outputs only, so a parent cannot read a child's signal payload.

**forEach compatibility:** A `forEach` expansion of a `wait_for_signal` step
creates one wait per iteration, each with its own wait ID. `resume()` refuses
to start while any of them is still open. Such a step cannot declare a `key`:
every iteration would claim it.

**Limits of this version:**

- Adding `scope` to a step, or removing it, while its wait is open strands that
  wait for senders that name a key, as changing its `key` does: what the
  definition now asks of a signal no longer names the wait. Signal it by wait
  ID. Naming another input does not: a wait is found by its value alone.
- Each scope a wait was opened for leaves one release record after its run is
  removed, until the workflow is deleted, as each key does.
- A resume that changes the scope's input before the step opened its wait
  changes the scope it waits for. Once the wait is open it does not.
- A sender that may signal a workflow can fill the limit on early signals of a
  scoped key, which then refuses new ones until those lapse and are swept, about
  two days. Runs that are waiting still take their signals. While the limit is
  reached, the refusal also tells a sender that may not read the workflow that
  no run is waiting for the scope it named; below it, such a sender is answered
  alike either way.
- `swamp serve` continues a signalled run by its own `auto-resume` setting only
  for a workflow that declares no inputs. A scoped workflow always declares one,
  so it sets `autoResume: true` itself, or is resumed by hand.
- Without `swamp serve`, or with the workflow's auto-resume policy off, resume
  is manual. Serve continues a run only once every wait on it has an outcome;
  it does not settle a wait that is past its deadline (swamp-club#3109), and
  it never continues one branch while another still waits. The local command
  does no authorization, as local `approve` does none.
- A retried signal with no idempotency key is answered "already settled".
  Through serve, the earlier receipt is shown only to a caller who may read
  the workflow, so a caller with `signal` alone cannot tell its own delivery
  from another's. A sender that needs to tell sends an idempotency key (see
  "Idempotency keys").
- Through serve, a wait with no readable registration (a run suspended by the
  swamp-club#3068 build, or a damaged registration file) is answered as unknown
  until a waits listing registers it.
- Without `swamp serve`, deadlines are noticed only when something looks,
  and an expired wait stays suspended until the next resume. Under serve the
  continuation sweep looks, within the limits listed under "Timing out".
- A signal does not show in the run record until the run is resumed. `workflow
  history get` and the dashboard read the wait's outcome to show it; `workflow
  history search` and run search do not, and report such a run as not awaiting
  resume. The local `workflow history get` on a custom datastore does not
  either.
- With two nested workflow steps, the log output cannot tell a sibling nested
  run's wait from one further down, and words the closing hint as for the
  latter. The commands it prints are all needed.
- A binary from swamp-club#3068 cannot read a run that waits for a signal, and
  its repo-wide commands fail while one exists (see "Mixing builds"). Older
  binaries treat a workflow file containing the task as broken.
- A resume from another host while the run's owner still runs the level it
  suspended in is not refused: the run tracker is local to a host.
- A run tracker row whose pid was reused by another live process keeps the
  resume refused until the run is cancelled.
- A workflow started again while its keyed wait is open fails at that step
  with `wait_key_held` until the holder is signalled, times out or is
  cancelled, so the `timeout` of a keyed wait bounds how long a forgotten run
  blocks the next one.
- A claim left with no registered wait (a process killed between claiming and
  registering, or a run collected by a build from before key claims) holds
  its key for five minutes after the claim was made, then the next claimant
  closes it. The five minutes are read against the claimant's clock and the
  claim's timestamp, so a claimant whose clock runs far ahead of the host
  that made a claim can close a wait that host was about to register; that
  step then fails with `cancelled`.
- A registration deleted by hand while its keyed wait is open lets the next
  claimant close that wait once the claim is five minutes old. `workflow
  waits` rebuilds a missing registration from the run record.
- A build from before key claims removes no key record: its run garbage
  collection leaves the claims of the runs it deletes, and its workflow
  deletion leaves the workflow's `wait-keys/` records. The claims stop
  holding their keys as described above. The records themselves stay until a
  later build deletes the workflow or, on a filesystem datastore that stores
  runs itself, sweeps the claims of runs that are gone; one release per key
  is kept. Nothing removes the records of a workflow that an older build
  deleted.
- A key record that cannot be read as the highest of its key blocks the key
  until the workflow is deleted or the record is removed by hand.
- A pending answer says the signal is held until a time, not that it will be
  delivered: the step may never reach its wait, may reach it after the age
  limit, or may capture nothing an older build left it (see "Mixing builds").
- A pending signal's received time is stamped by the host that took the
  signal, and the claim's time by the host that opened the wait. There is no
  allowance for skew between them: it moves the window by as much. A signaller
  whose clock runs ahead also judges a pending signal past its age limit
  early and stores its own over it; the sender of the first was told it was
  held.
- `workflow waits` lists pending signals only with `--pending`, and a server
  from before swamp-club#3214 does not list them. A listed signal whose step
  no longer sets `acceptEarly` or declares its key stays listed until its
  `heldUntil`, though no wait will take it. A signal sent through the local
  command to a workflow id that two definitions share is not listed at all.
- A retry by key after a lost reply, sent with no idempotency key, is held as
  a second signal, and the next run that opens its wait within `acceptEarly`
  takes it. Nothing refuses it: the key is free, and a signal for the next run
  looks the same. A sender that needs a signal to land once sends an
  idempotency key; without one, the pending answer's `lastWait` says how and
  when the key's last wait was settled.
- An idempotency key is remembered only as long as the signal's receipt or
  pending record is: not once the run that took the signal is removed, nor
  once the key has been claimed twice since. A server from before the key
  drops the field without a word, so upgrade serve before relying on it.
- Two rare orders can still leave a signal held that no wait takes, or
  stored again after a wait took it; both need a run's records to be removed
  while a signal for its key is arriving. A release written between a
  signaller's read of the key and its create lets a second signaller store in
  the slot above, and the next claim takes that one. And a claim removed with
  its run after it took a signal, before the signaller's second read, cannot
  be found as the taker, so the signal arrives again for the next run.
- A `swamp workflow signal --server` client from before pending signals has
  no early signal held for it: it does not set `acceptsPending`, so it is
  refused `no_open_wait` and nothing is stored. Upgrade the clients that
  signal a workflow before relying on `acceptEarly` through them.
- A signal held through serve is taken only by a wait whose run recorded the
  workflow name its sender was authorized under (`authorizedFor` on the
  pending record). A workflow renamed between the signal and the run's start
  is one the sender was never authorized for a wait of, so the signal is left
  and lapses; it is not delivered and the sender was answered `pending`.
- A signal that found another wait open on its second read (the third case of
  "Arrival") leaves its pending record, payload included, in a slot nothing
  reads until that slot's claim is removed with its run.
- `acceptEarly` has one maximum, 3600 seconds. `swamp serve` cannot lower it
  as it lowers a wait's timeout.
- The dashboard lists suspended runs as awaiting approval, expired or awaiting
  resume, and lists waits for a signal with their state, key and the commands to
  run next, the command by key included, and the pending signals held for a key
  with the time left. A pending signal is hidden once its `heldUntil` passes on
  the page's clock; one held after the page loaded shows when a run changes or
  the page reloads, since holding a signal changes no run. It cannot send a
  signal: there is no payload form. Expired
  and awaiting-resume rows have a Cancel action, which sends `workflow.cancel`
  with the run id after a second click to confirm; the sidebar count is of
  gates that can still be decided. Cancel is authorized on `run` access, so a
  reader without it sees the refusal. When the cancelled run waited on nested
  runs, the view lists the ones left suspended with their cancel commands.

### Retry Failed Steps

`swamp workflow resume <workflow> --run <id>` on a **failed** run retries it
without naming a step. Every failed step and its dependents run again, in the
same run. When a run fails, the CLI prints this command after
`To retry failed steps:`. The printed command keeps an explicit `--server` or
`--repo-dir`, and the server URL loses its userinfo, query string and fragment.
If no failed step is recorded, the CLI prints
`swamp workflow history logs <id>` instead. Serve's `workflow.resume` request
behaves the same way.

**Terms:**

- **Failed step:** a stored step with status `failed` whose recorded
  `allowedFailure` is not true. The recorded value already reflects
  `allowFailure` and the assertion severity threshold in force when the run
  failed.
- **Entry template:** the workflow step a failed step came from, in the failed
  step's job. This is its `forEachTemplate`, or else its step name.
- **Reset set:** the entry templates and their transitive dependents, as stored
  step records, each named by its job. It is the union of
  `computeStepsToReset()` over each entry template.

**Run selection:** a bare `resume`, with no `--run` and no `--from`, still
matches only a suspended run. Failed runs are never superseded, so this keeps
approve-then-resume from becoming ambiguous. A failed run is retried only when
it is named with `--run`. One resolver serves the CLI, serve's
`workflow.resume` handler and the detached launcher (`resolveResumableRun` in
`src/domain/workflows/suspended_run_resolver.ts`). `approve` and `reject` keep
`resolveSuspendedRun`. Auto-resume passes `suspendedOnly`, so an approval never
starts a retry. This holds even if the run fails between the approval and the
launch.

**Eligibility:** a retry is refused unless all of these hold. The refusal names
the job or step and points to `swamp workflow history logs <id>`
(`selectRetryTemplates` in `src/domain/workflows/failed_step_retry.ts`).

1. No failed step is a rejected approval. Retry never re-opens a gate.
   `--from <gate>` does, and the gate then asks for a new decision.
2. No failed step is a [stranded step](#resume-from-failed-step---from)
   (`failureKind: workflow_changed`). A retry would re-expand the same changed
   workflow and fail it again, so the refusal says to start a new run.
3. Every job and step is `succeeded`, `failed` or `skipped`. This excludes
   pending, running, waiting and unknown work. It also excludes a job left
   running by a `forEach` expansion error.
4. At least one failed step exists, and every failed job contains one.
5. Each entry template is a step of the same job in the current workflow: the
   workflow job its stored job belongs to (by name, or for an expression-named
   job by [position](#resume-from-failed-step---from)). The
   refusal suggests only a new run, because `--from` refuses a renamed or moved
   step too (the [structure check](#resume-from-failed-step---from)). `--from`
   does still work from a remaining step after a removal. It also works from
   the template for an older `forEach` record without `forEachTemplate`.
6. No stored job holds two records of the same name. Step names need be unique
   only within a job (swamp-club#3815): the reset set names each record by its
   job, so a retry re-runs a failed step without touching a same-named step of
   another job. The `steps.*` expression context still keys steps by name
   alone, so a step that reads `steps.<name>` for a name used in more than one
   job sees the record written last. A run writes them as steps finish; a
   resume first fills the context in stored job order, so a re-run step could
   read another job's output. A retry or `--from` therefore refuses, with
   `Start a new run.`, when a step it would re-run (a reset step, or one the
   run's abort settled, which resume reopens) reads `steps.<name>` for a name
   used in more than one job, or reads the `steps` map by a computed key
   or whole while any name is shared. A name is used in a job when the
   workflow job has the step or the stored job has a record of it, so a
   `forEach` iteration name two jobs both stored counts (`sharedStepRead` in
   `src/domain/workflows/resume_reset.ts`).
7. Step and job names hold any printable character, with space as the only
   whitespace: the schema refuses control characters, tab and newline
   (`nodeName` in `src/domain/workflows/node_name.ts`, swamp-club#3027).
   A forEach-expanded name is made printable where the expansion produces it,
   so a control character in an item value becomes a visible escape rather
   than a schema failure. Wherever a command hint prints a name,
   `quoteShellWord` shell-quotes it, and writes a name that still holds a
   control character (one from an older server) in escaped ANSI-C form.

A retry also passes the structure check. The resolver runs these checks before
anything starts. Serve therefore refuses before it registers the run or charges
the principal's cap. `resume()` runs the checks again before its first change,
so a refusal saves nothing and runs no method. Both call `planFailedRunResume`
in `src/domain/workflows/resume_reset.ts`.

**Reset:** a retry takes the same path as `--from`. It calls
`resetForResumeFrom()` with the reset set, then `resumeFromFailed()`, then the
existing resume executor. The run keeps its id and `startedAt`. `--input` adds
inputs the run does not have, as for any resume; a value the run has cannot
change (Resume inputs). A late input that shrinks a `forEach` collection
against its fallback, or renames its iterations through the step name, strands
the iterations it drops: they fail with `workflow_changed`, so start a new run
with the new inputs. Reset clears each selected step's outputs,
error, approval decision and assertion result. Only jobs that contain a reset
step return to `pending`. Steps outside the set keep their state and outputs.
Guards still decide whether a reset step runs. A guard that skips a reset step
does not restore its old outputs. A template reset repeats some successful
work. It resets every stored iteration of a selected `forEach` template and
every dependent, including a successful cleanup or notify-on-failure step.

**Failure while retrying:** `resume()` takes a snapshot of the run before
changing it. The run is saved as running before steps start. If anything throws
between that save and the first step, `resume()` saves the snapshot back and
rethrows. That covers context build, `steps.*` output resolution, evaluation
and log sink registration. The run is then exactly as it was. This also covers
suspended and `--from` resumes. A retry that throws once steps are running
completes the run as failed. It can leave pending reset steps behind. Automatic
retry refuses such a run and suggests `resume --run <id> --from <step>`.

The local `workflow resume` command reports an error from `resume()` that is not
a `UserError` as one line, `Workflow resume failed: <message>`, with the code
`workflow_resume_failed`, the code serve also sends for a failed resume. The
original error and its stack go to the debug log. A `UserError` passes through
unchanged, with its message, any next-command hint and any code it carries. An
error while an interrupted resume unwinds (Ctrl-C or `--timeout` after the run
started) is not reported; the run is recorded as cancelled instead.

**Run ownership:** the run record and the tracker row follow the resuming
process. Before any step runs, the resume records its pid, and serve's instance
id when serve drives it, so `workflow cancel` stops the resume rather than the
process that started the run. When the run leaves `running` again, the record
names its original owner once more: a run that suspends at a later gate is
cancelled and superseded as the run of whoever started it. See
[run tracker](../enablers/run-tracker.md).

**Limits:** these are part of the operator contract.

- **Retry can repeat external effects.** A method can change an external system
  and then fail. Resume does not guarantee exactly-once execution.
- **Definitions and inputs must stay compatible.** Resume uses the current
  workflow and behavior definitions. A failed-run resume refuses a structural
  change it would walk into (the
  [structure check](#resume-from-failed-step---from)): a renamed, moved or
  added step, a renamed or added job, or a removed job still holding unfinished
  work. It does not detect a changed step body or prove that stored results are
  still valid. If an input change affects earlier work, use `--from` or start a
  new run. A suspended resume refuses the
  same kinds of change, a moved pending step and a removed pending job, and
  leaves the run suspended.
- **`forEach` collections must stay stable.** Item identity is not kept across
  collection changes. An iteration that a failed-run resume reset and the new
  collection drops fails as a stranded step. Use a new run for a changed
  collection.
- **Stored references do not guarantee data.** Ephemeral data is gone after a
  restart, and retention can remove artifacts. Resume does not rebuild missing
  outputs or pin `data.latest()` to its old value.
- **A retried nested workflow starts a new child run.** It does not resume the
  earlier child. A step detached when its run ended (see "Gates inside a
  nested workflow") is reopened by a plain retry or `--from`, which clears its
  link and starts a fresh child. The old child, if the cascade left it, is
  orphaned and is cancelled when it is next approved, rejected or resumed.
- **One operator per run.** There is no ownership lock. Separate CLI processes
  or serve instances can race.
- **Approvals are never reused silently.** Retry refuses a rejected approval. A
  gate in the reset set loses its decision and asks again. The `run` grant and
  `approveRequiresExplicitGrant` still govern every gate.
- **Interrupted, cancelled and running runs are out of scope.** Interrupted
  runs still use `recover`. Retry adds no crash-recovery guarantee.

### Resume from Failed Step (`--from`)

Re-enters a failed run's DAG at a named step. With `guard`, this gives safe
recovery: `--from` sets where to re-enter, and guards decide which steps run
again.

```
$ swamp workflow resume <workflow> --from <step>
$ swamp workflow resume <workflow> --from <step> --run <run-id>
```

`--run` can be left out if the workflow has exactly one failed run.

**Semantics:**

1. The `--from` step and all its transitive downstream dependents are reset to
   `pending`.
2. Steps before `--from` keep their terminal status (`succeeded`, `failed`,
   `skipped`) and the executor's existing resume-skip logic skips them.
3. Guards on reset steps are evaluated as usual, so a reset step with a truthy
   guard is still skipped.
4. Steps without a guard always run on resume. No guard means "always run this
   step."

**Step name resolution:** `--from` targets template step names as written in
the workflow YAML, not forEach-expanded iteration names. All iterations of a
forEach step are reset and re-evaluated: completed ones with truthy guards are
skipped, failed or unstarted ones run.

Step names are unique only within a job, so the reset identifies every step by
its job and name, and never reaches a same-named step of another job. When the
`--from` name is used in more than one job, resume refuses before any change:

```
Step "restart" is in more than one job: "host-a", "host-b". Add --job <job> to choose one.
```

`--job <job>` names the job of the `--from` step as written in the workflow
YAML (an expression-named job by its unevaluated name). Serve's
`workflow.resume` takes it as `fromJob`. An older serve strips the unknown
field and would reset the step in every job, so with `--server` the CLI first
asks the leader's `server.version` and refuses `--job` unless the reply lists
the `resume-from-job` capability (`SERVE_CAPABILITY_RESUME_FROM_JOB`); a
follower forwards the check, since only the leader runs the resume. It requires
`--from`: alone it would
be ignored and a retry would re-run every job, so the CLI, `resolveResumableRun`
and `resume()` all refuse it. A step name used in one job needs no `--job`. The
`--from` hints a retry refusal or `nextActionForStatus` prints add `--job` when
the step name is in more than one job of the current workflow, naming the job
as the workflow writes it (`fromJobFor` in
`src/domain/workflows/failed_step_retry.ts`).

A job named with an expression is stored evaluated (`site-${{ inputs.region }}`
becomes `site-west`), so the reset cannot match it by name. A name whose
expressions only read scalar inputs is evaluated against the inputs the run
stored, and paired with the stored job of that name wherever the job now
stands. Any other is paired by position: evaluation keeps every job and their
order, so the run stores job `i` of the workflow as its job `i`, which holds
while the workflow's jobs still line up with the run's (the same number, every
literal job at its stored position, and each stored name fitting the literal
text around the expressions). Two jobs that would share one stored job are not
paired (`pairExpressionJobs` in `src/domain/workflows/job_pairing.ts`). Reset, retry and the `--job` hints use
that pairing, so `--job 'site-${{ inputs.b }}'` resets only the job it
evaluated to, and a retry re-runs a failed step of an expression-named job. A
reset that reaches an expression-named job once the jobs no longer line up is
refused with `Start a new run.` Resume then re-evaluates the workflow and finds
each job's record by its evaluated name, so after that evaluation, and before
any step runs, it refuses (restoring the run as stored) when an
expression-named job now evaluates to a name the run lacks, or when a job the
reset reaches evaluates to another stored job than the one it was paired with,
as when a non-input value its name reads changed since the run
(`evaluatedJobMismatch`). A job the reset does not reach, and every job of a
suspended run, is walked by whichever stored job its name evaluates to: a
positional pairing cannot tell two expression-named jobs of the same shape
apart, so it is not held against them.

**Status restriction:** `--from` works only on failed runs, not succeeded or
suspended ones (use the gate-approval resume path for suspended runs). Without
`--from`, a failed run named with `--run` is retried (see
[Retry Failed Steps](#retry-failed-steps)), and a suspended run continues once
its gates are decided.

**Cross-job propagation:** If the `--from` step is in job B, only job B and
downstream jobs containing transitive dependents are reset. Upstream jobs
(job A) that succeeded keep their terminal status.

**Trigger conditions:** Trigger conditions on reset steps are still evaluated.
If the `--from` step's upstream dependency also failed, the condition sees that
`failed` status. Resume from the earlier step instead.

**Structure check:** resume walks every job of the current workflow whose stored
record is unfinished after the reset (a **re-entered job**), and looks up each
step's record in that same stored job. Before its first change, a failed-run
resume (`--from` or retry) refuses with `Start a new run.` when:

- (a) a job of the current workflow has no stored record (a renamed or added
  job). Resume would otherwise reset the run and crash on `Job run not found`;
- (b) a re-entered job has a step, other than a `forEach` template, with no
  record in that stored job (an added, renamed or moved-in step), which would
  crash on `Step run not found`. This is conservative: it also checks a job
  whose trigger condition would skip it;
- (c) a record the reset selected no longer belongs to its own job for the
  reason it was selected. A record selected by name must be a step of its own
  job. A record selected by `forEachTemplate` must be an iteration of one of
  that job's `forEach` steps. Otherwise the current workflow walks that step in
  another job, and the reset record would stay `pending` while the run reported
  success;
- (d) a job the workflow no longer has is unfinished, or holds work the run's
  abort settled without starting. Resume reopens that work but walks only the
  workflow's jobs, so the job would stay `pending` and the run could never
  finish.

Since the reset selects records by job, a `--from` step moved into another job
since the run has no record in the job it now belongs to. When another stored
job holds its records and the workflow no longer has the step there, resume
refuses it as moved (`Step "test" is in job "build" in the run, job "release"
in the workflow.`) rather than resetting nothing in the job it left.

The check leaves alone records selected only by the legacy `forEach` prefix
match, which can over-select (for example `deploy-canary-x` when `deploy` is
reset); unfinished records the reset did not select, such as the concrete
iteration names of a `--last-evaluated` run; `forEach` templates with no records
(an empty expansion removes the template record, so a new step cannot be told
apart from one that expanded to nothing); job and step names written with an
expression such as `deploy-${{ inputs.env }}`, which the run stores evaluated
and the check reads unevaluated, so they cannot be compared; and terminal
records and finished jobs the workflow no longer has, so removing a step or job
keeps working. The check is `planFailedRunResume` in
`src/domain/workflows/resume_reset.ts`.

**Suspended runs:** a suspended run has no reset set, so every job whose stored
record is unfinished is re-entered. Before its first change, resume of a
suspended run refuses when (a) or (b) above holds, or when:

- (c) an unfinished record of an unfinished job is no longer a step of its own
  job (for an iteration, its `forEachTemplate` as a `forEach` step), and another
  job of the current workflow has that step with no record of it: the step
  moved, and its record would stay `pending` while the run reported success. A
  `forEach` step that is now a plain step is refused too;
- (d) an unfinished job is no longer in the workflow. Resume never walks it, so
  the run would end `failed` with no failed step.

Step names are unique only within a job, so a step cannot move into a job that
already has one of that name: a record whose step another job already had was
removed, not moved. A `forEach` step can leave no record of itself (an empty
expansion removes its template record, and `--last-evaluated` or older runs
store iterations without `forEachTemplate`), so once the other job has started,
or it holds records named like iterations, the step counts as already there.

The refusal leaves the run suspended. It starts with the way out, so serve's
512-character error limit cuts the job and step detail rather than the command:

```
The workflow changed shape since the run started. To cancel it: 'swamp workflow cancel <wf> --run <id>'. Step "lint" in job "main" is not in the run.
```

A run started by `swamp serve` (it records an `instanceId`) is refused by a
local cancel and skipped by supersede, so for such a run the refusal names the
serve cancel instead: `swamp workflow cancel --run <id> --server <url>`.
The check runs in `resolveResumableRun` (the CLI, serve's
`workflow.resume` and auto-resume, before the run is registered or charged) and
again in `resume()`. It is `checkSuspendedRunResume` in
`src/domain/workflows/resume_reset.ts`. `approve` and `reject` resolve through
`resolveSuspendedRun`, which does not check.

The suspended check leaves alone: a removed step, whose unfinished records stay
`pending` while the run completes, as before; a removed finished job;
iterations whose template is still a `forEach` step of their job, whatever the
collection now evaluates to, so narrowing it through `--input` keeps working;
records with no `forEachTemplate`, from `--last-evaluated` or older runs; a
step added to a finished job, which resume never walks; a `forEach` step moved
into a job that has started; and job and step names written with an
expression. So a step added with an expression in its name, or to a job named
with one, still crashes mid-run with `Step run not found`, as it does for a
failed run. Like the failed-run check, it lets through a step removed from one
job but kept in another: a failed-run resume resets each record in its own job,
so it never selects the removed one, and nothing resets a suspended run's
record.

**Stranded steps:** a record the reset selected by name or `forEachTemplate` is
a **tracked reset step**. `resetForResumeFrom()` marks it `resetByResume` on the
stored step, after clearing markers an earlier resume left. The marker is
cleared when the step leaves `pending`, and it persists, so it survives a resume
that suspends again at a reset gate. When a job's walk ends, unless the run
suspended or was cancelled, a marked step still `pending` is a **stranded
step**: the current workflow no longer produces it, typically because a
`forEach` collection shrank or its iteration names changed. It fails with
`failureKind: workflow_changed` and the error `Not run: the workflow or a
forEach collection changed since the run. Start a new run.` The failure is never
an allowed failure, and its `step_failed` event carries no `modelName` or
`methodName`. Stranding is detected when the job's walk ends, so a step in the
same job that depends on the `forEach` step still runs; later jobs do not,
because the job fails. The run's JSON carries `failureKind` on the step. Retry
refuses the run, and the CLI prints `To start a new run: swamp workflow run
<wf>` instead of the retry command, with a `Run inputs:` line pointing to `swamp
workflow history get <id> --json` when the run had inputs. When the error
printed above it is a different step's real failure, a line first says that a
step did not run because the workflow changed. The resolver's status refusals
still suggest a retry, which then refuses with this reason. Workflow reports and
the verification summary count a stranded step as an ordinary failure;
`failureKind` is not carried into report details.

### Assert (`assert`)

Evaluates a CEL predicate over earlier step data, records a pass/fail result,
and fails the step when the predicate is false. It can also call methods
with `model.method()` to check external state.

```yaml
steps:
  - name: instance-count
    task:
      type: assert
      expr: size(data.latest("cp-nodes", "instances")) == 3
      message: "Expected 3 instances, got ${{ size(data.latest('cp-nodes', 'instances')) }}"
      severity: high
```

**Fields:**

- `expr` (required, string): CEL expression evaluated with `evaluateAsync()`.
  It has the full expression context, including `data.latest()`, `inputs.*`,
  `self.*`, and `model.method()` (see
  [model.method() in guards](#modelmethod-in-guards) for syntax).
- `message` (required, string): human-readable message. Supports `${{ }}`
  interpolation. Shown on failure and included in JUnit XML output.
- `severity` (optional, `low` | `medium` | `high`, default `high`): decides
  whether a failure counts toward the `--fail-on` exit code threshold.

**Execution:** The CEL `expr` is evaluated asynchronously. Truthy marks the
step succeeded; falsy marks it failed with the resolved `message`. The
`assertResult` (passed, expr, resolved message, severity) is recorded on the
`StepRun` and saved to the workflow run record.

**Exit code control (`--fail-on`):** `swamp workflow run` accepts
`--fail-on <severity>` (default `low`). The run exits non-zero only if an
assert failure is at or above the threshold. A `low` failure under
`--fail-on high` is recorded but does not change the exit code. Independent
of `--fail-on`, a run that ends `failed` or `cancelled` always exits non-zero,
whichever event reports it: a run whose record was already cancelled ends
with a `completed` event carrying the `cancelled` status, and that must not
read as success. A run cancelled because its model lease lapsed exits with
`datastore_v3_lease_lapsed` (75 when nothing of the command landed). An upload
the lapse stopped mid-request reports the same code, not
`datastore_v3_serve_unreachable`, and exits as serve being unreachable does (1
once a step landed).

A workflow or method run that fails with a datastore or serve outage in its
cause chain keeps that cause and reports its `datastore_v3_*` or `serve_*` code,
so teardown leaves the recovery of dropped work to the next command instead of
running it on the exit path. When the outage ends a command whose effectful
commit may have landed, it is reported as `datastore_v3_commit_may_land` (exit
1), and `--json` keeps `inFlight`: re-running could repeat what landed, so check
the run and resume or recover it. A command that only read, waited for a lock or
committed bookkeeping keeps exit 75. `serve_not_leader` exits 75 unless the
command may have landed effects, and a lease-lost refusal keeps its own code.

**JUnit XML output (`--junit`):** `swamp workflow run --junit [--out <file>]`
emits one `<testcase>` per assert step, with a `<failure>` element when false.
Non-assert steps are left out.

**model.method() in assert:** Assert expressions can call
`model.method(modelName, methodName)` or
`model.method(modelName, methodName, inputs)`, with the same semantics as
[guard expressions](#modelmethod-in-guards). The method runs through the step
executor. It returns the parsed content of the method's `resource` data handle
if there is one, and otherwise the raw execution result as-is
(`src/domain/workflows/execution_service.ts`). This lets assertions check
external state:

```yaml
steps:
  - name: verify-instance-running
    task:
      type: assert
      expr: model.method("infra", "check-status", {"name": inputs.instanceName}).stdout == "running"
      message: "Instance ${{ inputs.instanceName }} is not running"
      severity: high
```

**forEach compatibility:** Assert steps support `forEach` expansion. Each
iteration produces its own assert result and JUnit `<testcase>`.

**Known limitation (message interpolation):** The `${{ }}` pattern in
`message` matches non-greedily, so a CEL expression with a literal `}}` (e.g.
map or struct literals) is split too early. The error is caught silently and
the expression is left as-is. Keep `message` interpolation to simple value
lookups and put complex CEL in `expr`.

**Known limits:**

- `expr` must be a raw CEL expression. Wrapping it in `${{ }}` fails
  validation (`validateAssertExprNotInterpolated` in
  `src/domain/workflows/validation_service.ts`).
- An assert failure below the `--fail-on` threshold is recorded as an
  **allowed failure** (`markAllowedFailure`). Downstream `succeeded` conditions
  see the step as failed, but the run can still succeed.
- `--fail-on` is rejected together with `--server`
  (`src/cli/commands/workflow_run.ts`). `--junit` cannot be combined with
  `--json` or with NDJSON `--stdin` batches, and `--out` requires `--junit`.

## Concurrency Limits

By default, all jobs in a topological level run at once, and so do all steps in
a topological level (maximum parallelism). The optional `concurrency` field caps
how many units run at once at each level:

```yaml
concurrency: 10  # workflow level — caps parallel jobs

jobs:
  - name: fan-out
    concurrency: 5  # job level — caps parallel steps in this job
    steps:
      - name: per-item
        forEach:
          item: target
          in: ${{ inputs.targets }}
        concurrency: 3  # step level — caps forEach iterations
        task: { ... }
```

**Semantics:**

- A positive integer is a hard cap on units running at once at that level.
- `0` or absent means unbounded (the current default).
- Resolution order is step > job > workflow > unbounded, decided per step. A
  step's own value caps that step's forEach iterations only and overrides the
  job and workflow values for them; it never throttles sibling steps in the
  same topological level. Every other step shares the job value, or the
  workflow value when the job sets none; on a step without `forEach` the
  step value has no effect
  (`src/domain/workflows/execution_service.ts`, enforced by `mergeGated` in
  `src/infrastructure/stream/merge.ts`). Only absent values fall through. An
  explicit `0` at the job level does not fall through to the workflow value; it
  resolves to unbounded (or the global ceiling).
- The global `SWAMP_MAX_CONCURRENT_STEPS` environment variable sets a
  host-level ceiling. When both are set, the effective limit is
  `min(local, global)`. On `workflow resume` the ceiling applies at the step
  level only; the job-level limit comes from the workflow as written.

Limiting uses a semaphore-gated `mergeWithConcurrency()` that wraps the
existing `merge()` stream combinator. When the limit is unset or above the
stream count, the unbounded `merge()` path runs with zero overhead.

Each step's writes are made under its behavior's lock. A run's workflow-scope
reports, which every run of the workflow saves under the same names, are saved
under the workflow's own lock (model type `workflow`, the workflow's id), so
overlapping runs, by one member or several, take consecutive report versions
instead of one being refused as a rewrite of a version already live.

## Run Retention

A workflow can keep its own run history for longer or shorter than the
repository's `garbageCollection.workflowRuns` (swamp-club#5372):

```yaml
garbageCollection: 14d  # this workflow's finished runs, run logs, snapshots and wait records
```

- **Value**: a duration only (`m`, `h`, `d`, `w`, `mo`, `y`), positive and at
  most `1000y` (`src/domain/workflows/workflow_run_retention.ts`). A count is
  refused. It covers run history, never method outputs, which follow their
  method's `outputLifetime`.
- **Precedence** (`effectiveRunRetention`,
  `src/domain/retention/run_retention.ts`): `--older-than`, then the workflow's
  own value, then the repository's `workflowRuns`, then `retention`, then the
  30-day `run gc` default. Copied definitions sharing an ID apply the longest
  of their values.
- **Who applies it**: `swamp run gc` always; automatic passes only with
  `garbageCollection.automatic: true`. With `automatic` on and no repository
  run retention, a pass collects only the workflows that set their own.
- **Unreadable definitions**: a workflow file that cannot be read and whose
  text names `garbageCollection` may declare a longer retention, so its runs
  are kept while the ID its text names can be found; when no ID can be found,
  an automatic pass skips runs for that pass and `run gc` warns (`scanOwned`,
  `RunRetentionOverrides`). A broken file that never names the key changes
  nothing.
- **CLI end of command**: with `automatic` on and no repository retention, the
  repository is opened for a pass only when some workflow file names
  `garbageCollection` (`mayDeclareRunOverrides`).
- **Extensions**: a pulled extension's workflow inherits the repository value;
  its own `garbageCollection` is not applied, since the operator cannot edit it.
- **Serve**: where members forward run records, an edit that leaves a shorter
  retention in force than before needs `admin` on the workflow, as a `run gc`
  with a caller's own cutoff does. Removing an override longer than what then
  applies counts; "in force" is the value `run gc` applies, its 30-day default
  included. `workflow.create` takes only a name, and
  `workflow.create_from_draft` makes the same check. Definitions that reach serve as repository
  files (a git pull, a shared datastore) are trusted as repository content, as
  every other field is.
- **Seen in**: the dashboard's workflow page, through serve's `workflow.get`
  with `withRunRetention` (`runRetention`: duration, source of `workflow`,
  `repo` or `default`, and whether an automatic pass enforces it). It is
  derived, so `swamp workflow get` leaves it out: its output is edited and
  sent back to `workflow edit`, which refuses keys a definition does not have.

Workflows are YAML files in the repository's top-level `workflows/` directory,
named `workflows/workflow-{name}.yaml` and validated with Zod. Legacy
`workflow-{uuid}.yaml` files are also supported. Run output is stored in the
datastore at `workflow-runs/{workflow-id}/workflow-run-{run-id}.yaml` (default
path: `.swamp/workflow-runs/`).

## Validation

`swamp workflow validate` checks structure (schema, unique names, dependency
references, cycles) and checks each step's inputs against the resolved
method's required arguments: the keys its argument schema accepts, so a schema
with a transform asks for what it takes in, not what it produces
(swamp-club#3681). To resolve a step's behavior type, the local path
first hot-loads pulled and local extensions (`modelRegistry.ensureLoaded()` in
`src/cli/commands/workflow_validate.ts`), as `swamp behavior type describe` and
`swamp behavior validate` do. With `--server`, the serve instance validates,
resolving types from its own loaded registry.

Results have three severity levels:

- **Pass** (green ✓): the check succeeded.
- **Warning** (yellow ⚠): the check passed but something looks suspicious.
  Warnings do not fail validation or change the exit code.
- **Fail** (red ✗): the check failed. Any failure gives a non-zero exit.

Step-input checks fail when the resolved method does not exist
(`method_not_found`) or a required argument is missing. A step whose behavior
type cannot be resolved also fails. It is never skipped as a pass, which would
hide real contract bugs such as non-existent method names or wrong argument
keys. Dynamic CEL references (`${{ ... }}`) in behavior or type names are
skipped, since they only resolve at run time. A reference to a behavior instance
that does not exist locally (`model_not_found`) is a warning, not a failure: an
upstream step may create it during the run, but it could also be a typo.

### GlobalArgument Input References

A behavior definition's `globalArguments` or method-level argument defaults may
contain `${{ inputs.* }}` expressions. The validator checks that the calling
step's `inputs:` block supplies each referenced input. Otherwise the run would
fail with an unresolved expression, for example when a definition expects `host:
${{ inputs.ip }}` and the step never provides it. The check uses the step's
inputs, not the workflow's top-level inputs, because in a behavior definition
`${{ inputs.* }}` is the behavior's own input namespace, filled by the step at
runtime.

Steps with dynamic inputs (a single `${{ ... }}` expression as the whole
`inputs` value) or dynamic behavior references are skipped, since neither can be
analysed statically. A nested-workflow step whose target workflow cannot be
found reports its input check as "skipped", not failed
(`src/domain/workflows/validation_service.ts`).

A nested-workflow step's input keys are checked against the child's input
schema. A `name:json` key whose `name` the child declares fails (the `:json`
suffix is command-line only), as does any undeclared key when the child sets
`additionalProperties: false`. An undeclared key to a child that leaves
`additionalProperties` unset is a warning: the child still receives it. The run
applies the same key check when it hands inputs to the child, and fails the
step before the child starts. It checks keys only, because a value there can
still be an expression the child resolves. The validator also checks
placement fields (`queueTimeout`, `affinity`, `writes` without a placement) and
the assert-`expr` interpolation rule above.

### Unknown Keys Are Rejected

The workflow, job, and step schemas reject unknown keys at parse time with an
actionable error (swamp-club#1240). A `rejectUnknownKeys` preprocess hook turns
off Zod's default stripping. It runs after the removed-driver-fields guard,
which keeps its own migration message.

- Placement properties (`labels`, `target`, `platform`, `queueTimeout`) are
  valid at the workflow, job, and step level (swamp-club#1685). Workflow-level
  placement is the default for all steps; job level overrides workflow, and
  step level overrides job.
- Any unknown key gets a did-you-mean suggestion (Levenshtein) and the list of
  valid keys for that entity.

A step's `task` is the exception: its unknown keys are warned about, never
refused (swamp-club#6276). The task schema always stripped them, so existing
workflow files and published extension workflows may already hold one, and
refusing would stop them loading. A stripped key still matters, though. A
`tags` key meant to tag the behavior a step creates, for example, is dropped,
and the step runs untagged, so anything that relied on the tag never applies;
`definitionTags` is the field that sets it.

- `ignoredStepTaskKeys` in `unknown_keys.ts` reads the raw document before
  parsing and reports each key that is not a field of that task type. The valid
  keys come from the task schemas (`STEP_TASK_KEYS`), so a new field is never
  reported. A task the schema refuses outright never gets this far, because no
  `Workflow` is built from it.
- `Workflow.fromData` keeps the result as `ignoredTaskKeys`. It is never
  persisted: `toData` leaves it out and no file is rewritten. A snapshot (the
  definition cache) and `withoutGuidance` carry it.
- `workflow validate` shows each key as a warning naming the step, job and path
  (`jobs[0].steps[0].task.tags`), and the workflow still passes. This is the
  surface that always shows it, in log and JSON mode.
- `WorkflowExecutionService.run` logs one warning per key when any run starts:
  from the CLI, from serve (schedule, signal, webhook, `--server`) or as a
  nested child. The warning points to `workflow validate` for the valid keys,
  and the run then goes ahead unchanged. JSON mode does not show the
  warning. A run on serve logs it on the serve side, and a scheduled workflow
  repeats it on every run. Resume and recover do not log it again.

These guards — removed driver fields, unknown keys, string-form `dependsOn`
entries and refused step tasks (e.g. `type: shell`) — report Zod issues rather
than throwing, so each surfaces as a `WorkflowSchemaError`: one line per issue
with its path, control characters escaped, and no stack trace
(swamp-club#3832). A guard's message is therefore one line.

The repository loader skips a schema-rejected file with a warning, so it is
invisible there. On a lookup miss, `workflow validate` and `workflow run`
re-scan the raw files and show the parse error inline. A file named after its
workflow is read by the lookup itself, which throws its schema failure;
`workflow validate` reports that as the same failed "Schema validation" check.
A broken file fails validation naming the bad key, and can never make
`validate` (or validate-all) report green.

**Schema evolution consequence**: saved evaluated-workflow snapshots and
suspended approval runs are re-parsed through these schemas on resume. Removing
a schema field therefore breaks data saved before the removal and needs an
explicit migration or tolerance decision, never a silent strip. The removed
`driver`/`driverConfig` fields chose a hard, actionable failure.

## Workflow Definition

Workflows live in `workflows/workflow-{name}.yaml` (legacy
`workflow-{uuid}.yaml` files are also supported). Each has a unique id, a
globally unique name, a set of jobs, and optional workflow inputs.

A workflow reference — a CLI argument, a `workflowIdOrName` — resolves by name
first, then by exact id, the same rule as behavior definitions
(`src/domain/workflows/workflow_lookup.ts`). A name may be a UUID, so a
workflow named with another workflow's id wins over the workflow with that id.
Only a file that declares an id is returned for that id, even though a
workflow named with the UUID is stored at the same `workflow-{uuid}.yaml`
path.

### Creating a Workflow

`workflow create <name>` saves an example to edit. It never replaces a file: it
fails when another workflow has the name, or when anything exists at
`workflow-{name}.yaml`, broken files included. How one of two creates at the
same moment is refused depends on where workflows are stored
(`WorkflowRepository.create`):

- **Repository or shared folder**, also on the machine that runs serve: the
  file is written whole beside its place, then hard-linked into it, which fails
  when something is there. Where the file system has no hard links, the file is
  created exclusively.
- **Managed config on a format 3 datastore**: the commit also expects that the
  datastore has no such file, so a second checkout's create is refused. Serve
  checks the same for a checkout in team mode.
- **Managed config on a format 2 datastore in a bucket**: only within one
  machine. Two machines that create the same name before they sync end with the
  last writer, as for every config write on that format.

**Scoped names** such as `@acme/deploy` can't be a file name, so they are stored
at `workflow-{uuid}.yaml` and two creates never meet at one file. A name that is
already taken is refused as for any other, and nothing is ever replaced, but two
creates at the same moment can leave two workflows with that name. Serve
prevents it between its own requests where it has a sync gate, which it has when
its datastore syncs.

#### From a Draft

`workflow create <name> --from <behavior>.<method>` creates the workflow that a
method drafted, such as one an extension works out from what it knows. The
method's run must give exactly one resource:

| Field      | Meaning                                                               |
| ---------- | --------------------------------------------------------------------- |
| `workflow` | The workflow, as in its file. `name` and `id` are replaced if present |
| `warnings` | Optional list of texts for the person who reviews it. Not checked     |

Only a method whose type declares its kind as `read` or `list` is run. The kind
is the author's word, which swamp does not enforce, and the run leaves a record
and data like any other. The command takes the run's result, sets the name and
a new id, and loads it as a workflow (`src/domain/workflows/workflow_draft.ts`).
That one form is shown, digested, sent to serve and saved. A key that loading
would drop makes the draft invalid, and a draft may be at most 256 KiB.

The review shows what runs, the whole workflow, the method's warnings and, right
above the question, what swamp itself found
(`src/domain/workflows/workflow_draft_review.ts`): a schedule or signal that
starts it, vault and environment reads, a target decided only at run time,
guidance for agents, and expressions it can't read. Characters that print
nothing or change the order of text are shown escaped.

| Called with                   | What happens                                                     |
| ----------------------------- | ---------------------------------------------------------------- |
| A terminal                    | Asks, and saves after a yes                                      |
| `--json`                      | Prints the draft, notices and digest. Saves nothing              |
| `--digest <digest>`           | Runs the method again, and saves if the draft has that digest    |
| No terminal and none of these | Prints the draft and the command that saves it, and exits with 1 |

The digest covers the name, the workflow and the warnings. **A draft must be
stable**: a method that gives a different draft for the same inputs, such as one
that puts the time in it, can never be saved with `--digest`.

A field that the method's type marks as sensitive is stored in a vault, so the
draft holds a vault read in its place, and the review says so.

### Workflow Inputs

Like behavior definitions, workflows can declare their own inputs (workflow
inputs) as JsonSchema. Inputs let you parameterize a workflow without editing
its definition file:

```yaml
id: abc123
name: deploy-application
inputs:
  environment:
    type: string
    enum: ["dev", "staging", "production"]
    description: "Target environment for deployment"
  version:
    type: string
    description: "Application version to deploy"
  enableRollback:
    type: boolean
    default: true
    description: "Enable automatic rollback on failure"
jobs:
# ... job definitions can reference ${{ inputs.environment }}, etc.
```

**Workflow Input Rules:**

- Specified as JsonSchema (same rules as behavior inputs)
- Can be required or optional
- Read through CEL expressions: `${{ inputs.someWorkflowParameter }}`
- Called "workflow inputs" to tell them apart from "behavior inputs"
- Provide dynamic configuration for workflow execution

See [expressions](../enablers/expressions.md) for CEL syntax and
[behaviors](./behaviors.md) for detailed input specification patterns.

### Vaults Allow-List

A workflow can declare `vaults:`, the most vaults any of its runs may read or
write (swamp-club#2676):

```yaml
name: provision-room
vaults: [roomcontrol, bot-outputs]
jobs:
# ...
```

Every vault operation in a run of the workflow — `vault.get` expressions, method
code using `context.vaultService`, sensitive outputs and their read-back — on a
vault not listed is refused, whoever triggered the run. The list is the author's
maximum and needs no serve: it bounds local `swamp workflow run` as well as
serve runs, where it applies alongside the triggering principal's vault grants,
so either can refuse (see [access-control §
Vaults](../enablers/access-control.md#vaults)). A nested workflow's list
intersects with its parent's, so nesting only narrows. A method run outside a
workflow has no list. Without `vaults:` nothing changes.

A run records the list in force when it starts (its own intersected with any
parent's) as `allowedVaults` on the run record. A resume is held to both that
recorded list and the workflow's current list, so editing the workflow while a
run is suspended can narrow the run but never widen it. A run that recorded no
list (none applied, or it started on an older release) is held to the current
list alone.

Sensitive outputs land in a vault too, so the list must include the vault each
step's sensitive outputs are stored in (field `vaultName`, the step's
`dataOutputOverrides`, the spec's `vaultName`, `defaultVault`, then the first
user vault). A mutating method whose outputs would land in an unlisted vault is
refused before it runs.

`swamp workflow validate` reports a static `vault.get` name (quoted, or an
unquoted name with no `.`) in the workflow's own steps or inputs that is not
listed, and each sensitive-output target vault of a method step that is not
listed. Dynamic names and `vault.get` inside behavior definitions are caught
only at run time.

The workflow schema is strict, so a release older than the field rejects a
workflow file that sets `vaults:`. Upgrade every machine and serve replica that
loads the workflow first.

Implementation: `vaults` in `src/domain/workflows/workflow.ts`, the check in
`src/domain/workflows/validation_service.ts`, the scope in
`src/domain/vaults/run_vault_access.ts`.

### Guidance

A workflow can carry `guidance:`, written for an AI agent choosing and running
it: when the workflow fits a request, what its inputs mean, and what to confirm
before and check after a run (swamp-club#5329).

```yaml
name: rollback
description: Rolls a service back to its previous release
guidance:
  description: Use when a member wants to roll a service back to its last good release.
  body: |
    Confirm the service and environment with the member before running.
    After the run, read the `verify` step's log and report its result.
jobs:
# ...
```

- `description` is required: one line saying when to use the workflow,
  1–1024 characters, with no line breaks or control characters. It is separate
  from the workflow's own `description`, which is written for people listing
  workflows; nothing falls back to it. Aim for 250 characters or fewer.
- `body` is required markdown, at most 32 KiB in UTF-8 bytes. Write it as one
  self-contained page, with no links to sibling files and no scripts: it is
  served as text.

A guidance that breaks these rules is a schema error, so `workflow create`,
`workflow edit` (and serve's `workflow.edit`, which needs `write` on the
workflow) and `workflow validate` refuse it. A repository or extension workflow
carrying one fails to load, like any invalid workflow.

`swamp workflow get` and serve's `workflow.get` return `guidance` whole;
`workflow search` and `workflow.search` return `guidance: { description }` on
each result that has it. Both answer only for workflows the caller may `read`,
under their grants and a delegated token's ceiling, the same decision as the
rest of the definition. `workflow.search` takes `hasGuidance: true` to list only
workflows with guidance, counted before paging. Guidance is therefore shown to
the AI client of anyone who can read the workflow, and an agent follows it once
read: write it as you would any instruction to an assistant acting for that
reader. An extension's workflows bring their author's guidance with them; pulling
the extension is the only approval it gets. Agents reach it through `/mcp`
([MCP](../surfaces/mcp.md#instructions)) and, locally, through the bundled
`swamp` skill, which reads it only when choosing a workflow or using one for the
first time.

Guidance is text, never evaluated: a `${{ ... }}` in it stays as written, and it
is left out of the evaluated copy a run or `workflow evaluate` writes. It is not
part of the run fingerprint, so editing it never blocks a resume.

The workflow schema is strict, so a release older than the field rejects a
workflow file that sets `guidance:`. Upgrade every machine and serve replica
(followers included) that loads the workflow first. An extension that ships
workflows with guidance needs its users on that release or later; the manifest
has no field to say so.

Implementation: `src/domain/workflows/workflow_guidance.ts`, carried by
`Workflow` in `src/domain/workflows/workflow.ts` and left out by
`Workflow.withoutGuidance()` before expressions are read.

### Searching Workflows

`swamp workflow search`, serve's `workflow.search` and the `/mcp`
`workflow_search` tool take the same query language as behavior search, on the
same tokenizer (`src/domain/models/query_tokens.ts`):

```
swamp workflow search deploy "web tier" tag:team=platform
swamp workflow search uses:@swamp/aws/ec2
```

On the CLI the query may span several arguments, joined with spaces
(`workflowQueryTextOf`). An argument that already reads as one token with its
quotes closed, such as `'"web tier"'` or `'tag:tier="web tier"'`, is kept as
typed. Any other argument is quoted again: a `tag:`, `workspace:` or `uses:`
argument quotes only its value, so `tag:tier="web tier"` typed bare stays a
filter, and the rest become one phrase, so a stray `"` stays inside its own
argument. A single argument is taken as the whole query, unchanged, so
`swamp workflow search "web tier"` is two terms, where the old substring match
read it as one.

- Every free-text term must be a case-insensitive substring of the workflow's
  id, name, description or a tag value. Quotes keep words together, and a
  backslash escapes a quote inside them.
- `tag:k=v` and `tag:k` match a tag, ignoring case.
- `workspace:name` holds only in a repo registered under that name.
- `uses:x` holds when a step names `x` directly: a definition or nested
  workflow by name (ignoring case), or a type or a type above it, with
  `type:`'s normalization and prefix rule from behavior search.
- `type:` is free text, since a workflow has no type. A filter with an empty
  value is free text too.

`uses:` reads each step's static reference, one level deep, through
`workflowStepTargets`. A reference that holds an expression cannot be resolved
without running the workflow, so it is not recorded: the result sets
`dynamicReferences: true`, and the CLI notes that the workflow "uses references
decided at run time". Nested workflows are not followed, and a step that names
its definition by id is not found by `uses:<name>`.

Each result carries `tags`, `references` (`definitions`, `types` normalized,
`workflows`), `dynamicReferences`, and `workspace`, the repo's registered name
and never its folder. `workflowSearch` returns every workflow and the caller
filters with `filterWorkflowSearchItems`, since the picker widens its query as
the user types. Filtering a filtered list changes nothing, so the CLI's
`--server` path filters serve's reply again safely. An older serve's results
carry none of the new fields and read as empty, so a filter query against it
matches nothing; an older CLI against a newer serve filters the reply with the
old substring match. serve matches before access checks and paging, so `total`
counts matches, and refuses a query over 1024 characters, as `/mcp` does.

Implementation: `WorkflowQuery` in `src/domain/workflows/workflow_query.ts`,
`WorkflowSummary` in `workflow_summary.ts`, `matchWorkflow` in
`workflow_match.ts`. See
[cross-workspace workflow search](../enablers/cross-workspace-workflow-search.md)
for searching other workspaces.

### Workflow Triggers

A workflow can declare an optional `trigger` object holding trigger
configuration, so that `swamp serve` runs it automatically.

#### Schedule Trigger

A `schedule` trigger runs the workflow on a cron schedule:

```yaml
id: abc123
name: anime-downloader
trigger:
  schedule: "0 3,12 * * *"
jobs:
  # ... jobs run automatically at 3am and noon
```

**Scheduling:**

- Uses [croner](https://github.com/Hexagon/croner) grammar. Standard cron has 5
  fields (minute, hour, day-of-month, month, day-of-week). A 6-field expression
  puts **seconds first**. `@daily`-style nicknames and the `L` / `#` modifiers
  are accepted.
- Validated at parse time by building a croner `Cron`
  (`src/domain/workflows/workflow.ts`).
- Slots follow `trigger.timezone` (an IANA name, checked by
  `ScheduleTimeZoneSchema` in `src/domain/workflows/schedule_time_zone.ts`),
  else the host time zone. A zone belongs to the schedule it was written for:
  a serve.yaml override that sets `schedule` uses its own `timezone` or the
  host's, never the workflow's (`effectiveTimezone` in
  `src/domain/workflows/workflow_scheduler.ts`). The schedule state records the
  zone beside the expression, so changing either starts the watermark afresh.
  Across a DST fall-back croner's `nextRun`
  can return a time at or before its argument, so slot arithmetic goes through
  `nextSlotAfter` (`src/domain/workflows/cron_slots.ts`), which follows
  croner's own chain to the first slot strictly after the instant. Catch-up,
  the next run in the schedule listing, and the canonical fire time never
  return a slot at or before the instant they measure from.
- On `swamp serve` startup, every workflow with a schedule is registered.
- A filesystem watcher on the effective workflows directory reloads live: the
  repo's `workflows/` directory, or the managed config `workflows/` directory
  when `managedConfig` is on — the same directory the workflow loader reads.
  Adding, changing, or removing a schedule takes effect without a restart.
- Each scheduled fire calls the `executeWorkflow` callback injected into
  `ScheduledExecutionService` (`src/libswamp/workflows/scheduled_execution.ts`).
  Serve wires it to `executeWorkflowWithLocks` (`src/serve/deps.ts`), the same
  path as WebSocket `workflow.run` and webhooks, not the local CLI path.
- In an HA deployment, each fire is claimed once across instances through the
  `cronFireDedup` hook. A workflow fires single-flight per instance. The claim
  has a 5s deadline (`cronFireDedupTimeoutMs`); a claim that fails or times out
  runs the fire, accepting a rare double run over losing the slot.
- **Overlap prevention:** if a workflow is still running from the previous
  scheduled trigger, the next trigger is skipped with a warning.
- **Concurrency:** fires that are not skipped join one queue. Up to
  `--max-concurrent-scheduled-runs` (serve setting, default 1) run at once:
  different workflows run together, and a workflow never overlaps itself — a
  fire that arrives while the same workflow is still queued waits behind it.
  At the default, scheduled runs go one at a time in fire order. Each
  schedule's queue state (`queued`, `oldestQueuedAt`, `lastQueueDelayMs`) is
  reported in the health snapshot (`/api/v1/health`) and the dashboard.
- **Jitter:** `trigger.jitter` (whole seconds, 1 to 3600, needs `schedule`)
  holds each fired run in the queue for a uniform offset after its slot, so
  workflows on the same cron minute do not all start in the same second. The
  scheduler is untouched: it fires at the slot, the dedup claim and the
  watermark are taken at once, and only the queued entry waits
  (`drawJitter` and `heldUntil` in `scheduled_execution.ts`). The offset is
  drawn below the gap to the next slot, so a held run is always due before the
  next fire. A reload, a late timer or a host that slept behave exactly as
  without jitter, and a held run counts as queued, with `lastQueueDelayMs`
  counted from its release. A drain hands a held run to replay like any queued
  one, and a replayed run starts at once. Only on-time fires wait: manual, API
  and webhook runs and catch-up fires start at once. A serve.yaml override that
  replaces `schedule` keeps the workflow's jitter; overrides cannot set one.
- **Missed fires and catch-up:** see [Catch-up](#catch-up) below. By default
  serve does not fire a schedule it missed while it was down; it records the
  miss and waits for the next natural cron tick.
- `--no-schedule` on `swamp serve` turns off scheduled execution.

The `ScheduledExecutionService` lives in libswamp, so any consumer (serve, a
future daemon, or programmatic use) can reuse the same scheduling code.

#### Catch-up

Each scheduled workflow has a **schedule watermark**: the latest fire slot serve
settled, whatever happened to it (it ran, was skipped as paused or overlapping,
or was handed to replay during a drain). It lives in the control plane under
`schedule-states/<workflowId>` (`ScheduleState` in
`src/domain/workflows/schedule_state.ts`), so every instance sharing the
datastore sees one watermark. It only moves forward: each write re-reads the
record and never saves an older slot, and one process writes a workflow's
record one write at a time, folding the writes requested meanwhile into one, so
a fire waits for at most the write in flight and its own. Instances that may all
write (no v3 leadership) can still interleave a read and a save. A fire advances it as soon
as the cron-fire dedup claim succeeds, before the drain check, so a slot
recorded for replay is never also counted as missed.

When serve starts as the leader, after pending runs are replayed, and when a
follower is promoted, once its role is leader (`onLed` in
`src/serve/serve_leadership.ts`, after the grant config is applied),
`catchUpMissedFires` compares each schedule's slots against its stored
watermark. Serve starts the pass through `startCatchUp`, which runs it detached
and returns at once, so neither the boot heartbeat nor the leadership tick (and
with it the lease check) waits on a slow control plane; drain and stop abort the
pass and wait for it. Any slot strictly after the watermark and at or before now was
missed because serve was down. Serve records the latest one as the schedule's
`lastMissed` (`fireTime`, `count`, `reason: serve_down`, `caughtUp`) and emits
a `schedule_missed` event, audited as `workflow.schedule.missed`. A fire skipped
because the schedule was paused or the previous run was still going is recorded
as `lastMissed` with reason `paused` or `overlap`. Lost fires in a row with the
same reason add to `count` (capped like a serve-down count, with `saturated`);
the same slot reported twice counts once, a slot reported caught up stays
caught up when a later write reports it missed, and a fire of a slot clears a
report that it was missed. `lastMissed` is current state, not
history: the next fire of a later slot that starts a run clears it, and a cron
expression change drops it. The audit log keeps every miss. `lastMissed` appears
in `/api/v1/health`, the dashboard and `swamp workflow schedule list`.
`caughtUp` means the catch-up run was queued; like any scheduled run it is still
pause checked and authorized when it starts.

A trigger can opt in to catching up:

```yaml
trigger:
  schedule: "0 9 1 * *"
  catchUp:
    policy: latest # none (default) | latest
    maxDelay: 6h # required with latest; at most 31d
```

With `latest`, serve fires the most recent missed slot once, if it is at most
`maxDelay` old. It never replays a backlog. The catch-up fire goes through the
same path as a cron tick: pause check (evaluated at the missed slot), overlap
check, dedup claim, queue and authorization. The run carries the tags
`swamp.trigger.catchUp: "true"` and `swamp.trigger.scheduledFor: <slot>`, so a
workflow can read `run.tags` and decline. A catch-up adds at most one run on
top of any replayed fire.

When another instance holds the catch-up's fire claim, the slot is reported
missed (`caughtUp: false`) and the watermark advances to it, unless the record
read for that write is already at the slot or past it: a claimer that recorded
the slot settled it, and one that stopped, or failed to write, before recording
it left the slot claimed and unrecorded. A claimer's own write of the slot,
caught up or fired on time, clears a report stored before it. Without v3
leadership the claimer's read and save can still interleave with the report, so
a live claimer can be reported missed, and the `schedule_missed` audit entry
stays either way.

Every cron-fired run carries `swamp.trigger.scheduledFor: <slot>`, which, like
any run tag, is also copied onto the data the run writes. When a catch-up would
fire, the pass reads the latest slot at or before now recorded by a run the
scheduler itself started. When that slot is after the watermark, the slots
before it are reported missed and never caught up, only the slots after it go
through the catch-up policy, and the watermark advances to it in the same
write, so the next start does not read history for it again. A miss nothing will catch up
reads no run history and is reported from the watermark alone, so a slot whose
watermark write failed can be reported missed, though nothing runs. The lookup
walks the run index latest slot first and reads records only until one the
scheduler started for a slot at or before now is found; a run recorded for a
later slot, as after clock skew, is passed over. All schedules share one `RUN_HISTORY_TIMEOUT_MS`
budget per pass. Once it is spent, the remaining schedules fall back to the
watermark. The whole pass has one deadline, `CATCH_UP_TIMEOUT_MS` (60s), so a
catch-up never fires against a stale now. Each schedule's work races it; once it
is spent, the pass stops waiting, checks no further schedule and logs how many
it skipped. A skipped schedule is treated as one that fired during a pass: its
first fire afterwards records the slots between its watermark and that fire as
missed, and nothing is caught up; if it does not fire before serve stops, the
next start or promotion checks it. Work the pass stopped waiting for writes and
fires nothing after its next read, and a catch-up whose fire claim succeeds
after the deadline records the slot as missed (`caughtUp: false`), since the
slot is claimed. A claim that
succeeds during a drain still writes the watermark and records the run for
replay. Shutdown waits for abandoned work within its settle budget. A drain or
stop ends the pass: it aborts the history read and the state read in progress,
visits no further schedule, and a stopped service fires nothing. Any initiator can set a run tag,
so other runs are no evidence, and a recorded slot after now is ignored. A slot
that ran but whose watermark write failed is therefore not run again, and a
replayed run, which records no slot, settles nothing. The watermark also records
the cron expression it was measured on, and a different expression at startup
starts afresh. When this process already fired a slot before the pass, only the
slots before that one are recorded as missed and nothing is caught up, even when
that fire's state write failed.

Limits: a schedule with no watermark yet, such as on the first start after an
upgrade, has its watermark seeded at now and nothing is called missed. A pause
set and lifted entirely while serve was down leaves no record, so a slot in that
window is caught up. A schedule registered while serve runs, or whose cron
expression changes, has its watermark reset to now, so time spent unscheduled is
never reported as missed. A schedule's record outlives the schedule, so a
workflow unscheduled and scheduled again with the same expression while serve
was down is measured from its old watermark. Serve loads every schedule's state
for health in the background at startup, bounded by `SCHEDULE_STATE_TIMEOUT_MS`
for the listing and for each record, so a hung control plane never delays
binding the port; until it lands, health shows no `lastMissed`, and it never
replaces a state this process has read or written since. A follower's
health reports the
`lastMissed` it read at startup until it is promoted. Each fire reads and writes
the record before the run is queued, each step bounded by
`SCHEDULE_STATE_TIMEOUT_MS`.

#### Trigger Overrides

Extension-bundled workflows are read-only, so users cannot edit their YAML to
add or change a trigger. The `triggers` section in `.swamp/serve.yaml` holds
per-workflow overrides that survive extension updates. Manage them with the CLI
or by editing `serve.yaml` directly:

```bash
# Set a trigger override (replace semantics — writes the full entry)
swamp workflow trigger set @swamp/cve/researcher/scan --schedule "0 3 * * *" --input 'channel=#security'
swamp workflow trigger set daily-report --schedule "0 8 * * 1-5"

# Show the effective trigger (built-in merged with override)
swamp workflow trigger get @swamp/cve/researcher/scan

# Remove a trigger override
swamp workflow trigger remove daily-report
```

The same overrides in `serve.yaml`:

```yaml
# .swamp/serve.yaml
triggers:
  "@swamp/cve/researcher/scan":
    schedule: "0 3 * * *"
    inputs:
      channel: "#security"
  daily-report:
    schedule: "0 8 * * 1-5"
```

Each key is a workflow name, including scoped `@collective/name` patterns. An
override `schedule` **replaces** the workflow's built-in schedule
(`resolveSchedule` in `src/libswamp/workflows/scheduled_execution.ts`). An
override `inputs` map is deep-merged over the built-in `trigger.inputs` at fire
time. A workflow with no built-in trigger block gets one from the override.
An override `catchUp` replaces the workflow's built-in `trigger.catchUp`, and,
as on a workflow trigger, requires `schedule` in the same override. That also
keeps the file loadable by an older serve, which ignores `catchUp` but refuses
an override with neither `schedule` nor `inputs`.
`swamp workflow trigger set` requires `--schedule`, and sets `catchUp` with
`--catch-up <none|latest>` and `--catch-up-max-delay <duration>`
(`src/cli/commands/workflow_trigger_set.ts`). With `--server`, `--catch-up`
first checks that the leader's `server.version` lists the `schedule-catch-up`
capability (`SERVE_CAPABILITY_SCHEDULE_CATCH_UP`), since the leader saves the
override; a serve without it would save the
override without its catch-up, so the command refuses before sending anything
and tells the user to upgrade swamp serve. Unknown keys in an override entry
produce a warning and are ignored (`src/serve/serve_config.ts`).

**Overrides:**

- Applied when `ScheduledExecutionService` starts, in two phases. Every
  workflow with a schedule (built-in or override, resolved through
  `resolveSchedule`) is registered first, then the override map is walked for
  any remaining names. An inputs-only override on a workflow with no schedule
  from either source is logged and does nothing.
- The `handleScheduleChange` callback also reads the override map, so
  live-reloaded workflows respect overrides.
- Overrides for unknown workflow names are logged as warnings and skipped.
- Overrides are read at startup. Two paths apply changes to a running instance:
  1. `swamp workflow trigger set/remove --server` writes the config file serve
     was started with (`--config`, or `.swamp/serve.yaml`), then
     calls `updateTriggerOverrides` directly on the `ScheduledExecutionService`.
     No `--hot-reload` flag is needed
     (`src/serve/handlers/workflow_handlers.ts`).
  2. `swamp serve reload` (SIGHUP or WebSocket `serve.reload`) re-reads all
     overrides from that same file as part of a full reload. This requires
     `--hot-reload`.
- Works with both extension and local workflows. The main use case is extension
  workflows that cannot be edited directly.

**Precedence for schedule:** `serve.yaml override > workflow YAML trigger`

**Precedence for trigger inputs:** override inputs are deep-merged over the
workflow's built-in `trigger.inputs`. Override keys win; built-in keys missing
from the override fall through. The existing
`caller inputs > trigger.inputs > schema defaults` layering is unchanged.
Override inputs take the caller inputs slot, above built-in `trigger.inputs`.

#### Trigger Inputs

Scheduled and webhook runs have no `--input` flag. A `trigger.inputs` map
supplies baseline input values at fire time:

```yaml
trigger:
  schedule: "* * * * *"
  inputs:
    projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e"
jobs:
  # ... runs with projectId already populated
```

A workflow can then declare `required` inputs without misusing the input
schema's `default`, which would apply to every caller, not only trigger-fired
runs. `trigger.inputs` is a plain map of runtime values to inject. The
workflow's `inputs` block is different: it is the JSON-Schema description of
allowed inputs.

**Precedence:** the values merge like `--input` on
`swamp workflow run`, layered as `caller inputs > trigger.inputs > schema
defaults`. A scheduled run has no caller, so `trigger.inputs` is the baseline.
The merged inputs go through the same coercion, default-application, and
validation pipeline as every other run, so a `required` input satisfied only
by `trigger.inputs` validates.

`executeWorkflowWithLocks` (`src/serve/deps.ts`) layers in trigger inputs
through `workflow.baselineInputs` only for trigger-fired runs, those with a
`schedule` or `webhook` trigger source. A manual run never sees them: an ad-hoc
`workflow.run` request from `swamp workflow run --server` (trigger source
`api`), and a local `swamp workflow run`, which calls `workflowRun` directly
(`src/cli/commands/workflow_run.ts`), both get caller inputs over schema
defaults. The operator supplies inputs, so a manual run that needs a value
`trigger.inputs` would have supplied passes it with `--input`.

On a scheduled fire, a `trigger.inputs` expression that reads the clock and
nothing but `env` resolves at fire time (`resolvesOnScheduledFire`,
`src/domain/workflows/trigger_input_resolver.ts`), so
`since: "${{ (now() - duration('72h')).format('%F') }}"` gives each fire its own
rolling window, recorded as the run's input. Every other `trigger.inputs`
expression reaches a scheduled run as written, as it always has: a fire has no
payload and binds no vault. A resolved value is not the authored literal, so
input provenance treats it as data. A catch-up fire reads the clock when it
runs, not at the slot it makes up for.

#### Webhook Payload Extraction

For webhook runs, `trigger.inputs` values may be CEL expressions that read the
incoming request through the `webhook` namespace. This maps payload fields onto
named workflow inputs:

```yaml
trigger:
  inputs:
    identifier: "${{ webhook.body.data.issue.identifier }}"
    eventType: '${{ webhook.headers["x-linear-event"] }}'
inputs:
  type: object
  properties:
    identifier: { type: string }
  required: [identifier]
jobs:
  # ... runs with identifier populated from the webhook body
```

The `webhook` namespace exposes:

- `webhook.body`: the request body, parsed as JSON when the payload is valid
  JSON, otherwise the raw string.
- `webhook.headers`: request headers as a map of lowercased names to values. The
  active scheme's signature header and sensitive credential headers are removed.
  Redacted headers (`REDACTED_HEADERS` in `src/serve/webhook.ts`) include:
  - authentication: `authorization`, `proxy-authorization`, `cookie`,
    `set-cookie`, `x-api-key`, `x-auth-token`
  - provider signatures: `x-hub-signature`, `x-shopify-hmac-sha256`
  - proxy credentials: `x-amzn-oidc-accesstoken`, `x-amzn-oidc-data`,
    `x-goog-iap-jwt-assertion`, `cf-access-jwt-assertion`,
    `x-forwarded-client-cert`
  - any header ending in `-token` or `-secret`
- `webhook.route`: the matched webhook route (e.g. `/hooks/linear`).

Each endpoint picks its signature scheme on the `--webhook` flag:
`<route>:<workflow>:<secret>[:<scheme>[:<header>[:<prefix>]]]`. `scheme` is
`github` (the default, `X-Hub-Signature-256`), `jira` (`X-Hub-Signature`),
`linear`, `stripe`, `slack`, `generic`, or a webhook extension type
(`@collective/name`, e.g. `@swamp/telegram`). `generic` requires a header name
and accepts an optional value prefix. With no scheme the flag behaves as
before, so the secret may still contain colons: a scheme is recognized only
when the fourth field is a known scheme keyword or an extension type. An
extension may `transform` the body before it becomes `webhook.body`, but
`webhook.headers` is always the redacted map computed by core.

These expressions are evaluated against the verified payload at fire time,
before input validation, so a payload field can satisfy a `required` input.
A whole-value expression keeps the field's native type (object, number,
boolean); one inside a larger string is interpolated.

A valid signature proves who sent the request, not that its fields are safe:
a pull request title or branch name is set by whoever opens the pull request.
Every input a webhook supplies is data, so a `command/shell` step that splices
it into `run` receives it as one literal word through an environment variable,
never as shell syntax (see Shell Safety, Data in `run`, in
[expressions](../enablers/expressions.md#data-in-run)).

swamp's CEL has no `??` operator. Guard optional payload fields with the
`has()` macro and a ternary instead:

```yaml
trigger:
  inputs:
    identifier: >-
      ${{ has(webhook.body.data.issue) ?
        webhook.body.data.issue.identifier : webhook.body.data.identifier }}
```

A hard reference to a missing field (without a `has()` guard) raises an error
and the run does not start. The `webhook` namespace exists only inside
`trigger.inputs`. The rest of the workflow reads the extracted values as normal
inputs (`${{ inputs.identifier }}`).

**Security:** Sensitive headers are redacted before the payload is saved or
exposed to workflow expressions. Provider event headers (e.g.
`x-github-event`, `content-type`) are kept.

**Limits** (`src/serve/webhook.ts`): request bodies are capped at 10 MB and the
in-memory run queue at 100 entries. Every verification failure returns the
same `401`, so the response cannot be used as an oracle. Webhook endpoints can
also be declared in a `webhooks:` array in `.swamp/serve.yaml`
(`src/serve/serve_config.ts`), with secrets given as `@env=`, `@file=`, or
`@vault=` references. CLI `--webhook` flags replace the config-file entries
completely.

#### Signal Trigger

A workflow can declare that a signal for a key starts a run when no run of the
item is waiting for it:

```yaml
inputs:
  type: object
  properties:
    change: { type: string }
    approvedBy: { type: string }
  required: [change, approvedBy]
trigger:
  signal:
    key: change-approved
    scope: change
    inputs:
      approvedBy: ${{ signal.payload.approvedBy }}
```

- `key` is a literal wait key, under the rules a step's key follows.
- `scope` is optional and names a `type: string` input. A started run gets the
  signal's scope as that input, so `inputs` may not map it. A step that waits
  on the trigger key declares the same scope.
- `inputs` maps the signal through the `signal` namespace (`signal.key`,
  `signal.scope`, `signal.payload`), which exists only here. A payload that
  the mapping cannot read, or whose mapped inputs fail the inputs schema, is
  refused `invalid_payload` before any run exists.

In serve, a signal for the trigger key wakes the item's waiting run, is held for
the item's run when it is busy until that run waits on the key or ends, and
otherwise starts a run, answered `started`. One run per item: a scope value, or
the whole workflow when the trigger declares no scope. A signal held for a run
that ends without taking it starts the item's next run. The run's
`triggerSource` is `signal`; it is attributed to the sender and decided as
`service:signal-trigger`. The local `swamp workflow signal` never starts a run.
Upgrade every host and serve instance before a workflow declares
`trigger.signal`: an older swamp ignores it, and `workflow edit` there saves the
file without it. See
[signals](../enablers/signals.md#s2-a-signal-starts-a-workflow).

## Jobs

Each job has a name, a description, a series of steps, and a list of the jobs
it depends on, each with the condition that triggers this job. Each `dependsOn`
entry is `{ job, condition }`. The condition is `always`, `succeeded`,
`failed`, `completed`, `skipped`, or a boolean combination with `and` / `or` /
`not` (`src/domain/workflows/trigger_condition.ts`,
`src/domain/workflows/job.ts`). For example, job C can depend on jobs A and B
and run only if either failed.

### Fan-out Jobs (`fanOut`)

A fan-out job runs once per matching worker, as a lane pinned to that worker
(swamp-club#4379, swamp-club#4506). It fans one job out across the hosts that
run `swamp worker`: push a config file to every web host, rotate a certificate
on every edge proxy, or stage a package update across a fleet, stopping on
failures and asking a person before it goes wide. Planning, pinning and dispatch
eligibility are in "Fan-out jobs and lanes" in
`design/enablers/remote-execution.md`; this section holds the job field, the
lanes in the run record, and resume.

| Goal                                          | Use                                     |
| --------------------------------------------- | --------------------------------------- |
| Run steps on one matching worker              | placement (`labels`, `target`) on a job |
| Run a job on every matching worker            | `fanOut` on the job                     |
| Loop over data (environments, regions, files) | `forEach` on a step                     |
| Stage hosts, stop on failures, ask a person   | `fanOut` with `rollout`                 |

`forEach` over a list of workers is not a substitute: its instances spread
across whichever matching workers are free. `fanOut` plans the hosts once, waits
for the offline ones, and a resume keeps the hosts that passed.

A fan-out job needs serve's worker pool, so it runs only through `swamp serve`
(`--server`). The checks in `src/domain/workflows/fan_out_job.ts` run at run
start, before any run record exists, so CLI, serve, schedule, webhook and nested
runs all hit them, and again on the cached workflow a `--last-evaluated` run
swaps in:

- `refuseFanOutRun` refuses a run with no registered pool (a local run): "fanOut
  needs the worker pool of swamp serve; run it with --server".
- `resume` and `recover` run the same check before they touch the record, so a
  resume without serve is refused before a fan-out job it has yet to reach would
  plan.

#### Glossary

These terms mean the same thing here, in `design/enablers/remote-execution.md`,
in events and in `workflow history get`.

| Term             | Meaning                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plan**         | The `fanOutPlan` a job run records once, at job start: its members, batches and budget. A resume reuses it and never re-plans.                                            |
| **Member**       | A worker the job's selector matched when the plan was made, whatever its state.                                                                                           |
| **Disposition**  | What the plan does with a member: `dispatch`, `waiting`, `skipped`, `failed` or `excluded` ("Membership and dispositions").                                               |
| **Lane**         | The job's steps for one `dispatch` or `waiting` member, pinned to that worker. Its step records are named `step[worker]`.                                                 |
| **Batch**        | A group of lanes a rollout starts together. A batch starts only once every lane of the batches before it has settled. The first batch is the canary.                      |
| **Error budget** | `maxFailures`: how many lanes may fail before no further lane starts. Fixed when the plan is made.                                                                        |
| **Held**         | A lane that never started because the budget was spent or a gate was rejected. Its steps are skipped as `job_skipped` and marked `settledByAbort`, so a resume runs them. |
| **Halt**         | The point where a spent budget stops the rollout. Recorded once in `fanOutHalts` with the failed and held lanes.                                                          |
| **Gate**         | A `plan` or `canary` approval the job asks for itself (`rollout.approve`), recorded as an approval step named `job[approve-plan]` or `job[approve-canary]`.               |

#### The field and its validation

`fanOut` takes the short form `all` or an object parsed by `FanOutPolicySchema`
(`src/domain/remote/fan_out.ts`): `offline` (`wait` | `skip` | `fail`, default
`wait`), `minWorkers` (default 1, never 0), an optional `jitter` and an
optional `rollout` (`batches`, `maxFailures`, `approve`, `approveTimeout`).
`all` is stored as written and means the defaults. `jitter` sits beside
`rollout`, not inside it, so a fan-out with no rollout gets it too
("Lane start jitter").

```yaml
jobs:
  - name: patch
    labels: { role: web } # the selector
    queueTimeout: 600 # how long a lane step waits for its worker
    fanOut:
      offline: wait
      minWorkers: 2
      rollout:
        batches: [1, "25%", "100%"]
        maxFailures: 1
        approve: [plan, canary]
        approveTimeout: 3600
    steps: ...
```

The selector is the job's placement after inheritance: `labels` and `platform`
merged from the workflow and the job. `fanOut` itself is job-level only. It is
not a placement field and does not inherit, and the workflow and step schemas
reject it as an unknown key. Label values may be expressions that resolve at run
time; any label present counts as a selector at validation.

The workflow schema refuses these, each with a one-line message, so every load
path and `workflow validate` report them:

- `fanOut` with a job-level `target` (a target names one worker).
- No `labels` or `platform` in effect. An explicit `labels: {}` with no platform
  counts as none. To reach every worker, give them a label and select it.
- A label or `platform` that is, or resolves to, the empty string. A single
  step drops such a value, but a fan-out would then reach every worker the rest
  of the selector matches, so it is refused instead; the evaluated workflow is
  checked at run start, before anything is planned.
- A step that sets `target`, `labels` or `platform` (a lane runs on one worker).
  A step's `queueTimeout` is allowed.
- `affinity: true` on the job. Lanes already stay on their workers. Workflow
  `affinity: true` is refused too, unless the fan-out job opts out with
  `affinity: false`: the runtime does not pin a job that opts out.
- `forEach` on a step.
- A task naming one definition (`behavior:` / `model:` by name or id, or
  `modelIdOrName`), since every lane would share it. Use `behaviorType` +
  `behaviorName` so each worker gets its own instance. `assert` steps are fine.
- `workflow`, `manual_approval` and `wait_for_signal` steps. A fan-out job asks
  for approval through `rollout.approve` instead ("Approval gates").
- `approve: [canary]` with a single batch (a canary needs a batch after it),
  `approveTimeout` without `approve`, an `approve` value other than `plan` or
  `canary` or listed twice, and an authored step named like one of the job's
  gates.

A fan-out workflow may hold `manual_approval`, `wait_for_signal` and nested
`workflow` steps in other jobs; only the fan-out job itself refuses them.

#### Membership and dispositions

At job start the execution service reads the pool through the registered
`WorkerPoolReader` and plans with `planFanOut`
(`src/domain/remote/scheduler.ts`). Every worker the selector matches is a
member, in name order, and gets one disposition:

- `dispatch`: connected and eligible. It gets a lane.
- `waiting`: not ready, under `offline: wait`. It gets a lane, which waits for
  the worker ("The offline policy and `minWorkers`").
- `skipped`: not ready, under `offline: skip`. No lane, and the job does not
  fail for it.
- `failed`: not ready, under `offline: fail`. No lane. The other lanes still
  run, and the job fails when they finish.
- `excluded`: draining, or unverified with a failed probe (or none coming),
  whatever its connection. No lane, and the job does not fail for it.

A member is not ready when it is not connected (reason `disconnected`), or when
it is connected and unverified with its verify-on-enroll probe still running or
owed (reason `unverified`), such as a worker that reconnected just before the
plan. One whose probe is pending but whose connection has dropped reads as
`disconnected`. The
second case follows the offline policy too, so under `offline: fail` a job fails
for a worker that is only mid-probe. A waiting lane on such a worker waits for
the probe, runs once it passes, and fails `worker_ineligible` if it fails.

The job succeeds only if every lane does and no member failed at plan time.
Plan-time `failed`, `skipped` and `excluded` members never count toward the
error budget. The plan is the membership for the life of the run: a worker that
enrolls later is never added, and one that leaves keeps its lane.

#### Lanes, `self.worker` and per-worker instances

The execution service records the plan, replaces the job's authored step records
with one record per lane step, and saves the run before any lane starts. A lane
step is named `step[worker]`, for example `apply[web-01]`, and is an ordinary
step of the job with no forEach template, so the step-start journal, interrupt
marking, the run-record judge and history see it like any step.
`fan_out_lanes.ts` refuses a plan whose lane names would collide (step and
worker names may both hold brackets).

- Each lane walks the job's step DAG on its own, level by level; a lane never
  waits on another lane's level. `job.concurrency`, then `workflow.concurrency`,
  capped by `SWAMP_MAX_CONCURRENT_STEPS`, limits the lanes in flight, and
  `SWAMP_MAX_CONCURRENT_STEPS` is also one ceiling on the steps in flight across
  all lanes.
- A lane's `dependsOn` conditions, guards and cleanup rules read only that
  lane's steps (`JobRun.laneView`). `self.worker` (`name`, `labels`, `platform`,
  `arch`) is in scope for every step's guard, inputs and global arguments, and
  `steps.<name>` inside a lane reads that lane's step. A later job cannot read a
  fan-out job's step outputs through `steps.<name>`, since there is no single
  value across lanes; it reads lane results through data.
- Every behavior step dispatches to the lane's worker. `behaviorName` gets a
  `-<worker>` suffix (`nginx-config` becomes `nginx-config-web-01`) unless its
  authored text is built from `self.worker.name`, the one field unique per lane,
  so locks and data are per host. A name built from `self.worker.platform` or a
  label still gets the suffix. A plan in which two workers would run different
  behaviors as the same instance (behavior `host` on worker `a-b` and `host-a`
  on worker `b`) is refused, and nothing is sent; a name that is an expression
  is not known until the step runs, so only literal names are checked.
- Assert steps evaluate on the orchestrator against what the lane's host steps
  wrote. A per-host check is an `assert` step inside the lane.
- A lane fails when one of its steps fails without `allowFailure`. Cancelling a
  run starts no new lane. A lane not yet started is settled and sends nothing. A
  started lane settles as a plain job does: its running step fails as stopped by
  the abort, its cleanup steps (those `runsAfterFailure` allows) still run under
  the cleanup grace signal, and the rest are settled.
- A nested workflow holding a fan-out job runs its lanes like a top-level run,
  since the pool reader is module-level and reaches the child's execution
  service. A `workflow` step inside a fan-out job stays refused.

#### The offline policy and `minWorkers`

`offline` decides what a plan does with a matching worker that is not ready
when the job starts: not connected, or still being verified (the `waiting`,
`skipped` and `failed` dispositions above). Under `offline: wait`, a waiting
lane's steps queue on their worker and fail at the queue timeout if it never
becomes ready; the run sends a `job_fanout_waiting` event per waiting member,
with its reason (`disconnected` or `unverified`) and the job's `queueTimeout`,
or serve's (`WorkerPoolReader.queueTimeoutMs`).

`minWorkers` counts planned lanes, the `dispatch` and `waiting` members. With
fewer than `minWorkers` (an empty match included, since the minimum is 1), the
plan is refused: the job's authored steps fail with a message naming the
selector and the count, and nothing is dispatched.

The policy is applied again when a resumed lane's worker is not connected:
`offline: wait` waits, and `skip` or `fail` fails that lane at once ("Resume,
retry, `--from` and recover").

#### Rollouts

A plan with more than one batch, or with a failure budget, runs its lanes
through `runRolloutLanes` (`fan_out_rollout.ts`), batches from `planBatches`. A
plan with one batch and no budget runs every lane at once, as a job without
`rollout` does.

- Batches settle. A batch starts only when every lane of the batches before it
  has finished, succeeded or failed, its assertions included. Inside a batch the
  job's `concurrency` caps lanes in flight, and `SWAMP_MAX_CONCURRENT_STEPS`
  stays the one host ceiling. Lanes are ordered as `planBatches` orders them:
  connected hosts by name, then waiting hosts last, so the canary is a host that
  is up. Batch percentages round up, and the last batch is `100%`. There is no
  bake time between batches; `approve: [canary]` pauses for a decision after the
  first ("Approval gates").
- The budget is a fixed number made at plan time: `maxFailures` as a count, or a
  percentage of `plannedLanes` rounded down (`resolveMaxFailures`). It is not a
  live rate, and without `maxFailures` there is no budget. A resumed attempt of
  2 lanes out of 100 under `maxFailures: 10%` still allows 10.
- A lane counts as failed when it fails as a lane does (an unallowed failed
  step, a failed assertion, a `queueTimeout`, `worker_ineligible`). Members
  excluded, skipped or failed at plan time never had a lane and never count.
- `nextBatch` (`rollout.ts`) is the one place the budget is decided, and the
  driver consults it before every lane start, not once per batch. A lane's
  outcome is read when its stream ends. Once failed lanes exceed `maxFailures`,
  no lane starts, even in the middle of a batch; lanes already running finish,
  so a patch is never cut off halfway.
- Every lane that never started is held. `JobRun.haltFanOut` skips its pending
  steps as `job_skipped` and marks them `settledByAbort`, records the halt in
  `fanOutHalts`, and fails the job, all in one call, so no save in between can
  hold half a halt. The skip reason enum cannot grow without older binaries
  refusing the record, which is why held lanes reuse `job_skipped`; the halt
  record and the events carry the meaning. Downstream jobs that need `succeeded`
  are skipped. A budget spent by the last lanes, with nothing left to hold,
  fails the job without a halt. A cancel holds no lanes: it settles them as
  above.
- A resume continues the rollout with a fresh budget: only failures in the
  resumed attempt count. `resumeRollout` runs the lanes the last halt failed
  first, as one batch, then the other re-run lanes in the frozen plan's batches.
  A batch's membership is read from the plan, never stored twice. Held lanes are
  reopened through `settledByAbort`, so a `--from` aimed at a later job still
  runs a fan-out job's held lanes, as it does work an abort settled. Without a
  halt record (an older swamp dropped it on save, or the run was interrupted and
  recovered) the re-run lanes walk the frozen batches in plan order.

#### Lane start jitter

`fanOut.jitter` (whole seconds, 1 to 3600, `JitterSecondsSchema` in
`src/domain/start_jitter.ts`) spreads the lanes' first dispatches, so a large
fan-out does not hit serve, and the workers' bundle fetches, in the same second.
Each lane draws its own uniform offset under the window and waits until its
batch's start plus that offset before its first step (`delayedLane` in
`execution_service.ts`). One wrapper covers every path: a plain fan-out (its
batch starts with the job), each rollout batch (it starts when
`job_fanout_batch_started` is sent) and the lanes a resume re-runs. Kept lanes
never wait.

- The wait is inside the lane's concurrency slot, but it counts from the batch's
  start, not the lane's: a lane that only gets a slot after its offset has
  passed starts at once. Waves under `concurrency` are not jittered again, and a
  batch is spread over at most one window.
- A rollout batch still waits for every lane of the batch before it, so the
  rollout as a whole takes up to one window longer per batch. For `nextBatch` a
  waiting lane is running, as it would be after its first dispatch.
- Each delayed lane sends `job_fanout_lane_delayed` (`worker`, `delayMs`), so
  the run says why a lane has not dispatched. A lane whose offset has already
  passed sends nothing.
- A cancel or a handover ends the wait at once and the lane yields nothing: its
  steps stay pending, the cancel settles them as it does any unstarted lane, and
  a parked run's next host re-runs them with a fresh offset.

#### Approval gates

`rollout.approve` lists `plan`, `canary` or both, and `approveTimeout` gives
their timeout in seconds, as a `manual_approval` step's `timeout` does. Each
gate is an ordinary approval step record in the fan-out job, named in the lane
form: `patch[approve-plan]` and `patch[approve-canary]` for job `patch`
(`fanOutGateName` in `src/domain/remote/fan_out.ts`). `fan_out_gates.ts` holds
the rest.

zsh treats `[...]` on a command line as a glob and fails with "no matches
found", so quote a gate name passed to `workflow approve` or `workflow reject`:

```bash
swamp workflow approve patch-web 'patch[approve-plan]'
swamp workflow reject patch-web 'patch[approve-canary]' --reason 'canary failed'
```

- The gate records are written pending with the plan, in the same save
  (`JobRun.expandLanes`). A plan whose lane worker is named `approve-plan` or
  `approve-canary` while that gate is planned is refused, since the lane would
  share the gate's name. A canary gate is written only when the frozen plan has
  more than one batch: a small fleet can plan into one batch even when the
  rollout lists two. `job_fanout_planned` names the gates the plan holds
  (`approve`). Gates are read from the run, never from the definition, so an
  edit to `approve` after a run planned changes nothing for that run. A record
  is a gate only when it is not a lane record of the plan
  (`fanOutGateRecordOf`): without `approve`, step `patch` on a worker named
  `approve-plan` is a lane. The timeout is read when a gate opens, as a
  `manual_approval` step's is, and then kept on the gate record.
- The plan gate opens once the plan is saved and `job_fanout_planned` is sent,
  before any `job_fanout_waiting` event and before any lane starts, on either
  lane path. The canary gate opens through the lane driver's `held` hook: once
  `nextBatch` would start the first lane outside frozen batch 0, every batch-0
  lane has settled, and the budget still allows it. A canary that spends the
  budget halts as above and the gate never opens; the halt holds the gate record
  with the lanes (`job_skipped`, `settledByAbort`). A rollout that ends without
  reaching its canary gate, because every later lane failed before it started,
  holds the gate record the same way (`JobRun.holdUnreachedFanOutGates`) with no
  `fanOutHalts` entry, so no finished job keeps a pending gate and a retry asks
  it again. While the canary gate is undecided, a retry puts only canary lanes
  the last halt failed ahead of the rest, so the canary always runs before its
  gate opens; a canary lane that never ran reads as `not_run` in the approver's
  view.
- A gate opens as `manual_approval` does: `waiting_approval`, an
  `approval_requested` event, and the run suspends. Its `approvalPrompt` is a
  fixed line naming the gate and the job. The approver's view is built from the
  run record whenever it is shown (`fanOutGatePrompt`), never stored: the plan
  gate shows the selector, every member with its disposition, reason and batch,
  the batches and the budget; the canary gate shows each canary lane's result
  with its failed steps and failed assertions, the budget used and allowed, and
  the lanes the next batch starts. `approval_requested`, `suspended`, the JSON
  `approvalRequired` field and `workflow approvals` rows carry it as
  `fanOutGate`; log mode prints it under the prompt, and escapes each line of
  it, so a step error holding a line break cannot add a line.
- Approve, the grants that allow it, `approveRequiresExplicitGrant`,
  `autoResume` and timeouts are those of any gate. The continuation runs on the
  stored plan as any resume does: `job_fanout_planned` carries `resumed` with
  every lane re-run, and `resumedLaneVerdict` judges each lane, so under
  `offline: skip` or `fail` a host that left during the wait fails at once. An
  approved gate is not asked again, including on a resume after a later halt; a
  retry with `--from` that resets every lane record of the job asks it again. A
  canary that failed within the budget before its gate was approved stays
  counted: the continuation seeds the budget with failed kept lanes, and a halt
  names them among its failed lanes.
- Reject calls `JobRun.rejectFanOutGate`: the decision, the failed gate, every
  lane with a step still to run held (`job_skipped`, `settledByAbort`) and the
  failed job, in one call. No `fanOutHalts` entry is written: that entry only
  orders a resume, and a retry of a rejected gate is refused as a rejected
  `manual_approval` is. No run executes at a rejection, so no
  `job_fanout_halted` event is sent; the reject reply carries `fanOutHeld` (job,
  held lanes, reason `rejected`). Downstream `succeeded` jobs are skipped.
- A timed-out gate is an expired gate as for `manual_approval`: approve and
  reject are refused, no lane starts, and the run can only be cancelled.

#### Resume, retry, `--from` and recover

A resumed fan-out job runs on its stored plan: `runFanOutJob` skips planning,
takes its lanes from the plan's batches and its members from the plan, and never
adds a worker that enrolled since.

- `--from` takes the authored step name, never a lane record:
  `swamp workflow resume patch-web --run <run-id> --from apply`, not
  `apply[web-01]`, which names no step of the workflow.
- Retry and `--from` map a lane record `step[worker]` to its authored step
  through the plan's lanes (`selectRetryTemplates`, `planFailedRunResume`). In
  the job they enter, a lane whose every step finished without an unallowed
  failure keeps its state and outputs and is never dispatched again
  (`laneSucceeded`); `--from` resets the step and its lane-local dependents only
  in the other lanes. To re-run a passed lane, start a new run. A downstream
  fan-out job that already ran is reset across every lane on its stored plan, as
  a downstream plain job re-runs every step.
- A lane binds `self.worker` from the live pool, or from the snapshot when its
  worker has left the pool. Dispatch still pins it by worker name, so a
  restarted process with a new instance UUID is the planned member, and an
  absent or disconnected worker waits up to the queue timeout. Under
  `offline: skip` or `offline: fail`, a resumed lane whose worker is not
  connected fails at once and sends nothing (`resumedLaneVerdict`); a planned
  lane is never silently skipped.
- Recover keeps the interrupt rules unchanged: they touch only pending steps, so
  a finished lane keeps its result and an in-flight lane is unknown until
  recovery resets it.
- The structure checks (`planFailedRunResume`, `checkSuspendedRunResume`, and
  `refuseFanOutRecover` before recover touches the record) refuse, leaving the
  record unchanged: a job whose run holds a plan but whose workflow dropped
  `fanOut`; a fan-out job that started without a plan (`fanOutPlanMissing`: its
  plan was refused when the run reached it, `fanOut` was added after it started,
  or an older swamp dropped the plan when it saved the run); a selector that
  differs from the snapshot; and a plan with no snapshot selector, from the
  release that shipped lanes, since an edited selector cannot be ruled out.
- A retry of a fan-out job that failed because a member was not connected at
  plan time (`offline: fail`) is refused: that member has no lane and a retry
  never adds one.

#### Output and history

`runFanOutJob` emits `job_fanout_planned` once the plan is recorded and again on
every resume (selector, offline policy, `minWorkers`, `plannedLanes`, every
member's worker name with its disposition and reason, and on a resume the lanes
re-run and kept), a `job_fanout_waiting` per waiting member or resumed lane
whose worker is not connected, or is connected and still being verified (with
that reason and the job's queue timeout, or serve's through
`WorkerPoolReader.queueTimeoutMs`), and `job_fanout_summary` before
`job_completed`. A rollout also emits `job_fanout_batch_started` as each of the
attempt's batches starts (its index, the batch count and its lanes) and
`job_fanout_halted` on a halt (the failed lanes, the budget and the held lanes).
Its `job_fanout_planned` carries the frozen `batches` and `maxFailures`, and on
a resume `resumed.held` names the re-run lanes the last halt held. Its
`job_fanout_summary` carries `held` and, with a budget,
`budget: { used, allowed }`. A job without `rollout` sends none of these.
Instance UUIDs stay in the record. The log renderer prints them in the job's
column; JSON mode writes one stderr record each. Serve sends these kinds only to
a subscriber that lists them in `eventKinds` on `workflow.run`,
`workflow.resume` or `run.attach` (`withheldEventKinds`, applied per subscriber
as events leave the shared buffer), since a released client has no handler for
them; the CLI lists them.

`workflow history get` and serve's `workflow.history.get` add `fanOut` to each
job that holds a plan. `fanOutJobView` (`src/domain/workflows/fan_out_view.ts`)
builds it from the record on every read, as `fanOutGatePrompt` builds the gate
prompt, and nothing is stored. It holds the selector, the batches, the budget
allowed and used, every member with its disposition, batch and lane result
(failing steps and assertion messages masked), each recorded halt, a gate
rejection as a final halt, each gate with its `ApprovalView` or `expired` past
its `approveTimeout`, and the latest resume's re-run and kept lanes. The record
keeps only the latest `resumedAt`, so earlier resumes are not shown. `offline`
and `minWorkers` are not in the record: they come from the run's evaluated
workflow and are left out when it is gone, never read from the current
definition. Instance UUIDs stay out. A run with no fan-out job renders as
before.

#### Run-record fields and what the judge freezes

A job run may hold a `fanOutPlan` section, which `JobRun.recordFanOutPlan`
writes once, and beside it a `fanOutSnapshot`: the selector as authored (labels
and platform merged from the definition, not the evaluated run) and each lane
worker's `self.worker` scope at plan time. The snapshot sits outside the plan,
so older readers of the plan are unchanged. A run planned before snapshots were
recorded keeps having none.

```yaml
fanOutPlan:
  members: # every member planFanOut considered
    - { worker: host-a, instanceUuid: …, disposition: dispatch, batch: 0 }
    - {
        worker: host-b,
        instanceUuid: …,
        disposition: waiting,
        reason: disconnected,
        batch: 1,
      }
    - {
        worker: host-c,
        instanceUuid: …,
        disposition: excluded,
        reason: draining,
      }
  plannedLanes: 2
  maxFailures: 0 # resolved; null means no budget
  batches: [[host-a], [host-b]] # from planBatches
  lanes: # one per member with a lane, in batch order
    - name: "patch[host-a]" # job[worker]
      worker: host-a
      instanceUuid: …
      steps: [] # always empty: lane steps are the job's own steps
fanOutHalts: # beside the plan; one per attempt a failure budget halted
  - { batch: 1, maxFailures: 0, failed: [host-a], held: [host-b] }
```

Lane steps are ordinary steps of the job, so the v3 run-record judge
(`judgeRunRecord` in `src/domain/datastore_v3/content_bindings.ts`) checks their
outputs and data like any step. It also freezes the fan-out fields:

- **Plan.** A run's first record holds none. A plan may be added only while
  every step of its job is pending, its lanes carry no steps of their own, and
  once present it never changes and its job is never dropped.
- **Snapshot.** Written only in the record that first writes the plan, never
  changed or dropped after, and never held without a plan.
- **Halts** (`fanOutHaltRefusal`). An entry is appended once, in the record
  where its job turns failed, and never changed or dropped after. The entry must
  carry the plan's budget and more failed lanes than it, a batch the plan holds,
  and only lanes of the plan. A held lane must hold a step skipped as
  `settledByAbort` and no step that is pending, running, waiting, unknown or a
  failure that counts; steps a resumed lane finished before (succeeded, skipped,
  or failed under `allowFailure`) stay. Every failed lane must read as failed in
  that same record. The entry's `batch` is the first frozen batch that holds a
  held lane. A resume orders lanes by the entry, so a forwarded record cannot
  reorder one.
- **Gates** (`fanOutGateRefusal`). Gate records are accepted only in the record
  that adds the plan, pending, and never removed. A gate may move to
  `waiting_approval` only with its fixed prompt line, a plan gate only while
  every lane step is pending, and a canary gate only once every batch-0 lane has
  settled and no later lane has started. No lane step leaves pending past an
  undecided plan gate, and no lane outside batch 0 past an undecided canary
  gate, except to be held, cancelled, or failed before it started (a lane
  `resumedLaneVerdict` fails carries no `startedAt`).

A binary from before fan-out lanes reads an unknown job-run key and drops it on
its next save, so a run that an older swamp resumes, cancels or approves loses
its plan and snapshot; the resume refusals above catch it. An older swamp
reading a workflow file with `fanOut` refuses the key as unknown, rather than
running the job as a plain job.

#### Environment sent to every host

A dispatch ships serve's environment, minus the denylist, to the worker that
runs the step ("The execution environment" in
`design/enablers/remote-execution.md`). A fan-out sends it to every matching
host, cloud credentials included. Set serve's `dispatch-env-allow` before
fanning out, so only the listed names ship and each host otherwise keeps its own
identity. The allowlist is serve-wide: a hosted workspace sets its own in its
`serve.yaml`, and no allowlist is scoped per label or per token.

#### Fan-out and serve workspaces

A hosted workspace ("A hosted workspace" in
`design/surfaces/serve-workspaces.md`) is its own serve with its own worker
pool, so:

- A fan-out job reaches only its own workspace's workers.
- Its workers connect to `<host>/w/<name>`, with a token that workspace minted.
- A machine that runs workers for two workspaces runs two workers, each with its
  own token and `--cache-dir`. `worker daemon enable` installs one system unit
  and one `--user` unit at most, so a third worker on the same machine runs
  `swamp worker connect` under the operator's own supervisor.
- Workspaces share no pool, and a workspace runs on one host.

#### Running jobs that restart hosts

A step that reboots its host, or restarts the worker, takes the worker down
under the lane:

- The step schedules the restart and returns (`shutdown -r +1`, a delayed
  `systemctl restart`). A worker lost mid-dispatch after its step wrote data
  fails that step, and the lane with it.
- The worker runs as a daemon with a stable `--cache-dir`, so it re-enrolls as
  the same machine and keeps its place in the plan.
- The job's `queueTimeout` covers the restart: the lane's next step queues on
  its worker until it reconnects, and fails at the timeout.
- A later step in the lane asserts the post-restart state, so a host that came
  back wrong fails its lane.

#### Known limits

- No bake time between batches. `approve: [canary]` is the pause.
- The error budget is fixed at plan time, not a live failure rate.
- A resume never re-plans: a worker that enrolled since is not added, and a
  member that failed at plan time under `offline: fail` cannot be retried.
- A passed lane re-runs only in a new run.
- `workflow`, `manual_approval` and `wait_for_signal` steps are refused inside
  the fan-out job.
- `workflow history get` shows only the latest resume.
- `dispatch-env-allow` is serve-wide, not per label or per token.
- A fan-out job reaches one workspace's pool.
- A swamp from before fan-out lanes drops the plan when it saves the run, and
  refuses a workflow file holding `fanOut`.

## Steps

Each step has a name, a description, and a task: a method to run or a
nested workflow to invoke. Steps use the same dependency logic as jobs.

A nested workflow step runs its child as a run of its own. The child is looked
up by name or ID when the step runs (`lookupWorkflow`), so it runs the current
definition; nothing pins a version. It inherits the parent's `initiatedBy` and
triggering principal, records a `parentRun` link, and its `vaults:` list is
intersected with the parent's. When the child succeeds, gated or not, the
step's outputs are the outputs of the child's succeeded method steps keyed by
child step name (`StepOutputResolver.resolveChildOutputs`); a workflow the
child calls is not followed. A child that suspends suspends its parent (see
"Gates inside a nested workflow"). Serve authorizes only the parent's `run`
(see "Workflow execution context" in `design/enablers/access-control.md`).

**Placement of a nested run (swamp-club#4766).** A child runs where the step
that calls it would run, so a workflow does the same thing on a local swamp, on
serve and on serve with workers. The calling step's effective placement
(workflow, job and step fields merged, plus anything its own run inherited) is
resolved in the caller's expression context, so `forEach` items and the
caller's inputs work, and is handed to the child with the caller's affinity
key, when it has one (`callerPlacement` in `execution_service.ts`). The child
records it as `inheritedPlacement` on its run record, so a child resumed or
retried on its own is placed as it first was, and its grandchildren inherit
the same way. The run output names the step it came from.

- The caller decides per call: `target`, `labels` and `platform` on a
  `workflow` step place that child. `placement: own` on the step hands nothing
  down, which runs an unplaced child on the orchestrator as before. `placement`
  is refused on any other step, and `own` is refused beside `target`, `labels`
  or `platform` on the same step.
- A child that sets `target`, `labels` or `platform` at any level (workflow,
  job or step, `labels: {}` or an empty-string `target` or `platform`
  included) is placed only by its own fields for that step, and drops the
  inherited pin. Merging field by field would let an inherited `target`
  outrank the labels the child chose. `labels: {}` is how a child keeps itself
  on the orchestrator under a placed caller. A child's job with
  `affinity: false` also drops the inherited pin.
- A calling step whose `target`, `platform` and labels all resolve to the empty
  string hands down no placement: the child is placed as an unplaced caller's
  would be.
- The inherited pin belongs to the caller: the child never releases it, and
  it ends with the caller's job or run. A child resumed after the pin is gone
  binds a new group, as any unbound affinity group does.
- A child that moves to a worker has its vault secrets loaded and the
  environment snapshot shipped to that worker with each dispatch, like any
  placed step. Placement itself never carries a secret: a vault expression in
  a call step's placement is refused at the call site.
- An older swamp that rewrites a child's run record drops
  `inheritedPlacement`, and a later resume of that child runs it unplaced.
- A fan-out job in a child plans from the child's own selector, never from
  inherited labels; a `workflow` step inside a fan-out job stays refused.

When a step calls a method that is not a read or list kind (`get`, `read`,
`describe`, `show`, `list`, `search`, `find`, or a declared `kind: "read"` or
`"list"`), the behavior's pre-flight checks run first, unless the step is placed
on a worker, which skips them. If any check fails, the step fails
without running the method. Set `allowFailure: true` on the step to let the
workflow continue past a pre-flight failure.

## Allow Failure

A step marked `allowFailure: true` can fail without failing the job or
workflow. This helps test or diagnostic workflows where some steps may fail for
external reasons (e.g., billing plan limitations).

When such a step fails:

- The step is recorded as failed with its error message.
- The failure is not propagated to the job, so the job can still succeed.
- The step run is flagged with `allowedFailure: true` in the run output.
- Trigger conditions behave normally: `succeeded` evaluates to `false` (the
  step did fail), and `failed` and `completed` evaluate to `true`.
- Downstream steps with `dependsOn: succeeded` skip; those with
  `dependsOn: completed` fire.

```yaml
steps:
  - name: optional-check
    allowFailure: true
    task:
      type: model_method
      modelIdOrName: checker
      methodName: validate
  - name: always-runs
    dependsOn:
      - step: optional-check
        condition:
          type: completed
    task:
      type: model_method
      modelIdOrName: runner
      methodName: execute
```

## Guard (Idempotent Step Execution)

A step can declare a `guard`, a CEL expression evaluated before the step runs.
A truthy guard skips the step (already done). A falsy or absent guard lets it
run normally. A guard is a skip condition, not a run condition: the inverse of
a GitHub Actions `if:`, and of an `assert`, which passes on the same truthy
value.

Guard is the workflow-level primitive for idempotent steps. It makes resume,
re-run, and cron scheduling safe without re-running completed steps.

### Evaluation order

1. Dependency conditions are checked (`dependsOn`)
2. Expression context is built (including `self.*` for forEach steps)
3. Guard expression is evaluated via `celEvaluator.evaluateAsync()`
4. If truthy → step is skipped with reason `"guarded"`
5. If falsy → step proceeds to execution

Each `forEach` iteration checks its step's `dependsOn` before its own guard, as
a plain step does. An unmet condition skips every iteration with reason
`"dependency"`. A `dependsOn` that names a `forEach` step sees one status for
all of its iterations (`JobRun.getStatus()`): running while any is unfinished,
unknown if any is unknown, failed if any failed, skipped if all were skipped,
and otherwise succeeded.

### Expression context

Guards see the same context as other step expressions:

- `inputs`: workflow inputs
- `data`: data namespace (e.g., `data.latest()`)
- `self`: for forEach steps, includes the iteration variable

### Secrets in a typed run

Behind the typed-secrets internal option (Phase 4.1), a guard is a predicate
destination: its evaluator binds the run's sentinels as `Secret` values and
refuses a result that holds one with `secret_destination_refused`, before any
vault load, so `data.latest(...).attributes.password` as a guard fails the step
while `... != null` passes and loads nothing. A step the guard skips makes no
vault read. The same holds for an assert predicate, and an assert message that
interpolates a secret is masked as `***` with nothing loaded. See
[typed-secrets](../enablers/typed-secrets.md) Sections 5 and 7.1.

### Guard patterns

```yaml
steps:
  # Data truthiness — truthy scalar means done, null means not done
  - name: read-plate
    guard: ${{ data.latest("plate-reader", "scan-complete").attributes.id }}
    task:
      modelName: plate-reader
      method: read-all

  # Value comparison — same batch means skip, different batch means re-run
  - name: dispense-reagent
    guard: >
      ${{ data.latest("liquid-handler", "dispense-log").attributes.batchId
          == inputs.batchId }}
    task:
      modelName: liquid-handler
      method: dispense

  # Method call — invoke a method to check external state
  - name: create-instance
    guard: >
      ${{ model.method("infra", "check-exists",
          {"name": inputs.instanceName}).stdout }}
    task:
      modelName: infra
      method: create
```

### model.method() in guards

`model.method(modelName, methodName)` or
`model.method(modelName, methodName, inputs)` calls a method and returns
the content of its first resource data output, parsed as JSON if possible.
Guards use it to check external state with a lightweight probe method.

The method runs through the same step executor as regular workflow steps, so it
has full access to vault secrets, expression context, and data storage. For
command/shell behaviors the returned content is `{exitCode, stdout, stderr,
...}`, so guards usually read one field such as `.stdout`.

The arguments and the called behavior's `self` apply to that call only. The step,
other `model.method()` calls and the rest of the run keep the run's own `inputs`
and the `forEach` item, and a gate stores the run's own inputs when it suspends.

### forEach compatibility

Guards can reference `self.*` (the forEach variable), so each expanded
iteration evaluates its own guard:

```yaml
- name: read-plate
  forEach:
    item: well
    in: ${{ ["A1", "A2", "A3"] }}
  guard: ${{ data.latest("plate-reader", self.well) }}
  task:
    modelName: plate-reader
    method: read-single-well
```

On resume, completed wells are skipped and failed or unstarted wells run.

### Error handling

A CEL parse or runtime error in a guard fails the step. Guard errors are not
swallowed. They produce a `step_failed` event with the error message.

### Events and rendering

Guard-skipped steps emit a `step_skipped` event with `reason: "guarded"`
(`"dependency"` for dependency skips). The event includes `guardExpression`
(the raw CEL string) and `guardResult` (the evaluated value), so consumers can
show why the step was skipped.

Console output names the skipped step and shows the guard expression and what
it returned inline, so a skip reads as a truthy guard. A list or map result is
shown as a count and text is cut short and escaped:

```
   main │ skipped do-work (guarded) · guard: data.latest("checker", "result").attributes.exitCode == 0 → true
```

In `--json` mode, each guarded skip writes a line with both fields to stderr:

```json
{"step":"do-work","job":"main","status":"skipped","reason":"guarded","guardExpression":"data.latest(\"checker\", \"result\").attributes.exitCode == 0","guardResult":true}
```

stdout holds only the run document, where each guard-skipped step carries
`skipReason: {"kind": "guarded", "expression": ..., "result": true}`. Only a
boolean result is persisted: the run record is shared through the datastore,
and a number, text or record from repo or vault data is not masked there.
`workflow history get`, the verification summary report and the dashboard append
`→ true` to the expression when the result is recorded. The renderer writes
through `unguardedConsole` (`src/domain/models/console_guard.ts`), so these
lines never pass through the console guard of a concurrently running method.

Debug-level logging (`--log-level debug`) shows the guard expression and its
result for both skipped and non-skipped steps.

### Empty forEach collections

A forEach step whose `forEach.in` resolves to no items stays in the run as a
`skipped` step instead of being dropped, so the run shows it and dependents read
`skipped` (a `skipped` condition matches, `succeeded` does not). Its
`step_skipped` event carries `reason: "empty_collection"` and
`collectionExpression`, the authored `forEach.in` text:

```
   main │ skipped fan (empty forEach) · in: data.query("modelName == 'producer'")
```

In `--json` mode the same fields go to stderr as one line, as guarded skips do.
The persisted step records no `skipReason`: a new skip kind would make older
binaries refuse the run record. `forEach.in` resolves at job start, so
`swamp workflow validate` warns when it reads `data`, `model` or `file` and its
step depends on a step in the same job.

## Data Output Overrides with Vary Dimensions

Steps can set `vary` on `dataOutputOverrides` to keep data separate per
environment. `vary` lists input key names whose values are appended to the data
instance name, giving names like `result-prod` or `result-dev-us-east-1`.

A step's override can also set `lifetime`, `garbageCollection`, `tags` and
`vaultName` (the vault the spec's sensitive fields are stored in). It merges
with the definition's `resources` override for the same spec field by field:
each field the step sets wins, and the definition supplies the rest, so a step
that sets only `vary` keeps the definition's `vaultName`
(`mergeDataOutputOverrides` in `execution_service.ts`, swamp-club#3606). A
`vaultName` written as an expression is evaluated with the workflow, so
`swamp workflow validate` leaves that step's sensitive-output vault to the
run's pre-run check.

### Syntax

```yaml
steps:
  - name: scan-${{ self.env }}
    forEach:
      item: env
      in: ${{ inputs.environments }}
    task:
      type: model_method
      modelIdOrName: scanner
      methodName: execute
      inputs:
        environment: ${{ self.env }}
    dataOutputOverrides:
      - specName: result
        vary:
          - environment
```

### On-Disk Layout

With `environments: ["dev", "staging", "prod"]`, the example above produces:

```
data/scanner/{id}/
  result-dev/
    1/content.json
    latest → 1
  result-staging/
    1/content.json
    latest → 1
  result-prod/
    1/content.json
    latest → 1
```

Each environment gets its own versions and `latest` marker, so data from
different environments never interleaves.

### Accessing Varied Data

Use the 3-argument form of `data.latest()` to read varied data, usually from a
forEach step or through workflow inputs:

```yaml
# In a forEach step, use the iteration variable:
inputs:
  scanResult: ${{ data.latest('scanner', 'result', [self.env]).attributes.count }}

# Or use a workflow input:
inputs:
  scanResult: ${{ data.latest('scanner', 'result', [inputs.environment]).attributes.count }}
```

See [Expressions](../enablers/expressions.md) for the full vary dimensions
syntax.

## Pre-flight Check Control

Workflow runs support the same pre-flight check skip options as direct method
runs. The flags apply to every method step in the workflow:

| Flag                         | Effect                                     |
| ---------------------------- | ------------------------------------------ |
| `--skip-checks`              | Skip all pre-flight checks                 |
| `--skip-check <name>`        | Skip a specific check by name (repeatable) |
| `--skip-check-label <label>` | Skip all checks with a label (repeatable)  |

The options pass from the CLI through `WorkflowRunInput` →
`StepExecutionContext` → `MethodContext`, so the effect matches
`swamp behavior run`.

## Workflow Runs

A run executes the jobs and steps in dependency order. The order should be a
weighted topological sort, so that identical inputs should give the same run
order. Within a level, steps sort by weight, then by name. The iterations of a
`forEach` step stay together in list order, placed by the step's name as
written (its expressions unresolved), so `operate-10` runs after `operate-9`
and a list of `prod, dev` runs `prod` first.

The run record is written to the datastore at
`workflow-runs/{workflow-uuid}/workflow-run-{run-uuid}.yaml` (default path:
`.swamp/workflow-runs/`). The run's output log is always written repo-local, at
`.swamp/workflow-runs/{workflow-uuid}/workflow-run-{run-uuid}.log`, whichever
datastore holds the record. The record's `logFile` names it relative to the
repo.

A run saves its whole record twice per step, so the writer is specialised
rather than a general YAML dumper (`writeRunRecordYaml`): block style, strings
plain only when no YAML 1.2 type or indicator can claim them, everything else a
JSON string literal, with no folding, anchors or type guessing, always ending in
a newline. Every reader parses records with `@std/yaml`, so a record written
by the general dumper (older binaries) and one written by the specialised writer
decode to the same data, in both directions.

Because the record grows with every step, a save never makes an allocation the
size of the whole record: it encodes and writes through one fixed 64 KiB buffer
(`atomicWriteTextFileChunked`), and the run index fingerprints the entry by
checking that the path still names the file the save wrote (same inode, device,
size and mtime) instead of reading the record back. A platform with no inode
(Windows) compares the content as before. Allocations the size of the record,
made and freed on every step, were held by the allocator's cache of large
blocks, so a long run's memory grew with the record (swamp-club#4477).

The record is first saved before the run's `started` event is yielded
(`WorkflowExecutionService.run`), so a consumer that sees `started` can read
the run by the id the event carries. `swamp workflow run --server --detach`
relies on this: it returns that id and stops listening (swamp-club#1090; see
[serve](serve.md#running-primitives-through-serve)). If the first save fails, the run fails
without a `started` event.

`swamp run gc` and deleting a workflow remove a run's log with its record. They
rebuild its path from the record's directory and file names rather than reading
`logFile`, which another writer on a shared datastore could point anywhere. A
log beside the record in the datastore, left by a datastore migration, is
removed too. Run GC also sweeps repo-local run logs whose record is gone, once
they have gone unwritten for longer than both the cutoff and seven days: a run
writes its log before it first saves its record (`YamlWorkflowRunRepository`,
swamp-club#3266).

### Run Memory

A run keeps in memory only what its expressions can read, so memory grows with
what later steps use rather than with the data every step writes
(`StepOutputRetention`, `src/domain/workflows/step_output_retention.ts`):

- At run start, and again on resume, the run analyses every expression it can
  evaluate: the workflow's own (guards, inputs and bare assert predicates
  included), expressions inherited from a parent run, and the definitions of
  every model a step runs or calls through `model.method`. A step key named by
  `steps.<name>` or `steps['<name>']` keeps its outputs; every other step keeps
  only its `status` in `steps.*`, and its resources are not read back. Any
  computed `steps` key, the `steps` map used whole, a model chosen at run time,
  a definition that cannot be found, or an expression that does not parse keeps
  every step's outputs.
- A step's `outputs` are merged as each resource is read
  (`StepOutputAccumulator`). An untagged record whose every key a later record
  defines is dropped from the step's sources, since the merged view takes
  nothing from it; a record with a sensitive-fields tag is always kept, because
  the accessor adapter validates every source record and could refuse it.
- A resource the step-end read cannot load, because it is past the load guard
  or past the byte length text can hold, is not parsed: the step succeeds, the
  run logs a warning naming it, and its record carries a `tooLargeToLoad`
  marker in place of attributes. The marker is kept in the sources on the live
  path and re-derived from storage on resume, and the accessor adapter refuses
  it: any read of that step's `steps.<name>.outputs`, or of the record through
  `model.<name>.resource`, fails with `ResourceTooLargeToLoadError` naming the
  item and its size. The whole outputs map fails, as which keys the unloaded
  record would have defined cannot be known.
- The deprecated `model.<name>.resource` and `.file` maps are merged into after
  a step only when an expression reads that model's data, by name or id, or
  reads the model map by a computed key. Otherwise the merge would fire the
  map's lazy loader, which reads every stored resource of the model.
- The handles kept for workflow-scope reports keep no `attributes` when no
  selected report reads them (the built-in reports only count handles).
  Otherwise the run's handles share one 16 MiB `ResourceAttributeBudget`, so a
  handle past it reaches the report without `attributes`; a report reads that
  content through `dataRepository.getContent`.

### Run Index and Run Search

Each workflow keeps a run index, `.runs-index.json`, in the repo-local
`.swamp/workflow-runs/{workflow-uuid}/`, wherever the datastore keeps its run
records. It holds one summary entry per run, keyed by run id. An entry may carry
`startKeyLookup`, the hash of the idempotency key that started the run: the record
holds the whole `RunStartKey` (lookup, salt, fingerprint) and decides, since the index is not trusted, and the key appears
in no run view. Adding it needed no schema version, as an older entry holds no key. A save updates
the index of the repository it is made in, so records another repository
writes to a shared datastore reach this index only through the checks below. A read trusts the index while it lists as many
runs as there are records. It is followed or kept as a snapshot only when it
lists every record by name: a line a datastore pull dropped, and a save landing
between the listing and the index read, can make the counts agree. When the counts differ, it stats every record, in
the index queue, against the fingerprint its entry was built from. It reads
only the records the index does not list or whose file changed since their
entry was written, and drops the entries of records that are gone. A new run
therefore costs a stat per record and one record read, not a read of every
record (swamp-club#3407). A record another writer replaced is still corrected,
as a rebuild would have corrected it. The stats are made even when the counts
agree again by the time the queue is reached, as they usually do since a save
writes its record before its entry: a save writes its record before it takes
the index lock, so a save in another process can overwrite an entry with the
status and fingerprint of an earlier write of its record, leaving the count
unchanged, and the next read that sees a mismatch corrects it (swamp-club#3452; the race
itself is swamp-club#3455). A replacement that leaves the count unchanged
otherwise waits for `swamp run doctor` (`verifyIndexes`), or for a read of
that run. An index of another schema version is rebuilt from every record
(`YamlWorkflowRunRepository`).

**Append-only lines.** The file is a header line, `{"version":5,
"compactedBytes":N}`, then one JSON line per change: `{"id", "entry"}` or
`{"id", "removed": true}`, the last line for a run winning (lab #4235, #4224).
A save appends its run's line without reading the index, so its cost does not
grow with the workflow's history; it used to parse and rewrite every entry,
which stalled serve's event loop for seconds and, past V8's string limit of
about 512 MB, could not be written at all. Retention, GC and a datastore pull
append removal lines the same way. Once a save leaves the file larger than
both 256 KiB and twice the `compactedBytes` its header records, it compacts
the index in the same queue slot: one line per live run. The bound lives in
the file, so a new CLI process or a restarted serve compacts at most once per
doubling. A repair or rebuild, which has read every entry already, writes the
compacted form. Every change to the index (an append, a compaction, a repair
or a rebuild) runs in the index queue, which serializes it within the process
and holds an exclusive OS lock on `.runs-index.lock` beside the index across
processes: a compaction replaces the file by rename, and without the lock a
line another process appended after the compaction read would be lost, leaving
a run's status stale with the count unchanged. Where the lock file cannot be
made, as in a read-only checkout, the change runs unlocked, since the index
cannot be replaced there either; any other failure to lock runs it unlocked
with a warning. A lock file another user made, which this process cannot
write, is locked through a read handle. A datastore pull or run GC that drops
entries skips a workflow with no local index rather than make its directory
and lock file.
When a workflow's last run is removed, the
lock's holder removes the lock file with the index, so the emptied directory
can go; a process holds the lock only once the path still names the file it
locked, and otherwise locks the new one. Readers take no lock. The file is
decoded 1 MiB at a time and parsed in 4 ms slices of the event loop. A line that does not parse, as from a torn append, marks
the index stale, and the repair rewrites it once it has checked every record's
fingerprint. A file whose first line, within 4 KiB, is not a version 5 header
is an older index: it is reported stale without being decoded and rebuilt
from the records, so the first read after an upgrade reads every record once.
An older binary on the same checkout cannot parse the new file and rebuilds
its own, so the two rebuild in turn while both run.

**A rejected run.** A failed run whose failing step is a rejected approval
(an ordinary or fan-out gate, or a nested run its child's rejection failed)
carries `approvalRejected: true` on its summary, its index entry, its run
search and history search rows, and the history `--filter` field of that name;
its status stays `failed`. `parseWorkflowRunSummary` derives it from the
record's steps with `selectFailedStep`
(`src/domain/workflows/failed_step_selection.ts`), the rule
`WorkflowRun.failureInfo` uses, so it always describes the step `failedStep`
names, and only for a run whose status is `failed`. The entry holds the key
only when true and is read back only when exactly true. Adding it needed no
schema version, so an entry written before it reads as not rejected until its
index is rebuilt from records: a fresh checkout, a v3 recovery or view change,
or a removed `.runs-index.json`. `verifyIndexes` re-reads only records whose
file changed, so it never marks an older run.

**Inputs a summary may carry.** A run's inputs are unbounded, so an entry
keeps only values whose JSON encoding is at most 1 KiB, in key order until the
kept values reach 8 KiB, and lists the other keys in `inputsOmitted`
(`boundIndexedInputs`, `src/domain/workflows/workflow_run_summary.ts`). A
summary read from a record when there is no usable index is bounded the same
way. Run search and history search rows carry the bounded inputs and
`inputsOmitted`; the full values stay in the run's record, for `workflow
history get <runId>`. An `--input` filter on an omitted key, and a
history `--filter` whose CEL expression names `inputs` on a run with omitted
keys, read that run's record (`runInputsOf`) and match exactly as before. An
`--input` reads the record only of a run that passed every other check; a
`--filter` cannot be split, so it reads the record of every listed run with
omitted keys. Either way a record is read only for a run the caller may read,
under the workflow whose directory listed the run, never the id its entry
records. Records are read a few at a time and each is judged and let go, and
its values are compared, never returned. A record that cannot be read matches
nothing.

Readers whose repairs wait behind the same index work share one validation
pass, including approvals and run selection (swamp-club#3857). The group closes
when its pass starts or another index operation is queued. Every member's
validation therefore starts after it observed the invalid index, in the same
queue order as a separate repair would. A reader that arrives during a rebuild
joins the next queued validation. Several such readers pay for one fingerprint
scan after the rebuild, not one each. They cannot reuse the rebuild just
because its count now agrees: an intervening writer may have changed a record
and published an old index entry. No completed repair is kept, and this sharing
does not rely on file timestamp precision. The record directory and local index
directory together identify the group, including across repository instances.

Each reader may cancel its wait independently. The shared operation has its own
abort signal and stops between records only once every reader has left. Its
queue slot and registration are released on success, failure or cancellation,
so a later read can retry. Repair spans count the work once per shared pass.

Run retention and `swamp run gc` keep the index. Once a pass has removed a
workflow's records, it drops their entries in the index queue, each only while
its record is still gone, and removes the index once no record is left. A
discarded index would make the next read parse every surviving record while
the dashboard's reads wait in the same queue (swamp-club#3856). A pass that
stops between removing records and updating the index leaves the count
differing, and the next read drops those entries with a stat per record.

Run search and run summary read each workflow's index as a
`RunIndexSnapshot` (`src/domain/workflows/run_index_snapshot.ts`), an immutable,
newest-first view of its runs. A time window is a binary search over the
snapshot. The workflow and workflows filters skip a workflow none of whose
runs recorded a matching name. A full run id as the query is looked up
directly. Search items are built for the returned page only, so a request costs
the runs it matches, not the whole history (swamp-club#3443). Runs of
different workflows that started at the same moment are ordered by the
workflows' order.

The repository keeps snapshots in memory (`RunIndexCache`) and reuses one while
a stat of the index file and the mtime of the records directory both match
what they were when it was built. Creating, removing or renaming a record moves
the directory's mtime, so another process writing runs, a datastore pull, or
this process's own saves are all seen on the next read, without any hook. The
cache holds at most 250,000 runs, dropping the least recently used workflows.
It does not keep:

- a snapshot whose file times, the index file's ctime among them, are within
  two seconds of the time it was read, or in the future. Deno reports ctime
  in whole seconds, and a rewrite in place that sets the mtime back moves only
  the ctime (swamp-club#3467);
- one built from the records because there was no usable index. A workflow
  with no run records has nothing to index: its empty snapshot is kept, and
  dropped once the records directory or the index file appears or changes;
- one whose index could not be brought in step with its records: the
  repaired or rebuilt index could not be written, or a record still has no
  entry (an empty one, say). Each read repairs it again, as before the cache;
- one read on a platform that reports no mtime.

`findGlobalByStatus` asked for `suspended` alone, behind the approvals listing,
`workflow.waits`, `workflow signal` and `swamp run`, lists each workflow's
runs from its snapshot and then reads the records it names; a record still
decides the status. It does not use `SuspendedRunCache` (below), which can
leave out a record with no index line for up to 10 minutes. A snapshot's
directory listings and index reads take search scan permits, with the reader's
signal, so concurrent requests stay within the search share.

A snapshot built from the index also keeps where that read ended
(`RunIndexPosition`). When the stamp has moved, the next read lists the records
directory, reads only the lines appended since (`readRunIndexTail`) and applies
them to a new snapshot (`RunIndexSnapshot.applying`), which orders runs as a
whole read would: a run set again keeps its place among equal start times, one
removed and added again goes last. The result is kept only if it lists exactly
the run records by name, the check a whole read makes before keeping its
snapshot. Anything else reads the index whole, as before: the tail reader
refuses a file replaced, shrunk, changed without growing or grown by more than
1 MiB, and a line that does not parse; the counts can differ; there may be no
records. Swamp's index writers only append or replace the file by rename, so
following sees every change but an in-place rewrite, which the whole read 10
minutes after the last one (`RUN_INDEX_REVALIDATE_MS`) catches. A snapshot read
within the two-second window, or while the stamp moved during its load, is kept
to be followed from but never answers from its stamp alone, and while the
index file it read was itself that recent, only growth is followed: a rewrite
in place in the same tick keeps the file's fingerprint, so a follow that finds
no new bytes reads whole instead. A follow whose
starting snapshot was replaced meanwhile returns its result without keeping
it; a snapshot and its position always come from one read, so either may be
followed from.

On a platform that reports neither ctime nor inode (Windows), a rewrite of the
index in place that keeps its size and sets its mtime back is not seen until
the stamp moves. Swamp's own index writes replace the file and always move its
mtime.

A read that misses while a load of the same workflow from the same stamp is in
flight waits for that load instead of starting another, so many readers after
one write build the snapshot once. A load that started from an older stamp is
not shared, since it may predate the write. Neither is one whose stamp is too
recent to trust. A cancelled reader releases its wait without cancelling a load
another reader still needs. `swamp serve` and the local
dashboard child fill the cache in the background once they are listening
(`RunIndexWarmup`, `src/serve/run_index_warmup.ts`). They read one workflow at
a time, so requests that arrive meanwhile interleave with the warm-up or wait
on the load it already has in flight. Before loading a workflow, the warm-up
counts its record files; a workflow with more runs than the cache holds is
skipped, since its snapshot would not be kept. That listing is repeated when
the index is then read, a cost the warm-up pays only once at startup. Shutdown
aborts the warm-up before it drains runs, and waits for it after the drain. The
warm-up passes its abort signal into each read. Its rebuild or repair stops
between records once no other reader needs it. Shutdown does not wait for the
read in flight to end, though (swamp-club#3468): filesystem reads already
underway and shared work another reader needs may continue. The warm-up races
its signal against each dependency's promise and stops waiting at once, even
if the dependency cannot be cancelled. The continuation sweep lists
each workflow's suspended runs (see below), which can read its index whole, and
shutdown disposes it after the drain. Disposing aborts the sweep's own signal,
which reaches that read in the
same way (swamp-club#3472): its rebuild or repair stops between records once no
other reader needs it, and the pass stops waiting at once, even for a read
queued behind a request's rebuild. A run continuation the pass already started is
still awaited, so the claim it took is released while the instance is live.
The run search and run summary handlers pass no signal to their reads, but
shutdown does not wait for those reads.

**Suspended runs.** The continuation sweep asks for a workflow's suspended runs
every 30 s, so `findSummariesByStatus(id, "suspended")` must not cost the whole
history each time (swamp-club#5300). `SuspendedRunCache` keeps, in memory and per
workflow, the ids the index lists, the entries of suspended runs, and where its
last read of the index ended (`RunIndexPosition`). While the same stat that
guards a snapshot shows no change, a pass costs two stats. Otherwise it reads
only the lines appended since (`readRunIndexTail`). It is never authoritative:
`continueSettledRun` reads the run's record before acting, so a run listed
wrongly is harmless, and a doubt about one left out reads the index whole, as
any other read does:

- the index is missing or parked, or the file is not the one read before: its
  inode, its header or the bytes before the position differ, it shrank, it
  changed without growing, or it grew by more than 1 MiB;
- an appended line does not parse. A last line with no newline yet is left for
  the next pass;
- a removal line names a run whose record is still there, as a datastore pull
  leaves it; an id that is not a UUID, before a path is built from it; or more
  than 64 runs were removed;
- records are kept outside the index's directory, their directory moved, and it
  holds another number of records than the index lists. Beside the index, a
  writer of a record also appends its line, so the directory is not counted;
- something changed since the last whole read, and it is 10 minutes old
  (`SUSPENDED_RUNS_REVALIDATE_MS`);
- another read of the workflow moved on meanwhile.

So a suspended record with no index line, such as one copied into
`.swamp/workflow-runs` by hand while serve runs, is seen by the sweep within
about 10 minutes and one pass; every other read still counts the records.

A line can also be older than its record, after a crash between the two or a
save overtaken by another process's. When something changed, the cache stats the
record of each run listed as `pending`, `running` or `interrupted`, reads one
that has held still for a pass, outside the two-second window, and once per
change, and corrects its line if the status differs. The stats take the bulk
share of the scan permits. At most 64 records are read in a pass
(`MAX_RECORD_CHECKS`): those listed as `pending` or `running` before those
listed as `interrupted`, and the latest written first, so a backlog of
interrupted runs does not hold up a newer one. Their lines are appended in one
queued change, and what they showed is kept when the index is next read whole.
A repair or rebuild keeps none of it: it reads the records itself, corrects
their lines and fingerprints them. A check that fails is tried again after the
next whole read, which a failure makes due. A stale line of an ended run is left
to a read of that run or to `swamp run doctor`. Only an index returned as read
is followed, never one repaired or rebuilt, and the cache holds at most 250,000
runs, as the snapshots do.

Run search and run summary list workflows through
`WorkflowRepository.findAllListings` (`WorkflowListing`: id, name, whether it
declares inputs) rather than `findAll`. `YamlWorkflowRepository` keeps each
file's listing with the stat it was read at, and reads a file again only when
its stat changed, so a listing costs a directory read and a stat per file. A
broken file is never kept and is skipped with its warning each time.
`findByName` and `findById` use the listings when their fast paths miss: they
read only the file that declares the name or id. A name no file declares,
such as a renamed or deleted workflow's, reads none.

A `Workflow` is mutable, so no aggregate is ever shared between callers.
Built definitions are kept instead, process-wide, by
`workflow_definition_cache.ts`: each entry holds a file's full text and the
workflow's snapshot (`Workflow.snapshot()`, a copy of data that already passed
the schemas). A read that finds the same text at the same path rebuilds the
workflow with `Workflow.fromSnapshot`, which skips the schemas and builds from
its own copy; any other text is parsed and validated again. Matching on text
rather than stat means an outside edit is seen on the next read, even one that
keeps the size and mtime. Both the repository's own workflows and extension
workflows read through it. Broken and empty files are never kept. Entries are
dropped least recently used first past 16 MiB of kept text, and a file over 1
MiB is never kept.

### Run Statuses

- `pending`: created but not yet started
- `running`: executing jobs/steps
- `suspended`: paused at a manual approval gate
- `succeeded`: all jobs completed successfully
- `failed`: at least one job failed or an error occurred
- `cancelled`: cancelled by a user
- `interrupted`: the owning process crashed or was killed. In-flight steps are
  `unknown` and the run is recoverable (see [Recovery](#recovery) below)

### Cancellation

Cancel a run with `swamp workflow cancel <workflow> [--run <runId>]`. When
`swamp serve` is running, the command calls the serve cancel API
(`POST /api/v1/cancel/workflow-run/<id>`), which fires the AbortController to
stop the run live. When serve is not running, the command cancels offline: it
stops the owning `workflow run` process (SIGTERM, then SIGKILL after a grace
period), re-reads the run, and writes the cancelled status to the run YAML only
if the run is still active. The owner saves its own final record while handling
SIGTERM, once its in-flight methods have stopped or the step stop grace
ran out (see [Post-Cancellation Cleanup](#post-cancellation-cleanup)), so a run
it already finished keeps that record; a cancelled one gets the `--reason` as
its `cancel_reason` tag. An owner killed after its grace, or one that died
before the cancel, saved nothing: once it is gone, cancel cancels each step
method-run record it left `running` with the same error its step gets
(`OWNER_STOPPED_STEP_ERROR`), then completes its tracker rows still `running`
on this host as `cancelled` with the reason (`closeStoppedOwnerRuns`,
`src/cli/commands/workflow_cancel.ts`). An owner still alive is left alone.

**Cancel on a v3 datastore.** A run's owner may hold a v3 datastore's writer for
the whole run: on a bucket datastore, as a team member's checkout of serve's
datastore, or as an older swamp. A cancel that took the writer first would wait
for that run to end (swamp-club#4377 for the member's checkout). A local
filesystem owner holds the writer only while it commits, but cancel treats
every owner the same way. Cancel therefore finds its
runs through a read-only open, stops their owners (`stopLocalRunOwners`), and only then takes
the writer to settle the records, with the stopped owners passed on so none is
stopped twice. An owner that stopped on SIGTERM saved its own outcome and
released the writer; one killed after its grace left a lease the writer's open
takes over on this host. A cancel never answers with
`datastore_v3_writer_busy`: when another process holds the writer after the
owners stopped, it says what it stopped and what to do next (swamp-club#4295).
A dead owner's method output is settled only under its behavior's lock, taken
without waiting, and the settle commits before that lock is released, so the
next holder reads it settled. An output whose behavior another process holds is
left for that process, or the next cancel, and the cancel reports it as
deferred.

**Which process cancel stops.** A run record is data: a v2 S3 or GCS datastore
syncs it between members' checkouts, and a serve-mode checkout takes it from
serve's feed, so its `pid` is whatever its writer put there, and a pid from
another machine names nothing here. Cancel therefore stops a process only when
this checkout's own run tracker vouches for it (`trackedOwner`,
`src/cli/commands/workflow_cancel.ts`, swamp-club#4274): a workflow row of the
run, from this host, not serve's, `running` or `interrupted` under the record's
pid. The tracker is local and never synced, and `workflow resume` hands the row
to the resuming process, so a run this checkout started or resumed is stopped
as before. A row that names another container or another host, under the
record's pid, shows a run still going there while its heartbeat is under 90
seconds old: cancel refuses it, and `--all` lists it under `notCancelled`, with
where to cancel it and when to try again. Once the heartbeat has aged out the
run and its step rows are settled without a signal (swamp-club#6648). A pid only
the record names is never signalled:

- outside serve mode the run is settled as a run whose owner is gone. Its owner
  elsewhere keeps running and may report past the cancel, so cancel a run from
  the checkout that started it. Two checkouts on one machine sharing a
  filesystem datastore no longer stop each other's runs either;
- in a serve-mode checkout a cancel by workflow name sends it to serve, as
  `--run` does, and `--all` reports it under `skipped`, to be cancelled with
  `--run`;
- a row that serve owns refuses the cancel with the `--server` hint, whatever
  the record says;
- a row of the run under another pid is either a local resume whose first save
  came just before it handed the row over (it does so right after releasing the
  run's claim) or a run another machine resumed. Cancel re-reads the row for up
  to `ROW_HAND_OVER_WAIT_MS` (1s): a row that comes to name the record's pid is
  the resume's, which is stopped; one that never does is settled as above.

**On Windows** Deno turns a SIGTERM sent to another process into
`TerminateProcess`, so cancel sends a stop request instead
(`sendGracefulStop`, `src/infrastructure/process/process_kill.ts`): it sets a
named event, `Local\swamp-stop-<pid>`, that every swamp process listening for
shutdown signals polls (`registerShutdownHandler`,
`src/infrastructure/process/windows_stop_request.ts`). The owner handles it as
it handles SIGTERM on POSIX: it records its own cancellation and runs its
always/completed cleanup steps. An owner that cannot be reached that way — one
in another logon session, such as a service in session 0, or one where kernel32
cannot be loaded — is ended outright with `TerminateProcess`, as is an owner
still running after the grace. Its shell steps end with it through their Job
Objects (see [Post-Cancellation Cleanup](#post-cancellation-cleanup)), and
cancel settles the records it left as for an owner killed after its grace.

**Finding the run.** A local cancel looks the run up in the run store, not
through the workflow's definition (`resolveLocalCancelTarget`,
`src/cli/commands/workflow_cancel.ts`), so a run outlives its workflow file: a
run whose definition was deleted is still cancelled, and settled as described
below.

- `--run <id>` finds the run by its id alone, and needs no workflow argument.
  A workflow given with it must be the run's own: its workflow id, the name the
  run recorded, or its definition's current name. Otherwise the run is not
  found.
- A workflow alone picks its latest active run. A name or id that resolves no
  definition falls back to the active runs of deleted workflows that carry it,
  matched on the workflow id or the name the run recorded. A name a newer
  workflow reuses therefore means the newer one; the deleted workflow's runs
  stay reachable by run id.
- `--all` cancels the active runs of every workflow, then those of deleted
  workflows, reported under the name they recorded and listed last. An
  unreadable run file fails `--all` with its read error before anything is
  cancelled.

The runs of deleted workflows are found without reading the rest of the run
store. Only run directories that no loaded definition owns are looked at, each
through its run index, and a run is loaded only when the index says it is
active and, for a lookup by name, that it carries that name or id. So a
mistyped name costs a listing of the run directories, not a parse of every
run. On a lookup by name, a run directory that cannot be read is skipped with a
warning, so a damaged record elsewhere does not turn `Workflow not found` into
a read error.

A workflow whose file exists but fails to load is not a deleted workflow. The
repository skips such a file, so its runs look like a deleted workflow's;
`listBrokenWorkflows` tells them apart, by the file's id or name or, for a file
too broken to give either, by its file name. `--all` leaves those runs as they
are and lists them under `notCancelled` with the file and its error; a cancel
by the workflow's name is refused the same way. `--run <id>` still cancels the
run, since it names it.

**Run claims.** Approve, reject, cancel, supersede and the start of a resume
each load a run's record, change it and save the whole record back. Two of them
on one run at once would save over each other, and the first to save would have
reported a result that no longer holds: a cancel could print `cancelled` and
the run end up `suspended` again with its gate approved (swamp-club#2919). Each
of them therefore holds the run's claim (`WorkflowRunClaims`,
`src/domain/workflows/run_claim.ts`) from its load to its save, and reads the
run again once it has the claim. The second command to arrive sees what the
first saved:

- Cancel or supersede after an approve cancels the approved run: the gate
  stays `succeeded` and the steps behind it are settled as cancelled.
- Approve or reject after a cancel or supersede is refused with
  `Run <id> is not suspended (status: cancelled)`.
- Cancel after a reject leaves the run `failed` and reports that status.
- Resume after a cancel is refused before it changes anything. A cancel after
  a resume has taken the run over finds it `running` under the resuming
  process and stops that process, as for any running run. That holds when the
  resume takes over after cancel chose which process to stop: cancel checks
  the owner again under the claim, saves nothing over a live process it has
  not stopped, stops it, and settles again (`settleStoppingNewOwners`,
  `src/cli/commands/workflow_cancel.ts`). It never stops a serve instance:
  when the process that took the run over is `swamp serve` (an approval
  through serve auto-resumed it), the local cancel is refused, saves nothing,
  and points at `--server`. `cancel --all` lists such a run under
  `notCancelled` and goes on to settle the rest. A run whose claim cannot be
  taken in time is listed there too, unless its stopped owner already saved
  it cancelled or finished, and the command then exits 75 once every run is
  reported.

The local commands back the claim with a datastore lock per run
(`createWorkflowRunClaims`, `src/cli/repo_context.ts`; the key is under
"Concurrency Control" in `design/enablers/datastores.md`), so it holds across
processes that write the same datastore directory. With a custom datastore that
has a local cache, the provider's lock orders writers on every machine, but
each machine reads the run from its own cache and these commands do not pull
under the claim, so two machines can still decide from different copies.
Stopping a run's owner process happens before the claim is taken, and a resume
releases the claim before any step runs: the claim is never held while work
executes. A resume whose preparation fails takes the claim again to put the
run back, and leaves the record alone if a cancel settled it in the meantime. `swamp serve` keeps other writers in its own process off a
run with its active-run registry reservation instead, and passes
`unclaimedRuns` to approve, reject and resume; its supersede, which cancels
locally-owned runs, takes the lock-backed claim. So a local approve or reject
of a run that a serve process on the same repository is deciding at the same
moment is not serialized. `integration/workflow_run_claim_rules_test.ts` pins
the files that take the claim and the files that opt out.

**Settling a cancelled run.** Every cancel settles the work the run leaves
unfinished before it marks the run `cancelled`, so a cancelled record never
keeps a job `running` or a step `running`, `waiting_approval` or `waiting`. That
holds for
a live abort, an offline cancel of a suspended run or of one whose owner died,
a supersede, serve's cancel of a suspended run, and the backstops that cancel a
run an interrupted `workflow run` or `workflow resume` left running. All of
them go through `cancelAndSettle` (`src/domain/workflows/abort_settlement.ts`),
the only production caller of `WorkflowRun.endAsCancelled`;
`integration/workflow_run_cancel_settlement_rules_test.ts` pins that.

- A step still `running` (its owner died) fails with error `cancelled`.
- A `waiting_approval` gate fails with error `cancelled`.
- A `waiting` step (a wait no signal settled) fails with error `cancelled`.
- A pending step is skipped when its `dependsOn` is unmet, otherwise it fails
  with error `cancelled`. A step with a `guard` stays `pending`: its guard
  never decided.
- A pending job whose `dependsOn` is unmet is skipped. Any other job still
  `pending` or `running` ends from its steps: `failed` when a step failed,
  `unknown` (or still `pending`, for a job that never started) while a guarded
  step is undecided, otherwise `succeeded` or `skipped`.

The steps a cancel settles without running them are marked `settledByAbort`.
A cancelled run cannot be resumed, so the marker only records that the cancel
settled them. A step that fails while it is in flight with the abort
fired (its method was stopped, its nested run ended cancelled, or it was still
`running` when the run settled) is marked `stoppedByAbort` instead. On a
cancelled run that marker changes nothing either; serve's shutdown reads it
when it interrupts the run (see [Recovery](#recovery)). Conditions are evaluated in dependency order against the run's
own evaluated workflow snapshot, which `workflow run` saves under
`workflows-evaluated/runs/<runId>/` when the run starts, so the evaluated job
and step names in the run's records match. Without a snapshot (a
`--last-evaluated` run, an older run, a snapshot run gc removed, or one not yet
hydrated from a lazy datastore) the current workflow definition is used. A job
or step that definition does not name, and every job when there is no
definition or its jobs or steps form a cycle, is settled from its records
alone, with every unfinished step failed as `cancelled`. Because settled steps
are failed, the run's history reports a failed step and failure reason
`cancelled`, as it does for a run aborted live. A step that failed on its own
is reported ahead of any step the settlement failed
(`WorkflowRun.failureInfo`), so a run keeps naming its real failure.

**Settling a rejected run.** `workflow reject` goes through
`completeAndSettle` in the same module: it fails the rejected gate, settles
every job and step still open by the rules above, including the gate's own job
and dependents, then completes the run as `failed`. Its settled steps are
marked `settledByAbort`, and since a failed run can be resumed, a resume runs
them. Outside the live walk in `execution_service.ts`, `completeAndSettle` is
the only production caller of a run's `complete()`; the same fitness test pins
that.

`swamp workflow cancel --all` cancels all active runs across all workflows.
With `--server`, `--run <id>` is required and `--all` is rejected. `--reason`
is sent in the request body, and the run records it as
`<reason> (cancelled by <principal>)`, as a WebSocket `workflow.cancel` does.
The CLI reports the reason the server says it applied; a serve too old to
return one gets a warning and no `reason` in `--json`. A refusal shows the
server's message without its JSON (`src/cli/commands/workflow_cancel.ts`).
The CLI waits up to `SERVER_CANCEL_TIMEOUT_MS` for the answer: serve's grace
period for an aborted run, plus its longest sync-gate wait, plus a margin for
the suspended-run check that may follow. If it gets no answer, it says the
cancel may still complete on the server, and names the command to check.

When the daemon restarts, `swamp serve` reaps orphaned runs that the previous
process left in `running` state (`reapOrphanedWorkflowRuns` in
`src/domain/workflows/orphaned_run_reaper.ts`, called at serve boot). Each is interrupted with
`run.interrupt("server_crash")` (`src/domain/workflows/workflow_run.ts`). This
marks in-flight steps as `unknown` and the run as `interrupted`, tagged
with `interrupt_reason: server_crash`. Interrupted runs are recoverable; see
[Recovery](#recovery) below.

A local `workflow run` or `resume` that is force-exited (a second Ctrl-C
calls `Deno.exit(130)`) saves nothing, so its record stays `running` under a
dead pid. Local `swamp run doctor --fix` and `swamp workflow recover` interrupt
such a run when this host's run tracker shows its owner is gone, tagged
`interrupt_reason: owner_process_dead`; `swamp workflow resume` on it names
`workflow recover` (`settleDeadOwnerRun` in
`src/domain/workflows/orphaned_run_reaper.ts`; see
[run-tracker](../enablers/run-tracker.md)). `recover --assess-only` shows the
assessment for such a run without writing it.

A `RunCancelRegistry` in the serve layer tracks the AbortControllers of
WebSocket ad-hoc runs. Detached and resumed runs are held in
`ActiveRunRegistry`, scheduled runs by `ScheduledExecutionService`, and webhook
runs by `WebhookService`. Each of the last two looks its runs up by run id
(`cancelByRunId`, `cancelAllRuns`) once the run's `started` event has given
that id. The HTTP cancel API (`cancelExecution`, and `cancelAllExecutions` for
the bulk route, in `src/cli/commands/serve.ts`) checks all four
(swamp-club#3740).

**Nested workflows.** Cancelling a run cancels the child runs its workflow
steps started. `runWorkflowStep` passes the step's abort signal to the child's
`run()`, so the child's steps stop and the child records itself cancelled. The
parent step fails, and the parent run is cancelled. After an abort, the job
runner stops reading a step's events, so the nested step drains the child
without forwarding its events. The parent waits for its nested steps to settle,
at most `CLEANUP_GRACE_TIMEOUT_MS`, before it records its own cancellation.
Only the child's terminal event is kept out of the parent's stream. Its other
events, including `started`, pass through. A nested `started` event carries
`parentRunId`, so the consumers that track a run by id act only on the started
event without it: the active-run registry rekey, `RunCancelRegistry`, the
scheduled and webhook runners, and the `workflow run` fallback cancel. A child
run is therefore not registered on its own, and serve cancels it through the
parent run's id. The registry does record each nested child against its parent
(`ActiveRunRegistry.addNestedRun`), but only `run.attach` resolves a child id
to the parent's entry (`findForAttach`). That keeps reconnects working for
clients that track the child's id. A `--server` client reattaches by the run it
started, skipping events that carry `parentRunId`. An older serve sends none
and keys the run on its latest nested child, so the client follows that id
there.

A parent suspended on a nested run is not a running parent: cancelling it
detaches the child rather than cancelling it (see "Gates inside a nested
workflow" above).

**Suspended runs.** A suspended run has no process driving it, so it is in
none of those registries. When they all miss, the cancel API falls back to a
persisted run: it finds the run by id alone among suspended runs, cancels it,
and saves (`cancelExecution` in `src/cli/commands/serve.ts`,
`cancelSuspendedRunAndPush` in `src/serve/suspended_run_cancel.ts`, and
`workflowCancelSuspended` in `src/libswamp/workflows/cancel_suspended.ts`).
This is how a run `swamp serve` started is cleared once it suspends. That
includes a run with an expired gate and one whose resume refuses a changed
workflow. A local cancel refuses such a run, and supersede skips it. Any serve
instance can cancel it, not only the one that started it, because each serve
start records a fresh `instanceId`. The endpoint's check still applies (admin,
or `run` on the run's workflow), and the change runs under the sync gate and is pushed like any handler
mutation. A run that is already cancelled or finished gets `404`. A suspended
run that another operation holds gets `409`.

**Running runs whose owner is gone.** A serve process killed mid-step leaves
its run recorded `running` with no process driving it, and a local cancel
refuses a serve-owned run. The same fallback cancels it when the owner is shown
gone (`ownerGoneDecider` in `src/serve/suspended_run_cancel.ts`,
swamp-club#2518):

- A run this instance drives is in a registry and never reaches the fallback.
- A run with a run-tracker row from this host is judged on that row alone
  (`runHasDeadOwner` with `localOwnerLiveness`): by pid when the row was written
  in serve's own pid namespace, and by the age of its heartbeat when it was
  written in another container that shares the hostname (swamp-club#6628). Serve's own
  instance id is not used: the row a previous serve process left carries that process's
  instance id, so it would never count as local and the run would stay
  uncancellable until its heartbeat aged out.
- A run of another instance with no row from this host (none, or one written
  under another hostname, as after a container restart) is gone when the
  control plane holds no heartbeat for that instance while holding one for
  this instance. Its own heartbeat is how serve knows heartbeats are being
  recorded: without a control-plane-capable datastore it writes none, and a
  missing heartbeat then says nothing about an instance on another host.

`swamp run doctor` through serve (the `run.doctor` handler) uses the same
decision to call a `running` run of another instance orphaned, so it reports
and with `--fix` interrupts only a run whose owner is shown gone
(swamp-club#3059).

The run is then cancelled like an offline cancel of a run whose owner died:
its in-flight steps fail with "the process running this step stopped before
the step finished", its tracker row is completed `cancelled`, and the method
runs the dead process left `running` are settled, best effort. When the owner
cannot be shown gone, a caller allowed to cancel the run gets `409` and
nothing is written, since a live owner would save over the cancel. The reply
says what still holds the run and what to do, without naming a pid, host or
instance id:

- The process on the serve host is still alive: stop it, then cancel again.
- The process is in another container on the serve host and reported within the
  last 90 seconds: cancel the run there or, if that container has stopped,
  cancel it here again after the number of seconds given.
- The process is serve itself, which holds the run under another id (a nested
  run) or has not recorded its start yet: cancel the run that started it, or
  cancel again once it has started (swamp-club#3740). This reply is given only
  for a row this instance wrote (its instance id, or none). A row a previous
  serve process left under the same pid, as when serve runs as PID 1 and its
  container restarts, still gets the reply above, which then names serve
  itself. A live process of another container sharing the host and `.swamp`
  directory is told apart by its pid namespace, and gets the reply before this
  one.
- The serve instance that runs it still reports a heartbeat: cancel through
  that instance, or again here once its heartbeat has expired.
- Nothing can judge it: there is no tracker row from this host and no
  instance heartbeats to consult. No supported command clears such a run; `run doctor` applies
  the same owner checks, so it does not either.

A run aborted through `ActiveRunRegistry` is checked again once it leaves the
registry. A resume can save the run suspended at its next gate just before the
abort lands, and stay registered until its final push. Then the abort stopped
nothing, so the cancel falls through to the persisted suspended run and
cancels that. Only then does it report `cancelled`. If the run is still
registered after the grace period, the reply is `cancellation_requested`.

**Who cancelled.** Every run cancellation through serve is audited, and the
run records who made it. The HTTP single-run and bulk cancels, the WebSocket
`cancel` of a registered run, and `workflow.cancel` each emit one audit event:
category `execution`, action `cancel`, `cancel.all` or `workflow.cancel`, with
the principal and source IP, or `anonymous` without auth. A refused attempt is
audited too: the HTTP endpoint records `denied` when the caller lacks `admin`,
and the WebSocket paths record the access denial. The run's
`cancel_reason` names the same principal: `cancelled by user:alice`, or
`<reason> (cancelled by user:alice)` when the request gave a reason. For a run
in progress it travels as the abort reason passed to the registry that held it
(`ActiveRunRegistry`, `RunCancelRegistry`, or the scheduled runs); the executor
records the abort reason as `cancel_reason`. `cancelActor`,
`cancelReasonFor` and `emitRunCancelAudit` in `src/serve/handlers/shared.ts`
build both. `cancelActor` names the principal through
`resolveDisplayPrincipal`, as every serve audit event's `initiatedBy` does, so
the two cannot name a caller differently. The HTTP endpoint's `admin` check
and its `denied` audit are `authorizeCancelRequest` in
`src/cli/commands/serve.ts`.

Over WebSocket, the `workflow.cancel` request (`runId`, optional
`workflowIdOrName` and `reason`) cancels a run in `ActiveRunRegistry` (one
started or resumed over WebSocket, or auto-resumed) or a persisted run:
suspended, or left `running` by an owner that is gone. Scheduled and webhook
runs are held by `ScheduledExecutionService` and `WebhookService` instead, so
they are cancelled over HTTP. It is not gated at
dispatch: it waits for an aborted run, which needs the sync gate for its final
push, so it takes the gate only for the persisted cancel and its push
(`cancelSuspendedRunAndPush`). It finds the persisted run and authorizes the
caller before taking the gate, so a refused or unknown run id never holds it
(swamp-club#2648). The lookup is cheap whatever the caller sends: a run id that
is not a UUID is not found without a repository read, and any other is loaded
from its own run file alone. `workflowIdOrName` is compared with the
found run's workflow rather than resolved first, so an unknown name reads no
workflow files (swamp-club#2729). It authorizes the `run` action on the
workflow the run belongs to, as the server knows it, never the payload's name.
So does the bare `cancel` when its id names a run in the registry rather than
one of the connection's own requests. By design, any principal with `run` on a
workflow may cancel that workflow's runs, including ones other principals
started. The audit event and `cancel_reason` record who did.
`workflow.cancel` checks without replying (`isAuthorized` in
`src/serve/handlers/shared.ts`). A refused caller, a missing run, and a run of
another workflow than the payload names all get the same
`No cancellable run with id <id>` error. The bare `cancel` sends no reply when
it aborts. For one of the connection's own requests it only aborts that
request, which detaches its stream. A refused bare `cancel` of a registered run
gets no reply either, like an unknown id, so it never confirms the run exists
or names its workflow; the denial, including a missing policy snapshot or
principal, goes only to the audit log.

Within one serve process, the cancel serializes with a resume, approve or
reject of the same run through `ActiveRunRegistry.reserve`. That is a claim on
the run id that makes `register` refuse it until released; it is released in a
`finally`. The cancel finds and authorizes the run first, then reserves the id
and reads the run again before it saves, so it never saves over a resume. Only
an allowed caller reserves, so a refused one can neither hold the run nor
learn from the busy reply that it exists (swamp-club#2649). A resume that
registered first is aborted through the registry instead. A resume that read
the run before the cancel re-reads it, finds it cancelled, and refuses.
Approve and reject reserve the run they resolved, so an approval cannot put a
cancelled run back to `suspended` and auto-resume it. An operation refused by
a reservation gets "Another operation on this run is in progress; try again".
A run saves `suspended` before it leaves the registry: it still commits, pushes
and confirms replication. Approve, reject and resume therefore first wait for a
registered run whose record already reads `suspended`, up to
`WINDING_DOWN_GRACE_MS` (`src/serve/settling_runs.ts`), then reserve as before.
Approve and reject wait before the sync gate, which the leaving run needs for
its push, and decide access as the handler will without auditing
(`awaitWindingDownRun`), so a refused caller neither waits nor is audited twice.
A resume still starting also reads `suspended`, so a decision sent then waits the
full grace before it is refused busy.
A local CLI resume or approve, or a second serve instance on a shared
datastore, is not covered by the reservation.

Method runs cancel the same way, with `swamp behavior cancel <behavior> [--all]
[--reason <reason>]`. The named form considers only the named behavior's runs,
never those of another behavior of the same type. (A run an older swamp
registered names no behavior on its tracker row and is matched from its
method-run record or the behavior's lock; see `design/enablers/run-tracker.md`.)
The command SIGTERMs the process that owns the method run and waits up to 10 s
for it to exit before SIGKILL: the 3 s grace the shell step gets, plus time for
the owner to save the cancelled output (`METHOD_OWNER_STOP_GRACE_MS`,
`src/cli/commands/model_cancel.ts`). A process that also owns a running workflow
run, as a workflow step's method run does, gets the workflow cancel grace
instead, so its cleanup steps can run. `--all` stops the owning processes
together, each once. A run its owner finished another way during the wait keeps
that status, and the command reports it as finished before the cancel took
effect (`finished` in `--json`) rather than as cancelled. When the owner is a
workflow run, stopping it cancels the whole run, so every running step of the
run ends, not only the cancelled method run's. On Windows the SIGTERM is a stop
request, as for a workflow cancel (see [Cancellation](#cancellation)). A step's
method run that a cancel stops records `cancelled`, in its method-run output and
its tracker row, as a standalone method run does; the step itself is still
recorded failed (`DefaultStepExecutor`,
`src/domain/workflows/execution_service.ts`). When the owner is killed after its
grace instead, the method-run output it left `running` is cancelled by the
command, with `OWNER_STOPPED_STEP_ERROR`, before the row is completed.
`swamp behavior cancel` never signals a `swamp serve` process. A method run that
serve executes (a workflow step or a direct method run) carries serve's instance
id on its tracker row and serve's pid, so stopping its owner would shut down the
whole server. While that serve is alive, `--all` skips such runs and lists them
(`skipped` in `--json`, always present), and the named form cancels the latest
run serve does not own, listing the rest under `skipped` too, or refuses when
serve owns them all. Cancel a serve-owned step through its workflow run on the
server; a direct method run stops only from the client that started it. A step
row sharing its pid and host with a serve-owned workflow row counts as
serve-owned too, for rows an older serve wrote without an instance id. A
serve-owned run whose serve is a dead process on this host is cancelled
normally, as there is no process left to signal; one of a serve on another host
counts as live until its heartbeat ages out, when it is reaped
(`splitServeOwnedRuns`, `src/cli/commands/model_cancel.ts`). A run no serve owns
that is still going in another container or on another host is refused, or
listed under `notCancelled` by `--all`, and settled once its heartbeat has aged
out (`splitRunsElsewhere`).

### Post-Cancellation Cleanup

When a workflow is cancelled (by `--timeout`, Ctrl+C, or `swamp workflow
cancel`), steps with `always`, `completed` or `failed` dependency conditions
still run, whether the cancellation stopped an in-flight step, interrupted a
level, or found every step so far finished successfully, so cleanup branches
(notifications, resource teardown, metric reporting, rollback) can run. A
serve shutdown is not a cancellation: its abort interrupts the run, which is
continued later, so none of these cleanup steps starts (see Rolling restart in
[serve](serve.md)). The engine evaluates the remaining steps in topological
order:

- Steps whose dependency conditions are met run with a fresh 30-second cleanup
  signal. `always` is true unconditionally; `completed` is true when the
  dependency reached `succeeded` or `failed`. A cleanup step's method
  that the 30 seconds cut off saves its method run `cancelled` with the cause
  `cleanup grace expired`.
- Steps whose conditions are not met (`succeeded` on a failed dependency) are
  skipped.
- An in-flight step stopped by the cancellation signal is marked `failed`. A
  step alone in its level is waited for, so it records the error its stopped
  method reported (for `command/shell`, the killed subprocess's exit). A level
  holding several steps does not wait for them once the cancellation fires, so
  each step it leaves `running` is marked `failed` with reason `cancelled`.
  Their methods go on stopping, and before it saves its cancelled
  record the run waits for them, and for any guard or assert
  `model.method()` call still in flight, until `STEP_STOP_GRACE_MS` (4 s)
  after the cancellation. Each method therefore saves its method run
  `cancelled` before `swamp workflow run` pushes its data and exits. The method
  run's error message is the cause of the cancel (`cancelCause` in
  `src/domain/models/cancel_cause.ts`): `timed out` when the run's `--timeout`
  stopped it, the reason a cancel through serve or the scheduler gave, or
  `aborted` for a cancel that named none. A method
  still running after that keeps its method run `running` (swamp-club#2918),
  as does any method whose owner was killed. The wait counts from the
  cancellation, so a run whose cleanup steps outlast it does not wait at all.
  Nothing settles such a record yet; reaping method runs left `running` by a
  dead owner is swamp-club#2930.
  A method that answers late does not change the step: it stays `failed` with
  reason `cancelled`, while its method run records what the method did.
- A data write a method has already started (`writeResource`, or a file
  writer's save) is waited for past that grace, until
  `DATA_WRITE_STOP_GRACE_MS` (4.75 s) after the cancellation, inside the run so
  it is pushed with the run (`InFlightDataWrites`,
  `src/domain/data/in_flight_data_writes.ts`). A write that starts after the
  run has settled is not waited for: the step's model lock is released in
  teardown, so it would race other writers. A method that does an external side
  effect should therefore write a pending record before it and honour
  `context.signal`.
- A step queued on its model's lock behind a sibling (two steps on one
  behavior instance take turns on its lock) stops waiting when the
  cancellation fires, and a step whose lock arrives after it never starts its
  method: no side effect, no method run. The first Ctrl+C no longer releases
  the model locks of `workflow run`, `workflow resume` or `behavior run`,
  which own their shutdown (`suppressSyncExitOnSignal`): a method still
  running keeps its lock until it settles or the command's teardown releases
  it.
- A second Ctrl+C exits 130, but first waits up to `DATA_WRITE_STOP_GRACE_MS`
  for data writes already started, then releases the command's registered
  locks (bounded), since it skips the teardown that would; a third exits at
  once. The wait never
  pushes: on a remote datastore the record syncs on the next command, and on a
  v3 datastore the uncommitted root unit still loses it.
- Steps, `forEach` iterations and jobs that the interrupted level never started
  (queued behind a `concurrency` limit) are settled at the end of that level as
  if they had been reached: skipped when their `dependsOn` is not met (reason
  `dependency` for a step; a skipped job's steps get `job_skipped`), otherwise
  marked `failed` with reason `cancelled` and no `startedAt`. A `forEach`
  dependency with a queued iteration therefore aggregates to `failed`, and
  cleanup gated on it runs. A `failed`-gated rollback can run for work that
  never started, so it must tolerate having nothing to undo.
- A never-started step that has a `guard` stays `pending` (undecided): its
  guard never decided whether the step's work was already done.
  `succeeded`, `failed`, `completed` and `skipped` are all false for a
  `pending` step, and a `forEach` with an undecided iteration aggregates to
  `running`, so neither a `failed`-gated rollback nor a `succeeded`-gated next
  step runs on it; `always` still does, and so does a `not` condition, which
  is true on a `pending` step. An undecided step remains `pending` in the
  cancelled run's record.
- A step whose guard was being evaluated when the cancellation fired does not
  start and stays undecided, whatever the guard answers: the level may already
  have moved on. A step recorded `running` when its run resumes starts as
  before.
- A started job left with an undecided step still runs its later levels in
  cleanup mode. If nothing in it failed, it ends `unknown`: its outcome is
  ambiguous, so neither a `failed`-gated teardown job nor a `succeeded`-gated
  next job runs on it (a `not` condition does), and it gets no
  `job_completed` event. A job that also had a failure ends `failed`, as
  before.
- A started job finishes the same way whether or not it shares its level: a
  level holding several jobs waits for each started job to run its cleanup
  and reach its outcome. The cancelled record is therefore written once that
  cleanup has finished. Each cleanup level is bounded by its 30-second
  cleanup signal, but a method that ignores its signal delays the record, as
  it would for a job alone in its level.
- A step level reached after the cancellation fired with nothing failed or
  undecided (each earlier step ignored the signal and finished) starts no work,
  whether or not its steps share the level (swamp-club#4149), and neither does
  any later level of that job. A step that is yet to start runs only if it is a
  cleanup step: one that would still run had all the work before the
  cancellation failed (`runsAfterFailure`,
  `src/domain/workflows/abort_settlement.ts`). A step gated on a cleanup step
  that succeeded, or that its guard skipped, counts, whenever that step ran, so
  a teardown chain runs to its end. A step gated on a step skipped by its
  `dependsOn`, or on a work step's success, does not. So a forward step gated
  `succeeded` on a `completed`-gated step counts as cleanup and starts. An
  approval gate or a wait for a signal never counts, whatever gates it, so the
  cancellation does not become a suspended run; a nested workflow that suspends
  at its own gate still does, as it does in cleanup mode. A cleanup step gets
  the cleanup signal, and can read the status of a settled step, unless a step
  of that name ran in another job, whose outcome it keeps. Every
  other step is settled as above, so a resume runs it. A `failed`-gated rollback
  on a settled step runs. A step recorded `running` fails as cancelled rather
  than starting, and a finished step or one re-entering a wait is not decided
  here. In a run another job has suspended, a level entered after the
  cancellation instead leaves every step yet to start pending, whether or not
  its steps share the level, so the resume runs it (swamp-club#4179). A job
  that starts beside the suspended one reaches its first level after the
  cancellation when its forEach expansion reads a vault.
- Across a serve shutdown such a cleanup step, like any cleanup step or cleanup
  job, runs at least once rather than once: it can outlast
  `SHUTDOWN_ABORT_GRACE_MS`, the run write fence then drops its saves, and a
  resume after `workflow recover` can run it again.
- No step is invoked with the cancelled signal (swamp-club#2898). A job level
  reached after the cancellation fired, with a job already succeeded and none
  failed, unknown or running (each earlier job finished despite it, or it landed
  between levels), starts no work, whether or not its jobs share the level
  (swamp-club#4175), and neither does any later level of that run. A job that is
  yet to start runs only if it is a cleanup job: one that would still run had
  all the work before the cancellation failed (`jobRunsAfterFailure`,
  `src/domain/workflows/abort_settlement.ts`). A job gated on a cleanup job that
  succeeded counts, so a teardown chain runs to its end, and a forward job gated
  `succeeded` on a `completed`-gated job counts too and starts. A job gated on a
  work job's success does not. A job holding an approval gate or a wait for a
  signal never counts, whatever gates it, so the cancellation does not become a
  suspended run; a resume runs it. A nested workflow in a cleanup job that
  suspends at its own gate still does, as it does in cleanup mode. A cleanup job
  gets the cleanup signal, and can read the status of a step in a settled job,
  unless a step of that name ran in another job, whose outcome it keeps. Every
  other job is settled as a never-started job, as above, so a resume runs it.
- A job level reached after the cancellation fired when nothing has run yet (the
  run was cancelled before it started) starts nothing, not even a cleanup job,
  since there is nothing to clean up. Its jobs are settled as never-started jobs
  when the run records its cancellation.
- A never-started job settles its steps in dependency order, each as above.
  It stays `pending` while any step is undecided, even when another step was
  cancelled, since nothing in it ran; otherwise it fails when any step failed
  and is skipped when every step was skipped.
- Settled steps and jobs get no `step_failed`, `step_skipped`, `job_skipped`
  or `job_completed` event; the run record carries their outcome, and marks
  each settled step `settledByAbort`.
- `workflow resume` applies the same step- and job-level cleanup when its own
  cancellation interrupts a level: later job levels run with the cleanup
  signal, and it settles never-started steps and jobs the same way
  (swamp-club#2550). A job that failed before the resume counts once the
  resume reaches its level. A job the run was suspended in is unfinished work:
  one in a later level runs with the cleanup signal when its level is reached.
  One the cancellation kept from starting (the abort fired before its level,
  or while it was queued behind `concurrency`) is settled when its level
  ends, so it never stays `running` in the cancelled record (swamp-club#2597),
  alone in its level or not (swamp-club#2898).
  Its pending steps are settled as a never-started job's, then the job ends
  `failed` when a step failed and that failure was not allowed, `unknown`
  while a guarded step is undecided, otherwise `succeeded`. A `failed` or
  `unknown` job starts cleanup mode, so an `always` or `completed` teardown on
  it runs only after it is settled, never ahead of approved work still
  recorded as running. The same holds for a job a failed run left `running`
  when a `--from` resume is cancelled before reaching it (a retry refuses a
  run with a pending step).
- A resume of the run runs the work its abort settled, as it would have run
  the `pending` records. This holds for a plain resume, one after `workflow
  recover` or an approval, and a retry or `--from`. Each settled step is reset
  to `pending` record by record, so a step with the same name in another job
  is left alone, and a finished job holding one is walked again. So is a job
  the cancellation ended `unknown` with an undecided step. A step or job that
  cleanup skipped on its `dependsOn` never ran, so it counts as settled too
  and is evaluated again: a `succeeded`-gated dependent of a cancelled or
  undecided step runs once that step succeeds. Cleanup that already ran for
  that work is not run again: when cleanup suspends at a gate after settling
  a job the resume never started, a later resume runs that job's approved
  work after the cleanup's earlier steps already ran. A retry still needs
  every step finished, so a failed run with an undecided step is resumed with
  `--from`.
- A step that already failed stays failed on resume. When resume walks its job
  again, the job ends `failed` unless that failure was allowed, so the run
  ends `failed` and can be retried. An in-flight step the cancellation stopped
  is such a step.
- A level that suspends at an approval gate keeps its queued steps `pending`,
  so the run can be resumed.

The same applies after a normal step failure without cancellation. Steps with
`always` or `completed` conditions in later topological levels run instead of
being skipped.

The `--timeout` flag kills in-flight subprocesses when the deadline passes,
then runs cleanup steps. Values above about 24.8 days are rejected, because Deno
fires a longer timer after 1 ms (`parseTimerDuration`,
`src/cli/duration_parser.ts`).

Every abort of a `command/shell` step (`--timeout`, the step's own `timeout`,
Ctrl-C, `swamp workflow cancel`, serve shutdown) sends SIGTERM, then SIGKILL
after a 3 s grace to whatever is still alive. The step settles once that is
done, so it takes no longer than the grace however the command handles SIGTERM
(`executeProcess`, `src/infrastructure/process/process_executor.ts`). What is
signalled depends on whether swamp has a controlling terminal
(`src/infrastructure/process/process_group_policy.ts`):

- **No terminal (CI, agents, system services), and always under `swamp serve`
  and the worker `exec-dispatch` runner**: the command runs in its own session
  and process group, and the whole group is signalled, so nothing the step
  started outlives it. As a consequence, a step cannot open `/dev/tty`.
  Prompts that need it (a `sudo` password, an ssh host key) fail instead of
  waiting; use `sudo -S` or askpass, ssh `BatchMode`, or credential helpers.
  Any group whose command is still running, or is being terminated, when
  swamp calls `Deno.exit` gets SIGKILL, and an offline cancel sends SIGKILL
  to the groups of the process it stops. The
  groups are outside swamp's own process group, so a supervisor that
  SIGKILLs swamp or its group directly (`timeout -s KILL`, `kill -9 -- -pgid`)
  leaves them running; stop swamp with SIGTERM or SIGINT so it terminates
  them. In a container, run swamp under an init so the processes it kills
  are reaped: Linux re-parents them to PID 1, and swamp waits only on the
  children it spawned itself. A zombie still counts as a group member, so
  without an init every cancel also waits the full grace. The official image
  runs swamp under its base image's tini as a child subreaper
  (`/tini -s -- swamp`); an image that runs swamp directly needs
  `docker run --init` or tini. `swamp serve` and `swamp worker connect` log a
  warning (log mode only) when they run as PID 1 on Linux.
- **Interactive terminal**: the command stays in the terminal's foreground
  group, so it keeps `/dev/tty` prompts, and Ctrl-C reaches every process it
  started. A timeout or offline cancel signals only the direct child, so its
  own children can outlive the step.
- **Windows**: `taskkill /T /F` ends the whole tree. The command also runs in
  a kill-on-close Job Object (`attachProcessJob`,
  `src/infrastructure/process/windows_job.ts`). Windows has no signal another
  process can catch: only a stop request from swamp itself (see
  [Cancellation](#cancellation)) lets swamp stop gracefully, and every other
  stop from outside — a service manager, Task Manager, a supervisor's kill —
  ends swamp outright. Its job handles close
  with it, and each job ends the command it held. An abort ends the
  job too, reaching descendants whose parent already exited. A command that
  exits on its own has its job released first, so what it backgrounded keeps
  running. When a job cannot be made, the command runs without one. The job
  is attached just after the spawn, as Deno cannot spawn suspended: a process
  the command starts within that instant is outside it, though an abort's
  `taskkill /T` still reaches it.

A step whose command exits on its own is never signalled: anything it
deliberately backgrounded keeps running. Deno reports an exit slightly after it
happens, so swamp asks the kernel whether the command has exited before it
signals anything, on an abort and when swamp itself exits (`hasChildExited`,
`src/infrastructure/runtime/process.ts`).

### Recovery

When a serve instance crashes during a run, or a run's owning process dies, the
run is marked `interrupted` and its in-flight steps `unknown`. An `unknown` step was running at crash time, so
its outcome is unclear: it may have completed externally without Swamp
recording the result.

**Runs a serve shutdown aborted.** Shutdown aborts the runs its drain left, so
each has already settled itself `cancelled` by the time it is marked
`interrupted("server_shutdown")`: the step that was in flight is `failed`, not
`running`. `WorkflowRun.interrupt` therefore also marks `unknown` every failed
step the abort stopped (`stoppedByAbort`), and marks its job `unknown`, so
recovery treats it as any other in-flight step (swamp-club#3369). That covers a
model method the abort stopped and a nested workflow step, whether its child
was mid-step or was launched with the abort already fired. Steps and jobs the
abort settled without starting keep `settledByAbort`, and the resume reopens
them. A step that failed on its own before the abort stays `failed`. The
nested run stays `cancelled`: the parent's step starts a new one when it runs
again. Cleanup steps that ran after the abort are not run a second time.

A run waiting at a gate in one job while a step of another was cut off is
interrupted the same way, and keeps its wait. A signal for it is still accepted
and applied once the run is put back; an approval, a rejection and a cancel are
refused until then.

The rule is `interrupt`'s, not the shutdown's, so it holds for every interrupt:
a run whose owner died after its abort stopped a step but before it recorded
its cancellation (`interruptOrphaned`: the crash reaper, a dead peer
instance, `run doctor --fix`, `workflow recover`) gets the same `unknown`
step. That includes a step a user's `workflow cancel` stopped. Recovery is
asked for, and an unguarded step needs `--acknowledge-unknown`, so nothing
re-runs it unasked.

**Step-boundary checkpoints:** the run is saved each time a step starts and
each time it reaches a terminal state (succeeded, failed, skipped), not only at
topological level boundaries, so a crash mid-level keeps that level's completed
steps, and a step that was running when the process died is recorded `running`
and becomes `unknown`, never `pending`, when the run is interrupted. A record
written by a swamp that did not save step starts, or a kill that beat the save,
can still show the in-flight step `pending`. So when a dead owner's run is
interrupted (`WorkflowRun.interruptOrphaned`), a job left `running` with no step
recorded `running` has its `pending` steps marked `unknown` too, and recovery
asks before re-running them.
On v3 a step's start is not carried by the whole record (swamp-club#4319): each
start commits a small `StepStart` before the step runs, and the run's start
journal is read with its record wherever a dead owner's run is interrupted
(`workflow recover`, `run doctor --fix`, the boot reaper, a dead peer instance).
A step the journal shows started reads as `unknown` when the record shows it
`pending`, does not hold it yet (a `forEach` iteration), or holds it from an
older start. `workflow history get` and `workflow cancel` read a running run's
journal too (`WorkflowRun.applyStepStarts`): there such a step reads `running`,
as the record showed before starts were committed apart from it, so a cancel of
a dead owner's run fails it with the owner-stopped error. A start older than the
run's last resume (`resumedAt` on the record) belongs to an attempt the resume
reset and is left out. Only recovery marks a started step `unknown`. A step whose start cannot be committed never runs: it stays
`pending`, no further step starts (cleanup steps included), steps already
running finish, and the run fails with exit 75 (or `datastore_v3_commit_may_land`,
exit 1, when an earlier effectful commit may have landed), naming `workflow resume` or, if
its failed record did not commit either, `workflow recover`. An offline team
member's start waits in its outbox; a recovery on that machine puts it back
before it reads the journal. See decision 6 in `design/enablers/datastores.md`.
Every save of the run the executor is driving goes through its `saveRun`
(settling an orphaned nested run on resume saves that child directly), and
`saveRun` honours a run write fence (`RunWriteFence`, `src/domain/workflows/run_write_fence.ts`): once another
owner closes it for a run, as serve's shutdown does for the runs it interrupts,
the executor stops saving that run's record, so a step that answers after the
abort cannot put the interrupted record back to `running` (swamp-club#4101).
The repository asks the fence again just before it writes the file, since
closing a run's signal waits can stall a save past the owner's wait, and a
closed fence there writes nothing. Each save's v3 commit is withdrawn if the
owner has taken the run over by the time it reaches the partition's lock
(swamp-club#4171).
A nested workflow's child service shares the parent's fence, but only run ids
that were closed are refused, and shutdown closes only the top-level runs.

**Run plan identity:** at run start, the run plan records two fingerprints: one
of the definition as loaded from disk (`definitionFingerprint`), and one of the
evaluated workflow (`fingerprint`), whose per-run snapshot is stored in
`.swamp/workflows-evaluated/runs/{runId}/`. Evaluation resolves expressions such
as `inputs.*`, so the evaluated fingerprint also changes with the run's inputs.
The snapshot shares its run's lifetime: `swamp run gc` removes it with the run
(and sweeps orphaned snapshots older than retention), and `swamp workflow
delete` removes the snapshots of the runs it deletes.
On recovery, the current definition's fingerprint is compared with the stored
definition fingerprint. If they differ, recovery is refused, and the refusal
tells the operator to start a new run with `swamp workflow run`. There is no
way yet to continue the interrupted run itself: `resume --from` accepts failed
runs, not interrupted ones (swamp-club#2443).

A run recorded before runs stored a definition fingerprint has only the
evaluated one. Recovery compares that with the current definition, which matches
only when evaluation left the definition unchanged, and refuses on any
difference, with the same next step, because a difference cannot be told apart
from a changed definition. A run re-saved by an older swamp loses its definition
fingerprint, because older versions drop run-plan keys they do not know, and is
handled the same way. Runs started with `--last-evaluated` record no run plan,
and recovery skips the check for them. For such a run, the resume that
`workflow recover` prints still runs the suspended-run
[structure check](#resume-from-failed-step---from). If the workflow changed
shape, that resume refuses and the run, now `suspended`, has to be cancelled,
or the change reverted when serve started it.
Recover itself does not run the check: an interrupted run cannot be cancelled,
and `recover --assess-only` would disagree with it.

**Recovery assessment (`swamp workflow recover --assess-only`):** classifies
each `unknown` step as auto-recoverable (it has a `guard` expression) or
requires-acknowledgement (no guard). A guarded step is safe to re-run, because
the guard skips it if the work was already done. A step is looked up in its own
job, and a forEach iteration is judged by the guard of the step it was expanded
from (the step run's `forEachTemplate`). A step run that matches no step of its
job, such as an iteration stored without `forEachTemplate`, requires
acknowledgement.

**Recovery flow:**

1. `swamp workflow recover <workflow>` (a workflow name or ID) assesses the
   interrupted run. If every unknown step has a guard and the fingerprints
   match, it resets unknown steps to `pending` and moves the run to
   `suspended`.
2. `swamp workflow resume <workflow> --run <id>` re-enters the executor. Each
   reset step's guard is evaluated: truthy (the work finished before the crash)
   skips the step, otherwise it runs again.

A run that still holds an approval or signal wait of its own is not resumed:
the reset leaves it `suspended` as it was before the interruption, not marked
`recovered`, and `workflow recover` says so. Its decision or signal wakes it as
usual, under `autoResume`, and the reset steps run with that resume.

When unknown steps have no guards, `--acknowledge-unknown` accepts the risk of
re-running steps whose external side effects may already have happened.

Both forms of the command run `workflowRecover`
(`src/libswamp/workflows/recover.ts`). `--server <url>` sends a
`workflow.recover` request, which needs `run` on the workflow, also to assess.
On a v3 datastore it is the only way to recover while serve runs, because serve
holds the writer lease. Unlike `resume`, only the flag sends it to serve, never
an address from the environment or `.swamp.yaml`, so a recovery that works on
the local repository does not move. Serve does not recover a run a team member
drives: the refusal names the command to run in that member's checkout. A local
`--assess-only` opens the repository read-only, so it takes no writer lease.

**Automatic continuation by serve (swamp-club#4693):** serve runs the same
recovery itself, without an operator, when the rule above needs no
acknowledgement. Only a run serve interrupted is a candidate: the boot reaper,
reconciliation of a dead peer and the shutdown interrupt stamp the run with
`continuableSince`, and only on a run serve drove (a recorded triggering
principal or serve instance id). A run left interrupted by an older swamp, or
one only a local CLI ever drove, carries no stamp and is never continued. A
serve-started run a local CLI resumed keeps its triggering principal, so it is
stamped and judged like any other.

**Parked runs (swamp-club#4737):** a planned serve restart parks its runs
rather than cutting them off. The run's handover (`RunHandover`,
`src/domain/workflows/run_handover.ts`) stops the engine starting new work,
the steps in flight finish, and `WorkflowRun.park` records the run
`interrupted` with reason `server_restart` (`SERVER_RESTART_REASON`) at that
step boundary: no step `unknown`, pending work left pending, open jobs left
open as a suspension leaves them. A park refuses a run with a step still
running. `isParked` reads such a run, and `parker` names the process that
parked it and the last event seq it streamed (in the run's tags, so an older
binary reads the record unchanged). A parent waiting on a nested run parks
with its child, the step left waiting on the child; the child is continued
first and the parent follows once it has settled (`nested_run_unsettled` is
retried). A fan-out job parks with its frozen plan, its finished lanes kept
and its unstarted lanes pending. A parked run has nothing to re-run, so the
verdict below continues it unless `autoContinue` is off, the definition or
fan-out plan changed, or no pool is available. Its continuation does not count
toward `continued_too_often`. Serve continues it only once the process that
parked it has gone. A step still running when the drain timeout ends is
interrupted as before and judged by the rule below.
`decideAutoContinuation` (`src/domain/workflows/auto_continuation.ts`) judges
each candidate and continues it, or refuses with one of these reasons:

- `workflow_missing`: the workflow no longer exists.
- `not_serve_driven`: the run was not started through serve.
- `opted_out`: the workflow sets `autoContinue: false`. The field is on by
  default and sits outside the definition fingerprint, so toggling it never
  reads as a changed definition. It is separate from `autoResume`, which is
  off by default and governs resuming after approvals and signal waits.
- `continued_too_often`: the run was continued
  `MAX_CONSECUTIVE_AUTO_CONTINUATIONS` (3) times in a row with no step
  finishing in between, so a step that takes serve down with it cannot loop
  across restarts. A step that finishes after a continuation clears the count,
  and so does a manual recover.
- `definition_changed`, `unguarded_step`: the recovery assessment above.
- `fan_out_changed`: the fan-out plan or worker selector no longer matches, or
  no worker pool is available.
- `nested_run_unsettled`: a nested run the run waits on is still open.
- `launch_refused`: serve's own resume refused the launch.
- `cancel_requested`: someone asked the run to stop since it last started or
  resumed. Every cancel of a workflow run serve drives (the cancel handler,
  cancel-all, the max-run-duration timer, a client's dropped connection, a
  webhook or cron run's cancel) aborts the run at once and writes a cancel
  record with the run's continuation claims (`continuations/<runId>/cancel`)
  beside it, so a cancel that has not settled when serve crashes is not lost.
  The write is best effort and never holds up the abort or shutdown: it has a
  5 s deadline, and a write that fails or passes it is logged and dropped. The
  shutdown abort writes none: its runs are the ones meant to continue. A later
  manual resume of the run overrides the record.

Serve judges every candidate at boot (after the pending-run replay and before
the schedule catch-up) and when a team leader takes over (after its own
replay), and the runs a reconciliation tick interrupts as it interrupts them.
A pass defers a run it cannot settle yet: its copy is behind the datastore, a
live peer holds its claim, its nested run is still open, or the launch failed
for a fault such as a full registry. Serve keeps the deferred runs (at most
10,000) and the continuation sweep judges just those again on each pass, read
by id rather than by scanning history; a full pass at boot or lead replaces the
set. A launch fault is reported once per interruption, however often it is
retried. Followers never continue a run. A launch the resume refuses for a definite reason (a run
started through a delegation that has ended) is recorded as `launch_refused`
and stands like any other refusal. A continuation claims the interrupted record
(`suspensionKeyOf` of the interrupted run) and compares the copy with the
datastore before `recover` resets anything. Two instances, or the old and new
process of a rolling restart, therefore never both continue one interruption.
The claim is kept while the continued run runs, so a peer holding the same
stale copy is refused even where record currency cannot be checked, and is
released when the continuation ends. It is never taken over from another
holder: a filesystem datastore keeps no heartbeats, so every peer reads as dead
there. A claim held by a live serve, a serve of unknown liveness, an operator's
`swamp workflow recover` or the same serve's own racing write defers the run;
only one held by a serve known dead leaves that interruption to the operator,
and serve logs that once, naming the holder and the recover command; one that died after it leaves the run
`recoveredAutomatically`, which the continuation sweep finishes. The resume then runs
under the same run id through the serve resume launcher, under the run's
recorded principal and vault scope, with every refusal a resume already has
(such as a run started through a delegation that has ended). A run serve
recovered but did not resume before it stopped is `recoveredAutomatically`,
and the continuation sweep finishes it under `autoContinue`. A run with a wait
of its own is only reset: serve puts it back to `suspended`, settles its tracker
row, and leaves the resume to the wait. A run reset by
`swamp workflow recover` still waits for its operator. `swamp workflow recover`
takes the same claim before it resets anything. Serve keeps that claim for the
whole continued run, so recover refuses while the holder is a serve whose
heartbeat is current, whatever the claim's age. Any other holder (one that
reads dead or unknown, as every serve on a filesystem datastore does) it waits
on while the claim is under five minutes old, naming the seconds left, and
takes over an older one, saying so
(`tookOverFrom` in `--json`). A recover that fails, its commit included,
releases its claim when the run still reads interrupted on the claimed key; once
its reset has reached the record, which may not be published yet, the claim
stays. A recover through serve claims as the same holder as that serve's own
continuation, so there the active run registry's reservation of the run id keeps
the two apart: each holds it while it claims and saves, and the other refuses or
defers. A claim of its own serve is judged by age alone. A local command's claim left on the interrupted record (a recover
killed before it could release, or a reset not yet published) defers the run
while it is under five minutes old. After that, where serve's copy of the run
is current, serve leaves the run to the operator and logs that once with the
recover command, which takes the claim over by then. So a refusal serve writes
never lands over an operator's recover. Without a shared claim store neither
one continuer nor a recorded cancel can be guaranteed, so serve continues
nothing automatically there and logs that once. A continued scheduled
run holds off its workflow's next fire, and a replayed run of it waits, until
it ends. Serve keeps the continued scheduled runs itself and hands every
scheduler it builds a check over them (`continuing` in the scheduler's deps),
so a reload, turning scheduling off and on, or a scheduler started after the
continuation still sees the run. A continued webhook run
does not count against its route's `maxConcurrentRuns`, because its delivery
was admitted before the restart.

The run records the outcome in `autoContinuation`: the continuation (time,
interruption reason, reset steps, consecutive count) or the refusal (reason,
steps, operator message). A refusal is written once per interruption, under
the same claim and currency check, so it never lands over an operator's
recover. It stands for that interruption: lifting its cause later (turning
`autoContinue` back on, reverting the definition) leaves the run to the
operator, except `nested_run_unsettled`: the run is deferred, and the
continuation sweep judges it again until the nested run settles on its own
(`refusalIsRetried`). The audit log records `workflow.auto_continue`,
`workflow.auto_continue_refused` and `workflow.auto_continue_failed`. The
serve log names each refused run and step, with the
`swamp workflow recover` command to decide it. `swamp run history` shows
the interruption reason and `[CONTINUED]`, and `workflow history get` and the
dashboard run view show both.

**Non-goals:** recovery does not promise exactly-once execution. A crash can
happen after an external side effect succeeds but before Swamp records the step
as complete. The `unknown` status makes this visible.

## Domain Events

The WorkflowRepository and WorkflowRunRepository emit domain events:

**Workflow Events:**

- `WorkflowCreated`: a new workflow is created with `workflow create`
- `WorkflowUpdated`: a workflow definition is modified
- `WorkflowDeleted`: a workflow is deleted

**WorkflowRun Events:**

- `WorkflowRunStarted`: `workflow run` begins execution
- `WorkflowRunCompleted`: a workflow run completes successfully
- `WorkflowRunFailed`: a workflow run fails

The RepoIndexService subscribes to these events (currently a no-op
implementation). See [repo](../surfaces/repo.md) for more on domain events.

## Per-Method Telemetry

A workflow run emits one parent telemetry entry for the outer
`swamp workflow run` invocation. It also emits one child entry per workflow YAML
step that resolves to a method. Each child links to the parent through
`parentInvocationId` and carries a `workflowContext` block:

```yaml
workflowContext:
  workflowName: deploy
  runId: <workflow-run-uuid>
  jobName: build
  stepName: validate-config
  modelType: command/shell
  executor: loopback
```

Children use the same `cli_invocation` event shape as a direct `swamp model
method run <name> <method>` invocation: `command="model"`,
`subcommand="method"`, `args=["run", <modelName>, <methodName>]` and
`commandPath=["model", "method", "run"]`. Analytics that group by command or
method therefore count direct and workflow-internal invocations the same way.
Children carry no `commandSpelling`, because no root word was typed for them;
a direct invocation records the word typed (swamp-club#3411).
Per-executor and per-behavior-type queries read `workflowContext` directly,
without joining through the parent.

A child also carries the step's type as a top-level `modelType`, as do direct
method runs from the CLI and serve's API, so one field counts a behavior type's
runs wherever they happen. A direct run of an integration or group sends its
type label in place of its name and its errors without text, as workflow
children and serve do.

### Failure Semantics

- A step that fails after `method_executing` was yielded records an error child
  entry with the measured duration.
- A step that fails before `method_executing` (behavior lookup failure, vault
  expression resolution failure, vary-key validation failure, env-var
  validation) records a synthesized child entry with `durationMs = 0`. The
  method was never invoked, so its duration is zero. Dashboards that filter
  out zero-duration entries will hide these validation failures; this is
  expected.
- A step with `allowFailure: true` records `error` in the child entry (the
  method outcome). The parent records the overall workflow outcome: `success`
  if there were no unallowed failures. Joining
  `child.error_category × parent.success` on `parentInvocationId` shows how
  many failures were allowed, without changing the entry shape.

### V1 Limitations

- **Workflow-step granularity only.** Follow-up calls inside
  `DefaultMethodExecutionService.execute` (e.g. a method that internally
  invokes another method) are not captured as separate child entries. The
  workflow step is the unit of measurement.
- **Workflow-task steps** (steps whose task is a nested workflow) emit no child
  entry of their own. The nested workflow's method steps produce child
  entries linked to the same parent CLI invocation. At any nesting depth, those
  entries carry the top-level run's `workflowName` and `runId`, with the nested
  workflow's own `jobName` and `stepName`. The bridge pairs a step's
  `method_executing` with its terminal event by the run that owns the step as
  well as its job and step names. So a nested step whose names repeat those of
  a step running concurrently in the parent, or in a sibling nested run, still
  records its own entry. That owning-run id is on the domain step events only;
  it is not part of the published workflow run event stream.
- **Failures before workflow validation** (e.g. workflow not found, input
  schema validation) produce no child entry, because no method was resolved.
- **Cancellation** during a method invocation (AbortSignal, timeout) records
  the in-flight method as an error child entry through the bridge's finalize
  path, with a synthetic "workflow run terminated before completion" message.

The bridge lives in `src/libswamp/workflows/telemetry_bridge.ts`. The domain
`step_failed` event has optional `modelName` and `methodName` fields, set only
at the method failure site. Other yield sites (nesting depth, cycle
detection, nested-workflow failure) leave them undefined, so the bridge can tell
structural failures from method failures.

### Runs Executed by `swamp serve`

Scheduled, webhook, and API-triggered runs record the same parent and child
entries as an interactive `swamp workflow run`, with two differences.

**The parent is the run, not the process.** The CLI allocates one invocation id
per process, because one CLI process is one invocation. A daemon's own
process-level entry is not written until it exits, possibly weeks later, so
children attached to it would have a dangling `parentInvocationId` for its whole
uptime. Instead, each serve-executed run forks its own service
(`TelemetryService.forkForRun`) and records a per-run parent shaped like the
`swamp workflow run` invocation it stands in for, with the workflow name in
`args` as the CLI sends it.

**Entries carry a `triggerSource`** of `schedule`, `webhook`, or `api`.
Interactive runs leave it unset, so their events are unchanged. The field is
not called `source` because the telemetry backend derives a field by that name
from the recorded command, and reusing it would mix two separately owned
concerns.

A run reports failure through its event stream, not by throwing: input
validation, a failed step, and cancellation all return normally. So the outcome
is read from the stream, and a run that did not reach `succeeded` records an
error parent. This matters because only successful invocations are counted
downstream.

The composition lives in `src/serve/telemetry.ts`. The sink is passed through
`executeWorkflowWithLocks` in `src/serve/deps.ts`, the single path all three
trigger types share. Callers that supply no trigger source (libswamp consumers,
tests) produce no telemetry.
