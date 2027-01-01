# Operations

Running a factory: serve, grants, datastores, remote workers, upgrades, and what
to do when an item is stuck.

## Contents

- Running under serve
- Grants
- Datastores
- Remote workers
- Upgrading
- Troubleshooting

## Running under serve

Run the factory under `swamp serve` when stages must start by themselves, timers
must fire with nobody there, webhooks reach the source, or rules name the people
who answer. A factory on one machine can do without it: see Running without
serve in [process-and-stages.md](process-and-stages.md).

```sh
swamp serve --port 9000 --auth-mode token \
  --webhook "/hooks/issues:intake:@env=HOOK_SECRET:generic:x-signature:sha256="
```

## Grants

Default mode (a workflow's steps aren't checked again):

```sh
# people run your workflows and answer signals
swamp access grant create --subject group:team --allow run --on workflow:acme-*
# an agent may only check or decide, never change settings
swamp access grant create --subject user:bot --allow run \
  --on behavior:acme-42-tests --methods check
# all items at once, by type
swamp access grant create --subject user:bot --allow run \
  --on 'behavior:acme-*' --methods decide \
  --when 'modelType == "@swamp/factory/decider-rules"'
```

- Keep `open`, `repin`, `break`, behavior delete and create for the factory's
  owner.
- `service:lifecycle-trigger` needs `signal` on the stage workflows, and on
  `outputs`.
- Approvers need `run` on the workflow they answer with and nothing on the item
  or its ledgers; an app they linked may run that one workflow only. See
  [approvals.md](approvals.md).
- With `--steps-require-explicit-grant`, whoever runs a workflow also needs
  grants for each step's method, and a signal-started run's steps act as
  `service:signal-trigger`. A decider then also needs `record` on
  `<item>-decision`, `note` and `show` on `<item>`, and the called method on any
  behavior it calls (and its type).
- A local user of the repository bypasses grants; grants protect serve.
- `data:` grants match behavior names, never types: `data:@swamp/factory/*` is
  accepted and `access check` says ALLOW, but it reads nothing. A read-only
  user, for a view app or a watcher's reads, needs the factory's prefix:

  ```sh
  swamp access grant create --subject user:reader --allow read \
    --on 'access:swamp/apps/@local/acme-view'
  swamp access grant create --subject user:reader --allow read \
    --on 'behavior:@swamp/factory/*'
  swamp access grant create --subject user:reader --allow read --on 'data:acme-*'
  swamp access grant create --subject user:reader --allow read \
    --on 'workflow:acme-*'
  swamp access grant create --subject user:reader --allow read \
    --on 'workflow:@swamp/factory/verify'
  ```

  Add `data:lease-acme-*` when leases are named for a resource rather than the
  item.
- While a local serve holds the datastore, `swamp access grant create` and
  `revoke` are refused locally: run them through serve with `--server` and an
  admin's token, or make them before serve starts. Grants changed on disk while
  serve runs need `swamp access reload`.
- `overrideWhen` and every rule on `actor.initiatedBy` need sign-in: people and
  the watcher reach serve with tokens (`--auth-mode token`). Locally you are
  your OS user. Making tokens: [../../serve/guide.md](../../serve/guide.md).

## Datastores

- The local filesystem datastore works with one or more clones.
- **S3 or GCS:**
  - Use team mode ([../../serve/team-mode.md](../../serve/team-mode.md)): serve
    owns the datastore (`swamp datastore claim`), members' checkouts reach it
    through serve, and with several serves only the elected leader runs work, so
    intake and outputs act once.
  - Clones that write the datastore directly, outside team mode, can deliver an
    output twice: a killed run's writes aren't visible to the others before it
    acts outside (swamp #6382). An output's cut-off handling (`find`,
    `whenUnsure`) under a team-mode failover mid-delivery is untested.
  - Use swamp 20261225.173211.0 or later (#6381: an item created in one clone
    was invisible to another).
  - Run long methods through serve; without it, every other write waits for
    them, in every clone.
  - Give the worker an absolute `workspace.path` when several clones share the
    datastore.

## Remote workers

A remote worker runs the steps you send it (by labels) on another machine, such
as a dev sandbox or a CI box: usually the agent's work and the checks. serve
keeps the process, the gates and the outputs.

**What the worker's network needs, on any path** (VPN, a public HTTPS proxy, a
private network):

- outbound only, to serve's one host and port: a long-lived WebSocket and HTTPS
  on that port. Nothing connects in to the worker;
