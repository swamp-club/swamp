---
audience: maintainer
enables: [workflows, behaviors]
last-verified: 2026-08-28 @ 3d5955a9
---

# Run Tracker

A local SQLite subsystem that tracks in-flight method and workflow runs.

## Problem

`behavior run` writes a `ModelOutput` YAML file with `status: "running"` at
start and updates it when the run ends. If the process dies (OOM, SIGKILL,
power failure), the YAML stays "running" and nothing notices.

## Solution

A SQLite database at `.swamp/run_tracker.db` owns the in-flight lifecycle.
Output YAMLs are written once, in their terminal state. This write-once rule
keeps the `findAllGlobalSince()` mtime pre-filter working.

**Known limit:** write-once holds for top-level `modelMethodRun()`
(`src/libswamp/models/run.ts`). Nested `context.runModel()` calls go through
`DefaultMethodExecutionService.execute`, which still saves a
`status: "running"` output YAML first so the child's id can serve as
`parentOutputId` (`src/domain/models/method_execution_service.ts`). A crash
mid-child leaves that YAML in `running`.

### Schema

```sql
CREATE TABLE active_runs (
  id            TEXT PRIMARY KEY,
  run_kind      TEXT NOT NULL,        -- 'model_method' | 'workflow'
  model_type    TEXT,
  definition_id TEXT,                 -- method runs only; NULL before schema v5
  method_name   TEXT,
  workflow_name TEXT,
  pid           INTEGER NOT NULL,
  hostname      TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  heartbeat_at  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'running',
  completed_at  TEXT,
  cancel_reason TEXT,
  initiated_by  TEXT,
  instance_id   TEXT,                 -- owning serve instance (HA)
  host_identity TEXT,                 -- owner's hostname + pid namespace; NULL before schema v7
  auto_continued TEXT,                -- interrupt reason serve continued the run from; NULL before schema v9
  owner_start_time TEXT               -- registering process's start time; NULL before schema v10 or where unreadable
);
CREATE INDEX idx_active_runs_status    ON active_runs(status);
CREATE INDEX idx_active_runs_heartbeat ON active_runs(heartbeat_at);

CREATE TABLE pending_runs (             -- queued webhook/cron fires
  id                   TEXT PRIMARY KEY,
  source               TEXT NOT NULL,
  workflow_id_or_name  TEXT NOT NULL,
  payload              TEXT,
  route                TEXT,
  traceparent          TEXT,
  tracestate           TEXT,
  created_at           TEXT NOT NULL
);
```

