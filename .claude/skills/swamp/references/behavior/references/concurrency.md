# Method Concurrency and Locking

When a method runs, it holds a per-instance file lock for the entire method
execution — including any awaited subprocess work inside the method. Concurrent
method runs on the **same** behavior instance serialize at this lock; runs on
**different** behavior instances proceed in parallel.

## Per-Instance Lock

- **Location:** `.swamp/data/<modelType>/<modelId>/.lock`
- **Granularity:** one lock per behavior instance
- **TTL:** ~30 seconds, with a heartbeat every TTL/3 (~10 seconds)
- **Stale detection:** if the lock-holder PID is no longer running, the lock is
  considered stale and force-released on the next acquisition attempt

A method acquires its per-instance lock before execution and releases it in a
`finally` block after the method completes. If the process crashes without
releasing, the lock expires after the TTL.

## Nested Runs (`context.runModel`)

A nested run takes its target behavior's lock before the target's method runs,
the same as a workflow step, so it waits for a `swamp behavior run` (or another
nested run) on that behavior. Its writes are pushed under that lock, which is
released before the calling method continues.

- A method calling `runModel` on its own behavior, or on a behavior a run
  further up the call chain holds, uses the lock already held and does not wait
- Two behaviors whose methods call each other through `runModel` while both run
  wait on each other's lock; the call fails with a lock timeout
  (`SWAMP_LOCK_TIMEOUT_MS`, default 60 s) and `runModel` returns
  `{ ok: false }`. Avoid such cycles, or call in one direction only
- A child `swamp` process (a shell step, `Deno.Command`) never runs under its
  parent's lock. See [Child Swamp Processes](#child-swamp-processes)

## Workflow Step Locking

Workflow steps acquire per-behavior locks individually — the workflow does not
hold all locks upfront. Each `behavior` step acquires its target behavior's lock
before execution and releases it after the step completes. This means:

- Parallel steps on **different behaviors** lock independently and run
  concurrently
- Parallel steps on the **same behavior** serialize at the lock (correct —
  concurrent writes to the same behavior are unsafe)

## Child Swamp Processes

A method that starts a `swamp` command (a shell step, `Deno.Command`) holds its
behavior's lock while the child runs. `SWAMP_LOCK_ANCESTOR_PIDS`,
`SWAMP_LOCK_HOLDER_PID`, `SWAMP_LOCK_HOLDER_TOKENS` and
`SWAMP_LOCK_AWAITED_NONCES` tell the child so; don't set or unset them by hand.

- A structural child (e.g. `swamp data gc`) skips the per-behavior locks held
  for the run that started it, but waits on locks the same swamp holds for other
  runs (parallel steps, other `swamp serve` runs)
- A child the method waits for (a shell step, `output()`, `outputSync()`, a step
  dispatched to a worker) that needs the lock of a behavior that run holds, for
  example for a method run, a workflow step, `runModel` or `data delete`, fails
  at once with `lock_held_by_parent_run` (exit 1, not retryable; `runModel`
  returns `{ ok: false }`). Call `context.runModel` in the method instead, which
  runs under the lock already held, or move any other command into a workflow
  step of its own
- A `spawn()` child waits for the lock. Fire and forget works when the method
  ends within the lock timeout (raise `SWAMP_LOCK_TIMEOUT_MS` in the child's env
  for a longer method). A method that awaits such a child on its own behavior
  blocks until the child exits 75 (`lock_timeout`): use `output()` to get the
  refusal, or `context.runModel`
- Also waiting, then exit 75: a child started with `clearEnv` or through
  `node:child_process`; custom datastores that use their own locks; team-mode
  checkouts. A timeout that can name the holder says when it is a swamp above
  the child
- Through `--server`, a step of a `swamp serve` run that calls back into that
  serve hands its lock on: a structural command under the requested run skips
  it, and a run on the step's own behavior waits for it and times out
- Don't run nested structural commands (e.g. `swamp data gc`) from parallel
  steps: each waits on the other's step lock, so one of them fails within
  seconds with `lock_wait_cycle` (exit 1, not retryable from inside the step).
  Run them one at a time or in a step of their own

## Global Datastore Lock

Structural commands (`swamp repo init`, `swamp datastore sync`, etc.) acquire a
global datastore lock with a symmetric drain protocol. Per-behavior commands
inspect this lock before acquiring their own — if a structural command is in
flight, behavior commands wait for it to finish.

## Team Mode: Leases at Serve

In a checkout whose datastore is written through serve, per-behavior locks are
fenced leases at serve. If a lease lapses (serve unreachable past its TTL, or
the grant revoked), the run under it is cancelled with the lapse as its cause,
and serve refuses any commit still sent under it (`commit_lease-lost`). To hold
a behavior across several commands:

```bash
swamp behavior lease acquire my-server --for 30m  # 5s to 24h; renewed as each command starts
swamp behavior lease status                       # leases this checkout holds
swamp behavior lease release my-server
```

`swamp datastore lock status` in such a checkout also lists the leases serve
holds, with the holder's principal and whether each is an explicit lease. When
another caller's explicit lease outlasts the wait, a command that needs the
behavior is refused at once (exit 75), naming the holder and when the lease
ends; a run's renewing lease is waited for. A planned serve restart or leader
takeover shorter than the lease (about 9 s in team mode) cancels no run; a serve
crash or a longer gap does, unless the behavior is held by an explicit lease. A
method that ends during a planned restart waits to save its result. An admin
ends an abandoned one with
`swamp datastore lock release --force --behavior <name>` (or `type/id`).

### Working offline

When serve is unreachable at a command's start (and the checkout has caught up
before), the checkout works offline from its local copy:

- Reads and `read`/`list` methods run. A method that changes things runs only on
  a behavior whose lease was taken with `--for` while online and has not
  expired; otherwise it is refused before it runs
  (`datastore_v3_offline_lease_required`, exit 75). Definition edits are refused
  (`datastore_v3_offline_config_edit`, exit 75).
- Allowed work is saved in the checkout's outbox and the command exits 0. The
  next writing command (a method or workflow run, a data save) that reaches
  serve sends it, renumbering its versions after any written meanwhile.
  Read-only commands never send it.
- A command that started online and lost serve midway stops at its next commit,
  or when its behavior lease lapses (about 30 s without a renewal). It exits 75
  when nothing of the command landed, and 1 when something did: resume a
  workflow run with `swamp workflow resume` or settle it with
  `swamp workflow recover` instead of rerunning it.

To work offline on a behavior, take its lease first:
`swamp behavior lease acquire my-server --for 8h`.

## Breakglass Commands

If a lock gets stuck (e.g., after a crash where stale detection hasn't kicked
in):

```bash
swamp datastore lock status                          # show who holds locks
swamp datastore lock release --force                 # release the global lock
swamp datastore lock release --force --behavior <name> # release a per-behavior lock (or type/id)
```

The `--force` flag is required. These commands bypass normal acquire/release and
directly delete the lock file.

## Key Takeaway

**Will concurrent method runs serialize?** Yes, if they target the same behavior
instance. Different instances run in parallel. This applies equally to
standalone `swamp behavior run` and workflow steps — both use the same
per-instance locking mechanism.