- a certificate the worker trusts (a public one, or `--ca-cert`). Off loopback,
  serve needs its own TLS certificate and an auth mode, so a proxy on another
  machine also talks TLS to serve;
- outbound internet for the agent's API and to fetch its CLI;
- if a proxy is in front: WebSocket upgrades on the same host and port, an idle
  limit longer than serve's ping interval, and any header the proxy's own
  sign-in needs, sent with `SWAMP_SERVE_EXTRA_HEADERS`. Limit such a token to
  the machine and the port (some providers' tokens reach every port by default).
  serve behind a proxy on the same machine listens on loopback;
  `--trusted-hosts` matters only for browsers, and `--trust-proxy` only for
  logging real client addresses.

**Settings that lose or slow work if left at their defaults:**

- swamp before 20261226.233704.0: a network drop of about 20 seconds or more, at
  serve's default `--ws-idle-timeout` of 30 s, or serve's 8-hour session close,
  kills the worker's running step and fails the run. Update both ends; on an
  older swamp set `--ws-idle-timeout` to minutes (`3m` rode out a 60 s drop).
  Raising it also makes serve's pings rarer, so a proxy with a short idle limit
  may then cut a quiet connection: keep it under the proxy's limit.
- the worker's `--concurrency`: a worker runs one step at a time by default, so
  checkers queue and items block each other.
- worker-agent's `budget.cutOffs` (from 2026.12.25.1): at the default 0, each
  lost connection, or killed serve or worker, during the agent's step uses one
  of `budget.attempts`, which can leave no attempt for a repair. On a remote
  worker that uses `repairWith`, set it (1 or 2). The worst case is (attempts +
  cutOffs) × `usd`, shown in `state` as `most`. A cut before the agent starts,
  or after its commit, costs nothing.
- `verify` sends only its checks and repairs to the worker (from 2026.12.25.1);
  its bookkeeping stays on serve.
- Distance: every read the worker makes goes to serve. Put serve near its
  workers: at a 165 ms round trip, a clean `verify` took about seven times as
  long as with serve nearby.
- serve's `--dispatch-env-allow`: without it serve passes its whole environment
  to workers, minus a denylist. On a machine where an agent runs, allow only
  what its steps need.

**Setting a worker up:**

- It needs two tokens: one to enroll (`swamp worker token create`) and one to
  sign in to serve (`--server-token-file`), plus any proxy token. A missing
  server or proxy token, or serve being down behind a proxy, shows on the worker
  only as "unspecific protocol error"; serve's log says which. A token's
  `--duration` is a hard deadline that disconnects the worker, so rotate before
  it.
- Give it a stable `--cache-dir`, and run it under something that restarts it:
  once connected, `swamp worker connect` rides out a lost network or a serve
  restart for up to 5 minutes, then exits. A network cut of up to about 50
  seconds also keeps the step it runs; a serve restart does not.
  `swamp worker daemon` exists but is experimental.
- The agent signs in on each worker machine (`codex login --device-auth`, which
  ChatGPT's security settings must allow, or Claude's own login), as the user
  the worker runs as. A worker installed as a system service may run as another
  user, with another HOME, and miss that sign-in.
- serve's own machine needs a swamp-club sign-in (`swamp auth login`); a worker
  without one starts on serve's pass.
- Check the machine has what its steps use: deno and git. worker-agent fetches
  its agent's CLI once per user into `swamp-factory` in the user's cache folder
  (`~/.cache` on Linux, `~/Library/Caches` on macOS, or `XDG_CACHE_HOME`),
  checked against the published checksum, and never uses one installed by hand.
- Use `workspace-git` for the item's clone: `save` puts the commit into swamp on
  the worker, and `push` sends it from serve, so the worker needs only read
  access and the work survives losing the machine. Without it, the commit stays
  on the worker's disk.

- In a new clone or on a new machine, run `swamp extension install` before the
  first run: pulled extensions live in `.swamp/`, so `@swamp/factory/verify` is
  missing until then.
- If serve lists no worker while the worker's process is still running, the
  connection may have died silently: restart the worker. If
  `swamp workflow run --server` seems stuck, check the run itself with
  `swamp workflow history get <name> --server …`.

See
[../../workflow/references/remote-execution.md](../../workflow/references/remote-execution.md)
for workers in general: provisioning, token rotation and placement.

**What runs where:**

| What                               | On a remote worker                                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledgers, deciders, outputs, source | Work. A plan ledger with a `file` refuses `write`, `export` and `repin`.                                                                       |
| `checker-command`                  | Needs an absolute `workingDir` on the worker's machine; `expectedFiles` there too.                                                             |
| `checker-lens`                     | Works from 2026.12.27.1: an absolute `workingDir` with no secrets in it, `runner.settings` for `@swamp/agent-runner`, and `documents: [plan]`. |
| `worker-agent`                     | Works, with its workspace on that machine.                                                                                                     |

- Needs a swamp release with remote `runModel` (20261224.003533.0 or later) and
  a serve that is not `--remote-only`.
- Give each remote step `writes: true`. Update every factory extension first.
- Lifecycle moves never run remotely; keep stage transitions on serve.
- What a remote step saves is by `unknown`, not a verified person.
- On Linux, Claude's sandbox needs `bubblewrap` and `socat`; Codex's needs user
  namespaces, which many containers lack.

## Upgrading

- Update all `@swamp/factory/*` extensions together; ledgers and slots check
  each other's minimum versions (listed in catalog.md).
- Open new items after an upgrade that says so; items already open keep the
  settings they were opened with.
- Changing `noteSources` or a stage's slot settings stops items in flight at
  their next `open`. Keep the old lists until they finish, or repin them.

## Troubleshooting

| Symptom                                                                     | Cause                                                                                       | Fix                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A gate refuses                                                              | A note is missing, stale, not current, or failing                                           | `swamp behavior run <item> show`; for checks, the `outcome` step's outputs                                                                                                     |
| `already_open`                                                              | The settings brought differ from those saved (including an input named like a setting)      | Align the stage's settings, or `repin` as the owner                                                                                                                            |
| `lifecycle_transition_lost`, or `claim` fails with "may have lost its move" | A crash inside a transition                                                                 | An item that lost a move in process-and-stages.md: check, then `swamp behavior lifecycle set <item> <state>`                                                                   |
| `note_source_refused`                                                       | A note from something other than the item's ledgers, or an unlisted type                    | List your ledger's type in `noteSources`; rename a reserved name                                                                                                               |
| An item sits in a working state, no run                                     | The start signal was lost; without serve, nothing started it or its run was killed          | The watcher resends, or send the stage's signal by hand; without serve, `heal`                                                                                                 |
| `heal` says `next` "does not say which states work"                         | A `next` method copied before `heal` existed                                                | Copy it again from example-change-review.md                                                                                                                                    |
| A stage "succeeded" but the item didn't move                                | A guard skipped the work, or a verdict was `error`                                          | Read the stage's outputs; the watcher re-enters once                                                                                                                           |
| `needs_person`                                                              | A decider couldn't decide, disagreed, or was below threshold                                | Override (if `overrideWhen` allows) or advance with `newRound`                                                                                                                 |
| `runner_exists`                                                             | A lens's runner was made by someone else                                                    | Delete the runner, or check who made it                                                                                                                                        |
| `verify` says `attention`, `<checker> left no answer`                       | It crashed, or two runs wanted one checker: the second waits 60 s for its lock and gives up | Start each stage with `claim`; then look at the item and resume it                                                                                                             |
| `lease_lost` / `lease_held`                                                 | The lease expired and was taken, or another holder has it                                   | Wait for `until`, or the owner breaks it (if `breakWhen` allows)                                                                                                               |
| An answer is refused, or approved and still waiting                         | Not signed in, not in `people`, an older version, or its run was killed                     | See "When something goes wrong" in [approvals.md](approvals.md)                                                                                                                |
| A stage stays `interrupted` after serve was stopped                         | One of its steps, or of a workflow it called, has no guard                                  | Look at what it did, then `swamp workflow recover <workflow> --server <url>`, with `--acknowledge-unknown` for a step without a guard, which runs again; give the step a guard |
| An output is `stuck`                                                        | A cut-off attempt under `person`, a lost permission, or a deleted webhook                   | Fix the cause, then `retry` with the object's `id` or `looked`                                                                                                                 |
| "No behavior definition is named …"                                         | A first run killed before its definition was kept                                           | `swamp data prune --dry-run --json`; prune only if all it lists may go. Others' data is left out unless `--include-others`                                                     |
| A verify run was cut off                                                    | serve or the CLI died mid-run                                                               | `swamp workflow recover @swamp/factory/verify --server <url>`                                                                                                                  |