(`src/infrastructure/persistence/run_tracker_store.ts`.) A method-run row
records the definition it executes in `definition_id`, and
`swamp behavior cancel <behavior>` selects a behavior's runs by it, never by
`model_type` alone. A row an older swamp registered has none, and is
attributed from what its run left behind (`findMethodRunsOfModel`,
`src/cli/commands/model_cancel.ts`): its method-run record, which a workflow
step saves while it runs and which carries the definition id; failing that,
the behavior's own lock, which a mutating direct run holds, when the row's
process holds it and runs no other method. A row neither places (a direct run
of a method that does not mutate takes no lock) is no behavior's, and only
`swamp behavior cancel --all` stops it. On a v3 datastore, bound directly or
as a team member's checkout of serve's datastore, the run's owner holds the
checkout's writer for the whole run, so `behavior cancel` reads
the rows and records through a read-only open, stops the owners, and takes
the writer only to settle a method-run record an owner died without saving
(swamp-club#4295). The
`run_tracker_meta` table holds the schema version. Terminal rows older than 7
days are purged at startup, except a workflow or method row reaped
`interrupted` with no reason (`cancel_reason` null): its workflow or method run
record may still say `running`, and the row is the evidence that settles it
(see Dead owner below). Once the record is
settled, `markSettled` stores a reason and the row is purged as usual. When
serve continues an interrupted run by itself (swamp-club#4693), the automatic
`recover` stores the interrupt reason in `auto_continued` (`markAutoContinued`).
No later status change clears it, so `swamp run history` shows `[CONTINUED]`
after the run ends. An interrupted row's `cancel_reason` is shown beside its
status. An
unsettled row is still purged once it is 90 days old, so no path that fails
to settle it keeps it forever. `swamp run gc` removes older records on demand:
30-day default, `--older-than`, `--dry-run`, `--workflow`, `--server`
(`src/cli/commands/run_gc.ts`, protocol `run.gc`).

### Lifecycle

1. **Register**: on start, INSERT with `pid`, `hostname`,
   `heartbeat_at = now`, `status = 'running'`.
2. **Heartbeat**: every 30s, `UPDATE heartbeat_at = now WHERE id = ?`, for a
   `running` row and for an `interrupted` one with no reason yet: an owner whose
   row was reaped while it still ran keeps beating, so the checks that go by
   heartbeat do not read it as gone. A serve boot still trusts the reaped row.
3. **Complete**: on success, failure, cancel or suspend, UPDATE status, guarded
   by `AND status IN ('running', 'suspended')` against TOCTOU races. A
   cancelled method run's owner completes its own row with the cause of the
   cancel when the abort named one (`timed out`, `cleanup grace expired`, or
   the reason a cancel through serve or the scheduler gave; see `cancelCause`
   in `src/domain/models/cancel_cause.ts`), and without a reason for a plain
   abort. `swamp behavior cancel` stops its run with a plain abort, so it then
   records its `--reason` with `recordCancelReason`, which only fills the
   reason on a `cancelled` row that has none.
   A run ended by something other than its owner, such as a cancel, a reject
   or a supersede of a suspended run, or the cancel of a nested run whose
   parent moved on, has a `suspended` row, or an `interrupted` one when it was
   recovered after a crash. `closeWithRecord` gives such a row the status its
   record ended with. On a v3 datastore it takes effect once the record's change
   commits (`whenRunCommits`, given to the store where it is opened), at the
   next checkpoint for a run that a long `workflow run` supersedes, and never
   when the commit fails, so history does not say a run ended that is still
   suspended. `complete` keeps
   ignoring an `interrupted` row: a run serve's shutdown aborts still reports
   itself `cancelled` after its row was marked `interrupted`, and must stay
   resumable.
   `swamp serve` shutdown completes the row of each workflow run it aborts as
   `interrupted` with reason `server_shutdown`, whether or not it could save
   or push the run's record (`interruptShutdownRuns`,
   `src/serve/shutdown_interrupt.ts`). A row left `running` would make the
   next boot's reaper skip the run as still running (swamp-club#3958).
   A run a planned restart parked at a step boundary instead completes its
   row as `interrupted` with reason `server_restart`, written by the engine as
   it parks the run (swamp-club#4737).
4. **Reap**: find rows with a heartbeat older than 90s. Where the row's pid can be
   checked (see Placement below), check the process first; elsewhere, use the
   TTL alone. Reaped
   runs become `interrupted`, not `failed`, so they are eligible for checkpoint
   recovery. Reaping runs at `swamp serve` boot, `swamp behavior run`,
   `swamp behavior cancel`, and `swamp run doctor --fix` (local or via the
   `run.doctor` handler), not on every CLI call (`reapStaleRuns` callers in
   `src/cli/commands/` and `src/serve/handlers/admin_handlers.ts`). The
   continuous reconciler also reconciles YAML workflow-run records from dead
   remote instances whose heartbeats are gone. `run.doctor` judges each
   `running` record of another instance with `ownerGoneDecider`
   (`src/serve/suspended_run_cancel.ts`), as a cancel does: by the pid of a
   tracker row from this host when there is one, and otherwise by a missing
   heartbeat, which counts only while this instance's own heartbeat is in the
   control plane. Without a control-plane-capable datastore serve records no
   heartbeats, so a record with no row from this host is left alone rather
   than read as orphaned, and a live run of another serve instance on the same
   repo is never interrupted (swamp-club#3059). In team mode on a v3
   datastore the leader judges another serve instance's runs by whether it
   leads, not by its heartbeat: only the leader runs work, so a run any
   other instance left `running` is settled, and a tracker row another
   instance left is judged rather than trusted (swamp-club#4096,
   `teamModeRunLiveness`). Local
   `swamp run doctor` also counts a running row as stale as soon as its owner
   is a dead process on this host (`findDeadProcessRuns`), without waiting
   for the TTL, and with `--fix` reaps it through `reapDeadProcessRuns`.
   That dead-process check also takes a row of another serve instance when
   the row's `host_identity` (hostname plus pid namespace, stamped by the
   owning process at register and resume) equals this process's: serve's
   instance id is new each start, so without it a serve restarted after
   `kill -9` would trust its own killed row as still running until the TTL
   passed. On Linux a row is stamped only when the pid namespace can be
   read, since a bare hostname is shared by sibling containers. A row
   with no host identity keeps the instance-id rule.
   **Placement.** Containers can share a hostname and the repository directory
   but not their pids, so a pid is looked up only for a row placed `here`
   (`ActiveRun.placementFrom`): the same hostname and the same pid namespace,
   or a row that names no namespace (an older swamp, or not Linux). Only the
   namespace part of `host_identity` is compared, so a run registered after the
   machine was renamed is still placed `here`. One registered before the rename
   carries the old hostname. On macOS, which can rename a machine as it changes
   networks, it is still placed `here` when a live process has its pid and its
   `owner_start_time`: a start in wall-clock microseconds names one process on
   any machine (`seenHere`, `run_tracker_store.ts`). A process once proven stays
   proven for the life of the command, so a cancel that stops it still settles
   it. Linux records ticks after boot, which two machines can share, so there,
   and once the process has gone, such a run is placed on another host: its
   heartbeat then decides what serve's reaps, `LeftRunSweep` and the cancels do
   with it, and `run doctor` leaves it alone. `judgeTrackedOwner`
   (`src/domain/models/tracked_owner.ts`) is the one judgment every reap,
   doctor, recover, resume, nested cascade and cancel uses: `here` by process,
   `other_namespace` by heartbeat age against the 90s TTL, and `other_host`
   not at all, which leaves it to that host and to serve's reaps
   (swamp-club#6628). Two machines given the same fixed hostname that both run
   swamp outside a container have the same identity and are not told apart.
   A pid alone does not name a process: a serve restarted in a container
   with an init process is given its predecessor's pid again. Every check
   that judges a row's owner on this host therefore also compares the
   row's `owner_start_time`, stamped by the owning process at register and
   resume, with the start time of the process now holding that pid
   (`trackedOwnerGone`, `src/domain/models/tracked_owner.ts`). A live pid
   under another start time is a dead owner, and so is a row naming this
   process's own pid under another start time. A row with no start time
   (an older swamp, or a platform where it cannot be read, such as Windows)
   that names this process's pid is a dead owner only when it carries a
   serve instance id other than this process's. An unreadable start time
   never proves an owner gone, so presence of the pid decides, as before.
   The reaper's fallback for a run record with no tracker row stays pid
   only.
7. **Dead owner**: a process killed without running its cleanup (a second
   Ctrl-C calls `Deno.exit(130)`) leaves its row `running` and its workflow
   run record `running` under its pid. Local `swamp run doctor --fix` and
   `swamp workflow recover` interrupt such a record, tagged
   `interrupt_reason: owner_process_dead`, through `settleDeadOwnerRun`
   (`src/domain/workflows/orphaned_run_reaper.ts`). Because they run while
   other swamp processes may be live, they trust only a row owned on this
   host that is `running` or `interrupted` and whose pid is dead, never a row
   the owner settled itself. The pid is checked for an `interrupted` row too:
   a serve instance reaps another instance's row on heartbeat age alone, even
   on the same host, so a stalled but live owner can be marked `interrupted`.
   A row from another host never counts; that host's own `run doctor` settles
   its runs. They re-read the
   record and write it only while it is still `running` under that pid. A
   record with no row is left alone: it carries no hostname, so on a shared
   datastore its pid says nothing about whether it is alive.
   On a v3 datastore the record is the one the run's last checkpoint
   committed, which interrupted-writer recovery puts back before any of
   these paths runs ("Interrupted runs" in `datastores.md`,
   swamp-club#3587). When the owner's root fails to commit its final
   record after an earlier checkpoint landed, the committed record still
   says `running` while the owner has already completed the row; the owner
   then puts the row back to `running` under its own pid
   (`reopenCompleted`), so the same settling finds the run once the owner
   is gone. If the run had suspended, it settles as `interrupted` rather
   than `suspended`, and is resumed from there.
   `swamp workflow resume` on such a run, named with `--run` or the latest
   run, names `workflow recover` instead of saying to wait. Every path that
   interrupts a record after its owner died (`settleDeadOwnerRun`, the serve
   boot reaper, the `run.doctor` handler) then calls `markSettled` on the
   row, only after the record is saved. `run doctor` scans recent records
   (7 days) and finds older ones through their workflow row, by workflow
   name and, when the name no longer resolves, by run id under any workflow,
   so no run is stranded by age or a rename. This scan does not look at
   a settled row again. A record that cannot be parsed raises
   `UnreadableRunRecordError`, and a live owner's next save replaces it. `findUnreadableRuns` reads the records the index lists as running or interrupted or does not list, and `run doctor --fix` settles those whose local
   row shows a dead owner through `settleUnreadableRun`, as `failed` rather than `interrupted`, since recovery needs the steps the record lost. It
   reads the record again first, so one its owner repaired is never overwritten.
   Other unreadable records are reported and left alone, among them a record that parses but fails the schema: it is whole, so it is not replaced. Only `findGlobalByStatus`, which falls back to reading the workflow's records when its index cannot be repaired, and `workflow history search`, which names the workflow it leaves out, pass over an unreadable record: the other scans throw, because serve's guard on deleting a workflow
   counts a failed scan as a guarded run and `workflow cancel` decides for itself
   whether to skip one.
   `settleInterruptedWorkflowRows` closes, with the record's status, every
   `interrupted` workflow row whose record has ended, such as a row reaped
   while its owner went on to finish the run, and every `suspended` row whose
   record succeeded or was cancelled, as one ended from another host. It puts a
   `cancelled` or `failed` row whose record is still `suspended` back to
   `suspended`, as an older swamp left one when the commit failed. It marks
   settled any other `interrupted` row whose record is no longer `running`
   (`record_settled`) or is stored under no workflow (`record_missing`). A
   `suspended`, ended or already settled row is looked up under its own
   workflow only, since `suspended` rows are never purged. It runs at
   serve boot and in `run doctor --fix`, local and through the `run.doctor`
   handler (swamp-club#2917). A record that arrives by datastore pull after
   its row was settled `record_missing` is no longer found through the row:
   doctor's record scan still settles it within 7 days of its start, and
   past that only the serve boot reaper and the continuous reconciler, which
   look at every `running` record, see it. The serve boot
   reaper, the continuous reconciler and the `run.doctor` handler look at
   every record still `running`, whatever its age: a run can wait at an
   approval gate for longer than any window and be orphaned by a later resume
   (swamp-club#2518).

   These finders read run statuses from the per-workflow run index
   (`.runs-index.json`, `src/infrastructure/persistence/workflow_run_index.ts`),
   so a wrong entry hides a run from them. A save appends its run's line to
   the index (see "Run Index and Run Search" in
   [workflows](../primitives/workflows.md)). Index updates of one workflow are
   queued within a process (`withIndexQueue`), because a compaction reads the
   index and replaces it whole, and would otherwise drop a line appended while
   it read. An entry that disagrees with a record loaded by
   run id is corrected on that read, which covers a record another process or
   a datastore pull replaced. The correction re-reads the record inside the
   queue and writes from that, never from the reader's copy, so a save that
   landed in between is not overwritten. `swamp run doctor`, local and through serve,
   verifies the indexes against the records before it looks
   (`verifyIndexes`). Each entry keeps a fingerprint of the record file it
   was built from (mtime, size, and ctime and inode where the platform has
   them); doctor stats every record, reads only those whose fingerprint
   differs or that have no entry, and writes an index only when an entry was
   wrong or a line was torn (swamp-club#3051). A save fingerprints its entry only when the file
   still holds what it wrote, so a record another writer replaced in between
   is left to be read by the next verification. A fingerprint is also left off while
   the record's mtime or ctime is less than two seconds old (or in the future):
   Deno reports ctime in whole seconds, so a same-size rewrite in place with its
   mtime set back, in the second the entry was written, would not move it
   (swamp-club#3470). The next verification reads such a record once and
   fingerprints it then. The clock is read before the stat, so a slow read
   between the two cannot admit a racy one. The run index snapshot cache, the
   output summary rows and the workflow listing caches use the same window.

   A server cancel also clears a `running` record whose owner is gone, as
   `cancelled` rather than `interrupted`; see "Running runs whose owner is
   gone" in [workflows](../primitives/workflows.md).

   A workflow step saves its method-run output `running` under its pid before
   it finishes, so a dead owner strands that record too. It is settled
   `cancelled` through `settleDeadOwnerMethodRuns`
   (`src/domain/workflows/orphaned_run_reaper.ts`) by local
   `run doctor --fix` (reported as `orphanedMethodRuns` and
   `orphanedMethodReaped`; the `run.doctor` handler does not settle them), by
   `settleDeadOwnerRun` for the steps of the run it interrupts, and by the
   serve boot reaper, with the same rules: a local row, `running` or
   `interrupted`, with a dead pid, and an output still `running` under that
   pid, found by the row's id, behavior type and method (one read per type and
   method, `OutputRepository.findByIds`). The row is marked `interrupted`,
   the output saved with the owner-exited error, and only then the row
   settled; a row whose output is missing or finished is settled too, and a
   settled row is not read again. Settling outputs never blocks the command
   around it: `settleDeadOwnerRun` and serve boot log a failure and keep the
   row; `run doctor` reports it (`orphanedMethodError`) and still diagnoses
   workflow runs; `workflow cancel` and `behavior cancel` still settle their
   runs and leave a row whose output failed `interrupted` for
   `run doctor --fix`. Serve
   boot judges these rows by placement, not instance id, since its own
   instance id is new each start, and settles steps with their run: where it
   settled run records without checking a pid (rows it reaped on age, and on v3
   every other instance's), it settles their method runs on the same grounds
   (`settleMethodRunsLeftAtBoot`, `src/serve/left_run_sweep.ts`).
   An owner elsewhere that stopped less than 90s before boot still reads as
   live then. `LeftRunSweep`, a pass of serve's 5s pending-replay sweep on the
   leader, settles it once it ages out, on every datastore and without another
   restart. Serve continues a run it interrupts, so settling a live one would do
   its work twice, and the sweep is stricter than the one-shot checks: every row
   of the owner must stay still for the TTL while the sweep watches, counted in
   passes, so a machine waking from sleep adds nothing; an instance with a live
   control-plane heartbeat is skipped; `interruptUnmoved` takes the owner's rows
   only if none has beaten since; and each run is settled under its run claim
   from a fresh read, only while the record still names the row's pid and
   instance. An owner frozen for longer than the TTL, as by `docker pause`, reads
   as gone like one that stopped, and its run can then be done twice. The local cancels signal only a pid from a row placed `here`. They
   refuse a run whose owner in another container or on another host still
   reports, saying when to try again, and settle one that has aged out unless
   serve owned the workflow run, which only serve cancels
   (`judgeOwnerForCancel`, swamp-club#6648). A cancel is the only local command
   that settles a run of another host, since someone asked for it. Every such
   check compares a heartbeat with this machine's clock. That holds because
   processes that share a tracker share a machine, and containers on it share its
   clock whatever their hostnames: the tracker is a SQLite database in WAL mode,
   which is unsafe on a network filesystem, so sharing one repository
directory between machines is not safe. An external datastore can be shared. `swamp workflow cancel` and
   `swamp behavior cancel` cancel the outputs of an owner they killed after its
   grace with `OWNER_STOPPED_STEP_ERROR`, as the step is recorded. A step
   output saved before its row was registered has no row and stays
   `running`, as a workflow record with no row does. Method-run outputs have
   no `interrupted` status: an older binary reading a shared datastore
   validates the status against a fixed list.
5. **Suspend**: approval gates set `suspended`, which skips stale detection.
6. **Reactivate**: on resume, the row passes to the resuming process. A
   `suspended`, `failed`, `interrupted` or `cancelled` row becomes `running` with that
   process's pid, hostname and `instance_id` (serve's instance id when serve
   drives the resume, none for a local one). `interrupted` is accepted because
   `workflow recover` sets the run record back to suspended while the row stays
   interrupted. `cancelled` is accepted because the record decides whether a run
   may resume: left behind, such a row would make a serve boot interrupt the live
   resume. A row that retention purged is registered again. The
   workflow-run record passes over too: the resume's first save records the
   same pid and instance id, and the row is handed over, and its heartbeat
   started, right after it, before the resume prepares. So `workflow cancel`
   stops the live resume (it stops only a pid a row from this host vouches
   for, never one a synced or forwarded run record alone names; see
   "Which process cancel stops" in `design/primitives/workflows.md`,
   swamp-club#4274), and serve's boot reapers find either a running row
   or, with no row, a live pid, and leave it alone. A resume that fails before
   execution restores the record, stops the heartbeat and returns the row to
   its prior status and reason, so a settled row stays settled; the row keeps the failed resume's pid and hostname, which
   no reaper reads on a row that is not running. The hand-over is best-effort:
   a tracker error is logged and the resume goes on. A resume that serve
   drives carries serve's instance id while it runs, which a later serve boot
   treats as another instance's, as it does for a run serve started. When the
   run leaves `running` (suspends, finishes, is cancelled or interrupted), the
   record names its owner from before the resume again (`ownerBeforeResume`),
   so cancel routing and supersede treat it as the run of whoever started it.

### Coverage

- **CLI `behavior run`** and **`swamp serve` method runs** both go
  through `modelMethodRun()` in `run.ts`, which registers with the tracker.
- **Workflow-triggered method runs** register via
  `DefaultStepExecutor.executeModelMethod()` in `execution_service.ts`.
- A method run that serve executes (a workflow step or a direct method run)
  records serve's instance id in `instance_id`, as serve's workflow rows do, so
  `swamp behavior cancel` can tell its pid is the serve process. A later serve
  boot treats those rows as another instance's: it reaps them on heartbeat age
  (90s), not as soon as their pid is dead.
- **Workflow runs** register in `WorkflowExecutionService.run()` for the whole
  workflow.
- Suspend/approve/resume/reject are tracked: suspended → running → completed,
  or suspended → failed on reject. Retrying a failed run is tracked the same
  way: failed → running → completed or failed.

### CLI Commands

- `swamp run history`: runs from the last 24h, methods and workflows
- `swamp run history --active`: running only
- `swamp run history --all`: full tracked history
- `swamp run doctor`: diagnose stale or orphaned runs
- `swamp run doctor --fix`: reap stale runs, and interrupt workflow run records
  their dead owner left `running`

All support `--server` for a remote `swamp serve` instance and `--json`.

In a team member's checkout, `run history` runs locally: it lists the
checkout's own tracked runs and adds serve's when serve answers. If serve is
unreachable or refuses (its `run.history` needs `admin`), it warns and lists
the checkout's runs alone. Only an explicit `--server` sends it to serve.

### Unhandled Rejection Guard

`swamp serve` installs global `unhandledrejection` and `error` event handlers at
startup so detached rejections or uncaught exceptions in extension code cannot
kill the server. The handler logs the error and calls `preventDefault()`
(`src/serve/unhandled_rejection_guard.ts`).

The guard cannot link a rejection to a run, since it may fire after the run's
async context has exited. If a rejection does orphan a run, the heartbeat reaper
marks it stale after the 90-second TTL.

### Run Metrics Tracker

A separate, in-memory, serve-only set of counters
(`src/serve/run_metrics_tracker.ts`) that feeds the health endpoints. It is not
related to the SQLite run tracker. It records outcomes (completed, failed,
cancelled) and computes over a sliding window:

- Completion, failure, and cancellation counts within the window
- Throughput per minute
- Latency percentiles (P50, P95, P99)

The window defaults to 5 minutes. Records are pruned on snapshot or past 10,000
entries. Sources are scheduled runs (schedule_completed/schedule_failed) and
webhook runs (webhook_completed/webhook_failed). Runs started over the WebSocket
API (`workflow.run`, `model.method.run`) are **not** recorded, so health
throughput excludes them (`runMetricsTracker.record` is called only from the
schedule and webhook handlers in `src/cli/commands/serve.ts`). A webhook run
suspended on an approval gate records nothing until it resumes.

The metrics appear on `GET /api/v1/health` and `GET /api/v1/health/stream`.

### Local SQLite, replicated presence

The SQLite file is never synced, because PIDs and heartbeats mean nothing on
another machine. In an HA deployment (see [serve](../primitives/serve.md)), run
presence is replicated through the `ControlPlaneStore`:

- Each instance writes `active-runs/<instanceId>/<runId>`
  (`src/serve/active_run_tracker.ts`).
- Cron and webhook pending runs are also written to `pending-runs/<id>`
  (`src/cli/commands/serve.ts`). An instance replays a gone owner's run only
  after winning `putIfAbsent` on `claims/pending-runs/<id>/<previous owner>`, so
  peers that judge the same owner gone replay it once; a claimant that is itself
  gone is claimed from in turn, however many there are. A serve that stalled and
  came back can claim from one that claimed from it. Such a loop counts as one
  owner, claimed from at `<lowest instance id in it>~<round>`, so every serve
  ends at the same free key whichever owner it began at. An instance's own claim
  stands until another claims from it. The pending-run sweep counts an owner
  whose heartbeat cannot be read as alive (`src/serve/boot_reconciliation.ts`,
  `src/serve/pending_run_owner.ts`).
- Boot reconciliation marks runs owned by a dead peer `failed` with reason
  `remote_instance_dead` (`src/serve/boot_reconciliation.ts`).

The `/internal/runs` endpoint exposes full run history. It is off by default,
enabled with `--enable-internal-api` / `SWAMP_ENABLE_INTERNAL_API`, and needs
admin authorization (`src/cli/commands/serve.ts`).

### Related

- #636: OOM crash leaves run stuck in "running"
- #519: persistent, queryable workflow runs (foundation laid here)
- #1613: health snapshot endpoints with SSE streaming (added RunMetricsTracker
  and the `/internal/runs` endpoint for full run history)
