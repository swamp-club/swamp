---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-10 @ 713af8b51
---

# Serve via a host

**Status:** Built, as an opt-in preview. `swamp serve --via-host`
runs its repo as a workspace of the user's
[serve host](./serve-workspaces.md#the-host), whose root is always the hidden
workspace `host-root`. [Execution plan](#execution-plan) lists how it was
built, and [Built](#built) where each piece is.

## Outcome

One persistent host runs per user. Its root is `host-root`, at `/`. Every user
repo is a workspace at `/w/<name>`.

```
swamp serve --via-host
```

run in a repo makes sure the host is running, registers the repo as a
workspace, starts it and stays in the foreground, printing the workspace's log
and its address, `<host address>/w/<name>`. Ctrl-C stops that workspace only.
The host stays up for the next repo, and for every other workspace it runs.

`swamp serve host` and `swamp serve host daemon` stay the way to run a host
under a service manager or as a container's entrypoint. `swamp serve --via-host`
attaches to such a host the same way it attaches to one it started.

Without the flag `swamp serve` does not change: direct serve stays the default.
`swamp serve host` and its commands take no such flag. A serve that outlives the
terminal, and that the repo's own commands go to, is a
[managed local serve](./managed-local-serve.md).

## Why the root is never a user repo

An earlier plan (swamp-club#5339) started a host whose root was the current
repo, and `host.yaml` allows the same through `root:`. Either way the
host belongs to one user repo:

- **The address is that repo's.** The host's address, state folder, sign-in
  and OAuth client go with whichever repo is the root. Stopping repo A's serve
  and starting repo B's puts a different root at the same address, so saved
  servers in `servers.json`, dashboard cookies and the datastore owner claim,
  which are all keyed by the address (see
  [Addresses](./serve-workspaces.md#addresses)), collide.
- **Nothing outlives the root.** A workspace runs only as long as the host, and
  the host only as long as the repo whose serve happens to be the root.

With `host-root` as the root, the address `/` belongs to the host and each repo
has an address of its own that never moves.

This drops a goal of the earlier plan: that existing deployments move under a
host by upgrading swamp, without editing units, containers or scripts. A repo's
address changes from `/` to `/w/<name>`, and its port from 9090 to 8080, or 443
with TLS. That is
a migration, and [Migration](#migration) says what moves.

## The opt-in

`swamp serve --via-host` opts one command in to the attached path. Without it,
`swamp serve` is direct serve.

- **It is a flag only.** There is no variable for it and no `serve.yaml` key. A
  variable exported in a profile, a unit or a container changes every
  `swamp serve` there, and `serve.yaml` can travel with the repo, so a key would
  switch teammates and production. `swamp serve daemon enable` does not take it:
  `swamp serve host daemon enable` is the service for a host.
- **`SWAMP_EXPERIMENTAL_SERVE_VIA_HOST=1` is deprecated.** It was the opt-in
  before the flag. For now it still attaches, and says that the flag
  replaces it on the attach's own output (`status: "deprecated-variable"` in
  `--json` mode), since `--json` and `--quiet` drop a logged warning. Any other
  value is ignored. One module names it
  (`src/domain/serve/serve_via_host_gate.ts`), which a fitness test holds. The
  host clears it from every process it starts, so a workspace's serve, a
  method's tool and a worker never take the attached path themselves.

Making the attached path the default later is a breaking migration of its own.

## The root

The root of a host that takes attached repos is always `host-root`, at `/`, as a
host with no `root:` runs it (`src/serve/host/root_workspace.ts`, see [The root
workspace](./serve-workspaces.md#the-host)). Every user repo is a workspace at
`/w/<name>`.

- **`root:` in `host.yaml` keeps working.** A file that sets it starts and
  serves as before: that repo is at `/` with its own dashboard. Such a host
  keeps a record, workspace logs and the lock retry, and takes stop requests,
  but it takes no attached repo: its record has no `attached-start`, it starts
  no workspace whose record says `start: attached`, and its root is not the
  console. It still removes an environment file whose owner is gone, as any host
  does.
- **An attach to a host with `root:` is refused.** The refusal comes before
  anything is registered, started or stopped. It lists the steps to serve that
  repo as a workspace: register it with `swamp workspace import`, remove
  `root:`, restart the host, set `host-root`'s auth, resume the workspace, and
  use `<address>/w/<name>`. A repo already registered is named and resumed, and
  `host-root`'s own folder is told only to drop `root:`. The attach reads
  `host.yaml` for this and never creates it. A running host whose record has
  `attached-start` is attached to whatever the file says by now.
- **`host-root`'s own folder is refused.** `swamp serve --via-host` run inside the
  root workspace's folder refuses and names the root's address. The root is the
  host's, and is configured through its own `serve.yaml` like any repo, but is
  never served by attaching.
- Everything else about the root stays as built: it takes the `workspace.*`
  requests, it is never listed and has no address under `/w/`, and no
  workspace request can suspend or delete it.
- **Its page is the host console.** The root's `/dashboard/` shows the host and
  its workspaces instead of repo views ([Host console](./host-console.md)).

## The host's lifetime

The host runs until it is stopped. `swamp serve --via-host` attaches when a host
runs, and starts one as a detached background process when none does. It never
installs a systemd, launchd or Windows service: `swamp serve host daemon
enable` stays an explicit step. There is no idle exit, so a workspace started
with `swamp serve workspace resume` keeps running after the last terminal
closes.

### The host record

As soon as it holds `.host-lock`, before it creates `host-root` or binds its
listener, the host writes `host.record.json` to its state folder, atomically as
it writes status files, and rewrites it as its state changes. The host already
takes the lock first (`startServeHost` in `src/serve/host/serve_host.ts`), and
the state folder's files are laid out in `src/serve/host/host_layout.ts`.

| Field          | Holds                                                                                   |
| -------------- | --------------------------------------------------------------------------------------- |
| `pid`          | The host's process id                                                                   |
| `processStart` | The process's start time, so a reused pid is not taken for the host                     |
| `version`      | The swamp version the host runs                                                         |
| `capabilities` | What the host supports beyond version 1 of the state folder; `attached-start` to begin |
| `address`      | The public address from `host.yaml`                                                     |
| `startedBy`    | `detached`, `daemon` or `foreground`                                                    |
| `state`        | `starting` until the listener is bound, then `listening`, `stopping` once a drain starts, and `stopped` |
| `stopReason`   | With `stopping` or `stopped`: `stop` or `restart`                                       |

A clean exit leaves the record in state `stopped` with its `stopReason`, so an
owner that looks after the host has gone can still tell a stop from a crash; the
next host replaces it. A record whose `pid` is gone, or runs with another start
time, is **stale** unless it is `stopped`: the host crashed, in whatever state
it was. A launcher reads a stale or `stopped` record as no host.
[When the host dies](#when-the-host-dies) says what an owner does with each.
A record that cannot be written, as on a full disk, is logged and never stops a
host from starting. A start that fails before it listens, such as one whose port
is taken, writes no stop: its record stays `starting` and reads stale once the
process exits.

Since the record follows the lock at once, a held `.host-lock` with no record
for more than a moment means a host from an older swamp that keeps none, or one
that could not write it, never one still starting; [Upgrades](#upgrades) refuses
it. Such a host also leaves alone a record a newer one wrote, so a `stopped`
record beside a held lock means the same; only the lock says whether a host
runs. The record is a hint for clients. `.host-lock` stays what decides that one
host runs (`src/infrastructure/persistence/host_state_lock.ts`).

`startedBy` is `daemon` when the unit `swamp serve host daemon enable`
installed started the host. The unit marks its host with
`SWAMP_SERVE_HOST_STARTED_BY=daemon`. A unit an older swamp installed sets no
marker, so a host without one, whose stdin is not a terminal, asks the service
manager for the pid that unit runs and is `daemon` when it is its own: systemd's
`MainPID`, `launchctl print`'s `pid`, or on Windows the supervisor's
(`src/serve/host/host_started_by.ts`). It asks before it takes `.host-lock`, for
at most 5 s, and a manager that fails or does not answer leaves `foreground`. A
unit someone wrote by hand reads as `foreground`.

### Starting a detached host

When no live record is found and `.host-lock` can be taken, the launcher
starts `swamp serve host` as a detached process: its own session on Unix, no
console on Windows. The host's stdout and stderr go to its log file
([Logs](#logs)).

The launcher and the attach find out whether a host runs by trying
`.host-lock` and releasing it at once, since a kernel lock cannot be read
without taking it. So that such a check never makes a starting host exit,
however that host was started, a host retries its own `tryLock` for up to 2 s
before it exits with `host_state_locked` (`HOST_LOCK_RETRY_MS` in
`src/infrastructure/persistence/host_state_lock.ts`). A check such as `swamp
serve host daemon enable`'s tries once.

- **A minimal environment.** The launcher gives the host `PATH`, `HOME` or
  `USERPROFILE`, `USER` or `USERNAME`, `SWAMP_HOME`, `SWAMP_CONFIG_DIR`, the
  locale and temp-folder variables, and the names Windows needs to start a
  process. It gives nothing
  else, so no shell's cloud credentials reach other workspaces through the
  host. A workspace gets its own owner's environment ([Environment](#environment)).
- **The account credential.** The host passes the account gate as the shell
  that started it. With `SWAMP_API_KEY_FILE` set, the launcher reads the file
  as the gate would, refuses an unreadable or empty one, and gives the host
  the file's absolute path, resolved against the owner's folder since the
  host runs in `SWAMP_HOME`. The key itself never crosses: with
  `SWAMP_API_KEY` set the launcher refuses to start a host, also when
  `auth.json` exists, so the host never runs as another identity from the
  shell's. With neither, the host reads `auth.json` from the pinned
  `SWAMP_CONFIG_DIR`. `SWAMP_SIGNIN_TOKEN` is passed too: it is a signed proof
  for the key, useless without it, and a host that cannot reach swamp-club and
  finds no proof file in `SWAMP_CONFIG_DIR` passes the gate only on it. Attaching to a running host checks none of this.
  `host-root` and ownerless workspaces inherit the key file through
  `hostChildEnv`, as they read the starter's `auth.json` before. As with
  `swamp serve host daemon enable --club-api-key-file`, the host runs as
  whoever started it: a second owner with another key attaches to a host
  signed in as the first.
- **Waiting for the record.** The launcher waits for a live record in state
  `listening`. If the host exits first, or none appears within 30 s, it prints
  the last lines of the host's log and exits non-zero, as when the port is
  taken. A host that exits with `host_state_locked` is the exception: another
  host won the lock, and the launcher keeps waiting for that one's record
  ([Simultaneous first starts](#simultaneous-first-starts)).
- **PID 1.** `swamp serve --via-host` running as PID 1 refuses to start a
  detached host, since nothing would reap it, and names `swamp serve host` as
  the container's entrypoint. Swamp already knows when it is PID 1
  (`src/infrastructure/process/init_process.ts`).

### Simultaneous first starts

Two terminals starting at once both find no live record. Exclusive creation of
`host.yaml` already picks one file (`src/serve/host/default_host_yaml.ts`).
`.host-lock` picks one host: the other host exits with `host_state_locked`. Its
launcher keeps waiting within the same 30 s, reads the winner's record and
attaches. Both hosts append to `logs/host.log`, so the loser's one refusal
line sits among the winner's lines there.

### When the host dies

An owner reads its host's record by one rule, whatever the state it was in:

- **`stopReason: stop`**, live, `stopped` or stale: the host was stopped on
  purpose. The owner exits non-zero naming the stop, so a script waiting on
  `swamp serve --via-host` sees it stopped serving, and never starts a host itself. A
  host `startedBy: daemon` is the exception: its service manager stops it with
  the same SIGTERM to restart it (`systemctl try-restart`, `launchctl
  kickstart -k`, as `update.restart-daemons` does) and to stop it, so its
  owners wait for it as for a death, below.
- **`stopReason: restart`**, live, `stopped` or stale: someone is restarting
  the host. The owner waits while it drains, then up to 30 s for a new record,
  and treats a host that has not appeared by then as dead, by its `startedBy`
  below; so a restarter that died mid-drain still gets one restart. A
  `swamp serve --via-host` that attaches meanwhile waits the same way, rather than
  refusing a stopping host or starting one that races the restarter, its 30 s
  counted from the record file's mtime when that is earlier: a restart writes
  its stopped record moments before the next host starts, so a record left by
  an interrupted or failed restart is not waited on.
- **Stale with no `stopReason`:** the host died. What the owner does depends
  on who started it, from the record's `startedBy`:
  - `detached`: the owner restarts it once, as a detached start, and keeps its
    owner lock. The new host finds the workspace's wanted file and the held lock
    and starts it again ([Ownership](#ownership)). A second death within 10
    minutes exits the owner non-zero with the end of the host's log.
  - `daemon`: the service manager restarts it. The owner waits up to 30 s for a
    new record, keeping its lock, and otherwise exits non-zero naming
    `swamp serve host daemon status`. It never starts a host itself, which
    would race the unit for `.host-lock` and run with the launcher's minimal
    environment in place of the unit's.
  - `foreground`: someone ran it in a terminal, and only they can start it
    again. The owner exits non-zero naming `swamp serve host`.

Each owner counts the deaths it has seen in memory, so a second death within
10 minutes ends that owner whichever of them restarted the host. With several
owners each may try its one restart; `.host-lock` and the launch wait settle
them as simultaneous first starts are, and the losers attach to the winner's
host. While an owner waits, Ctrl-C still suspends its workspace, removes its
environment file and releases its owner lock. Once a host is back, a status
written before the owner first saw the old host gone is the old host's, which
reports while it drains, and is not read as the new one's.

## Settings

A repo's settings come from files only: `host.yaml` for the listener and
`<repo>/.swamp/serve.yaml` for the repo.

- **Serve and listener flags are refused.** Every option of plain `swamp serve`
  is refused on the attached path, naming the file the setting belongs in.
  General options such as `--json`, `--log-level`, `--quiet` and `--repo-dir`
  pass.
- **Serve variables are refused.** A name in `SERVE_ENV_MAP` set in the
  invoking shell is refused, naming it (`src/serve/serve_env_map.ts`).
  `SWAMP_CA_CERT` is the exception, as the host already makes it.
- **A non-empty `SWAMP_DATASTORE` is refused.** The host drops it from every
  workspace's environment, so a workspace always uses the datastore in its
  `.swamp.yaml`; honouring it in the shell alone would split the serve and that
  shell's commands across two datastores. The refusal names
  `swamp datastore setup`.
- **Unsupported listener settings.** Among the refused flags,
  `--trusted-hosts` and `--reuse-port`, and their variables, get a message of
  their own: they are unsupported under a host, since `host.yaml` has no such
  keys, rather than set in another file.
- **Listener keys in `.swamp/serve.yaml` are refused**, naming `host.yaml`. The
  host starts every child with its own listener values, which would otherwise
  override them silently (see **Children** in
  [The host](./serve-workspaces.md#the-host)).
- **Reload.** `swamp serve reload` reloads the workspace's serve as it reloads
  any. Proxy and host-trust settings are the host's and stop applying on a
  workspace reload; changing them needs a host restart.

## The attached start

The host runs the workspace's serve, as for any workspace. The foreground
`swamp serve --via-host` never runs a serve itself. In order:

1. Refuse what [Settings](#settings) refuses, a folder that is missing or no
   swamp repo, and `host-root`'s folder, all before a host is started.
2. Find or start the host ([The host's lifetime](#the-hosts-lifetime)) and
   check its version ([Upgrades](#upgrades)).
3. Register the repo ([Names](#names-and-whose-workspace)).
4. If the workspace already runs and has a live owner, or needs none, print
   its address and state and exit 0. An attached workspace whose owner lock can
   be taken has lost its owner, and this `swamp serve --via-host` keeps the lock and
   becomes its owner, carrying on from step 6. [A second serve](#a-second-swamp-serve)
   gives the check.
5. Take the owner lock ([Ownership](#ownership)).
6. Leave a first-time OAuth approval, if one is needed, to step 9
   ([OAuth](#first-time-oauth-approval)).
7. Write the environment file ([Environment](#environment)).
8. Resume the workspace: write its wanted file with `wanted: active`, its
   folder, `start: attached` and a new `changedAt`.
9. Follow its status file and its log file until it is `ready`, print its
   address, and keep following both until Ctrl-C or until it gives up
   ([When the owner gives up](#when-the-owner-gives-up)).

The resume is in-process: the foreground writes the wanted file as a root admin
would through `workspace.resume`, under the host's per-name lock. It needs no
root credential and writes nothing to the root's audit log. This is the right
an operator already has to edit the wanted line while the host runs (see
[Lifecycle](./serve-workspaces.md#lifecycle)). The boundary is the OS user who
owns the state folder, who already controls the host; no network caller reaches
this path.

**Ctrl-C** writes `wanted: suspended` with `start: attached`, waits for the
status file to say `stopped`, removes the environment file, releases the lock
and exits 0. A second Ctrl-C releases the lock and exits at once, and the host
stops the workspace as for a killed terminal.

**Someone else's record.** The owner writes the wanted file only while it still
holds the record it wrote, `start: attached` with its own `changedAt`. A root
admin's resume or suspend over HTTP, or an edit, replaces that record. The
owner then says who changed the workspace's state, releases the lock and exits
0 without writing, so its Ctrl-C can never undo an admin's resume. A resumed
workspace keeps running without an owner, and a suspended one stays stopped.

### Ownership

A terminal owns its workspace through a kernel lock, `<name>.owner-lock` in the
state folder, taken as `.host-lock` is (`tryLock` on an open file). The kernel
releases it when the owner dies however it dies.

The host checks each attached workspace's lock at every rescan:

1. The host's `tryLock` succeeds, so no owner holds it.
2. Still holding the lock, it tells the supervisor to stop the workspace's serve
   and keep it stopped, without waiting for the drain, and removes the
   workspace's environment file. The status file says `stopped`, with the
   reason `no owner`. The host writes no wanted file; the root and the owner
   stay its only writers.
3. It releases the lock.

The order to keep the workspace stopped lasts until the wanted file changes:
a newer `start: attached` record while the lock is held, or a resume that
writes no `start`, starts it again; rereading the record it stopped under does
nothing.

A new owner takes the lock before it writes its environment file and its
wanted file, so it can write neither while the host acts on the old owner's
absence, and the host can never stop a workspace for, or remove the file of,
an owner that came after. The new owner's `start: attached` record is a
changed `active` record, which starts the serve again once the old one has
drained. The host holds the lock only while it issues the stop and removes one
file, and an owner whose `tryLock` fails retries it for up to 5 s before it
reports that another process holds the workspace.

So a killed terminal leaves nothing running, and a stale attachment cannot stop
a later one: a dead owner holds no lock, and the later owner's record is newer.

A restarted host leaves running, or starts, an attached workspace whose owner
still holds the lock, and keeps stopped one whose lock it can take.

### Which workspaces need an owner

The wanted file records how a workspace was started, in the optional field
`start`:

- `attached`: `swamp serve --via-host` started it, and it runs only while an owner
  holds its lock.
- Absent: `swamp serve workspace resume`, any other `workspace.resume` request
  or an edit started it, and it runs until suspended, as today. A root admin's
  resume of an attached workspace writes no `start`, so it keeps running without
  an owner.

The `HostedWorkspace` aggregate gains the field, and its file store reads it
(`src/domain/serve/hosted_workspace.ts`,
`src/infrastructure/persistence/hosted_workspace_file_repository.ts`).
That store reads a wanted file strictly, so a host from before the
field reads one that has it as unreadable; [Upgrades](#upgrades) keeps an
attach from writing it to such a host.

### When the owner gives up

The owner follows the host's restart policy (`src/domain/serve/managed_serve.ts`).
It waits through `backoff`, showing the reason from the status file, and exits
non-zero once the workspace is `failed`. An exit 75 before ready, as from a busy
writer lease or an unreachable auth server, is retried by the host until
Ctrl-C, and the owner keeps showing why.

While a workspace is in `backoff`, a host with a console root also writes
`<name>.retry.yaml` beside its status file: when the host next starts it, and
the `updatedAt` of the status write it belongs to (`writeHostedWorkspaceRetry`
in `src/infrastructure/persistence/hosted_workspace_status_file.ts`). Only a
console root reads it ([The inspector](./host-console.md#the-inspector)); every
other reader passes over the name, and it is removed with the status file.
`<name>.facts.yaml` works the same way in every state: the auth mode the serve
last reported, when it became ready, its last exit and why the host refused it
([The host's facts](./host-console.md#the-hosts-facts)). `<name>.repo.yaml`
holds how the repo is set up, as its serve last reported it. It names the folder
it is about and no status write, so it outlives a restart of the host ([How the
repo is set up](./host-console.md#how-the-repo-is-set-up)).

### A second `swamp serve`

`swamp serve --via-host` in a repo whose workspace already runs, resumed or held
by a live owner, prints its address and state and exits 0. It holds no lock and
cannot stop the workspace. To tell a live owner from a lost one it tries the
owner lock, retrying a failed `tryLock` for up to 5 s as an owner does, since
the host holds the lock for a moment while it acts on a workspace with no
owner. A lock still held after that means a live owner, so beside one a second
`swamp serve --via-host` reports after 5 s. A `tryLock` that succeeds means the owner is
gone and the host would stop the workspace at its next rescan, so this
`swamp serve --via-host` keeps the lock and carries on as its owner.

A workspace in `backoff` counts as running, as [Upgrades](#upgrades) counts it
active. One that is `failed` does not: `swamp serve --via-host` becomes its owner, and its
new `start: attached` record takes it out of `failed`, even when a root admin's
resume started it.

Taking over runs the rest of the attached start, steps 6 to 9: it writes its own
environment file over the lost owner's and a new `start: attached` record with
its own `changedAt`, so its Ctrl-C later suspends the workspace as any owner's
does. A running workspace is not restarted by that record, as an `active`
record rewritten for a running workspace never restarts it. The new
environment file reaches the workspace's next start, as a changed
`.swamp/serve.env` does; to apply it now, stop with Ctrl-C and run
`swamp serve --via-host` again.

## Names and whose workspace

The name is the one `swamp workspace import` gives (`importWorkspace` in
`src/libswamp/workspace/workspace_store.ts`): a repo already registered keeps
its name, a new one is named from its folder, a clash gets a numeric suffix,
and an explicit name that is taken is refused. One registration per real
folder.

The repo stays the operator's own, by the rules in
[Whose a workspace is](./serve-workspaces.md#the-host): no workspace command
deletes it, and only root admins may suspend or resume it over HTTP. The
registry entry stays after Ctrl-C, so the next `swamp serve --via-host` gets the same name
and address. `swamp workspace remove` removes the entry and never the folder.

The address shown is the real `<host address>/w/<name>`.

## Environment

The workspace gets the invoking shell's environment. The host's own environment
is minimal ([Starting a detached host](#starting-a-detached-host)), so an
attached workspace's tools and workers see what they would under direct serve.

- **The owner writes it** to `<name>.env.json` in the state folder, atomically,
  readable by the user only. It leaves out the deprecated opt-in variable, every
  `SERVE_ENV_MAP` name but `SWAMP_CA_CERT` (the others are already refused)
  and the OAuth client secret. A relative
  `SWAMP_CA_CERT` or `SWAMP_API_KEY_FILE` is resolved against the foreground's
  folder before it is written, since the host would resolve it against its own
  (`HOST_RELATIVE_PATH_NAMES` in `src/serve/host/child_env.ts`).
- **The host reads it** at each start of that workspace, in place of its own
  environment, and passes it through `hostChildEnv`: `SWAMP_REPO_DIR` and
  `SWAMP_DATASTORE` are dropped, `SWAMP_HOME` and `SWAMP_CONFIG_DIR` pinned, and
  the TLS file variables blanked, so a shell's `SWAMP_DATASTORE` never points
  the workspace at another datastore. `.swamp/serve.env` is laid over it as for
  any workspace (`withWorkspaceEnv`).
- **The host refuses** a file that is a link, outside the state folder by its
  real path, larger than 256 KiB, or readable by others, `icacls` on Windows
  included. These are the checks it applies to `.swamp/serve.env`, in
  `src/serve/host/workspace_env_file.ts`, with a larger cap: `.swamp/serve.env`
  holds a few names and is capped at 64 KiB (`MAX_WORKSPACE_ENV_BYTES`), while
  this file holds a whole shell environment. The workspace stays stopped with
  the cause in its status, never a value.
- **It is removed** by the owner on a clean exit, by the host when it stops a
  workspace with no owner, and by the host at startup for any attached
  workspace whose lock it can take. A file with no attached wanted file beside
  it is removed at a rescan only when the host can take that workspace's owner
  lock, in the take, act, release order of [Ownership](#ownership). An owner
  holds the lock from before it writes the file until after it writes the
  wanted file, so the host never removes the file of an owner between the two
  writes.

This keeps the shell's secrets, cloud credentials included, in a file in the
state folder for as long as the workspace runs, and after a killed terminal
until the host's next rescan, or its next start if it is down. Like
`.swamp/serve.env`, the file separates configuration, not trust: every
workspace's code runs as the same user and can read it.

A workspace started without an owner gets the host's environment, as today.
Under a detached host that is the launcher's minimal environment, so a workspace
resumed with `swamp serve workspace resume` there sees far fewer variables than
under a `swamp serve host` started from a shell or by a daemon unit. It puts
what it needs in `.swamp/serve.env`.

## Logs

Logs go to files under `logs/` in the state folder, rolled at 10 MiB keeping
one previous file, as the Windows daemon supervisor rolls its log
(`src/infrastructure/logging/rolling_log_file.ts`). They sit in a subfolder
because the host watches the state folder without recursing, and a log line
there would wake a rescan; the watch also passes over an event naming only
`logs/` (`wakesRescan` in `src/serve/host/workspace_folder.ts`), as macOS and
Windows may report one.

- `logs/host.log`, the detached host's stdout and stderr.
- `logs/workspaces/<name>.log`, one per workspace, on POSIX readable only by the
  host's user (Windows ignores the mode; the state folder's ACL is what guards
  it): the child's log records and stderr lines that already go to the host's
  log, tagged with its serve, are also written here, one JSON object a line with
  its `time`, `source` (`record` or `stderr`, or `host` for its note of lines it
  could not log), `level` and `message`. The root's stay in the host's log
  alone. Every child of a workspace writes the one file across restarts. A
  workspace that writes faster than the disk takes it loses lines past 1 MiB
  queued, and one line says how many. The file and its previous one are removed
  with the workspace's status file, when it is deleted or leaves the registry; a
  suspended workspace keeps its log (`src/serve/host/workspace_logs.ts`).
- `logs/workspaces/<name>.owner` holds the folder whose workspace wrote that
  log. A child whose folder differs, or a log with no owner, starts the log
  afresh before its first line, so a name reused for another repo, even while
  the host was down, never reads the old one's output. A starting host removes
  every log whose name has no wanted file, such as one a removal by an older
  swamp's host left.

A workspace's log is under its own folder, so no workspace name can be the
host's `host.log`.

A console root reads a workspace's log and `.owner` file for
`workspace.log` and never writes either; it refuses either when it is not a
regular file ([Reading a workspace's log](./host-console.md#reading-a-workspaces-log)).

The owner follows its workspace's log and prints it, in log mode as serve
prints its records and in `--json` mode as `status: "log"` lines beside the
owner's own events.

## First-time OAuth approval

A workspace in `oauth` mode looks up its admins' and allowed users' names on
first start, and registers its OAuth client when `host.yaml` names none. Without
a collective API key, each needs a person (see
[A hosted workspace](./serve-workspaces.md#a-hosted-workspace)).

The workspace's own serve asks for both, and the host waits for as long as the
code lives ([Needs approval](./serve-workspaces.md#one-approval-for-oauth)).
While the owner follows the status file it reads the approval file beside it,
and prints the URL and code once for each code (`status: "approval"` in `--json`
mode). A root admin can approve it in the [host
console](./host-console.md#needs-approval) instead. Asking in the foreground
before the start was the first design; one path for every workspace, attached or
not, replaced it.

The attached repo keeps the client its vault already holds, and a repo with
none registers its own, unless `host.yaml` names an `oauth-client`, which
replaces it as [Migration](#migration) says; with that client's `provider`
set, only for a repo on that server.

## Upgrades

The attach reads the host record's `version` and `capabilities`:

- **No `attached-start` capability**, or a running host with no record at
  all, is a host too old to read a `start` field. The attach is refused and
  says how to stop that host: its own terminal, `swamp serve host daemon
  disable`, or `swamp serve host stop` once it supports the stop request. No
  record means `.host-lock` is held and still no record exists after 2 s.
- **A host still starting** has already written its record, in state
  `starting`, so it is never taken for an old one. The attach waits for
  `listening`, as the launcher does.
- **Same version:** attach.
- **An older version, with the capability:** with no workspace but
  `host-root` active and a host `startedBy: detached`, the attach restarts the
  host with a stop request whose reason is `restart` and then a detached
  start, and attaches to the new one. Otherwise it attaches, warns and names
  `swamp serve host stop`. A workspace is active here when its wanted file
  says `active`, whatever its observed state: one in `backoff` or `failed` is
  still wanted, and a restart would change its crash count and backoff without
  its owner asking. A wanted file that cannot be read counts as active. An
  attached workspace counts only while its owner lock is held: an owner that
  exited, on a lost host or killed, leaves its wanted file `active`, and the
  host does not run it without an owner.
- **A newer version, or one that cannot be ordered:** attach and warn. Only an
  older host is restarted, since restarting a newer one would downgrade it to
  the attaching binary. Versions are ordered as CalVer, by date, time and patch
  as numbers; a build from source, whose version has no commit, is never older
  or newer, and neither is another build of the same patch. A shell signed in with
  a bare `SWAMP_API_KEY` could start no host to replace it, so it attaches.

The restart is decided before the refusal of a host whose binary an update
replaced: an in-place update leaves the old host both replaced and older, so
otherwise it would never fire on Linux. A replaced host that cannot be
restarted is still refused. The restarter checks the key file the new host
would be given before it stops the old one, and starts the new host straight
after its own stop, without waiting on its own restart. It stops only the host
it judged: if another host is live by then, it judges that one instead. If
someone's `swamp serve host stop` overtakes its restart request, the host
stays stopped and the attach exits saying so.

`update.restart-daemons` restarts scheduler-run daemons
(`restartDaemonsAfterUpdate` in `src/infrastructure/update/daemon_restart.ts`)
and the detached host. Its target fires on a live record that says `startedBy:
detached`. It leaves a host that is still starting, or draining for someone's
`swamp serve host stop`, as it is, and one not older than the version it
installed. Otherwise it writes a stop request whose reason is `restart`, then
makes a detached start with the binary path captured before the update swapped
it, unless a stop overtook the restart or another host came up meanwhile.

On Linux the background update usually runs as the `swamp-autoupdate` systemd
service, a oneshot unit: systemd stops every process left in the unit's cgroup
when the update exits, and a new session does not leave the cgroup, so a host
started there would die with it. An update that finds itself in that unit
(`/proc/self/cgroup`) leaves the host running and the update log says why; the
next `swamp serve --via-host` restarts it if it serves no other workspace. An installed
unit is never rewritten, so changing its `KillMode` would not reach existing
installs. Owners wait
through it, as [When the host dies](#when-the-host-dies) describes, and
`.host-lock` settles the update and an owner both starting a host.

A background update has neither the shell's `PATH` nor its key file, so the
new host is started with the environment the old one kept: a detached host
writes the environment it was launched with to `host.launch-env.json` in its
state folder, readable by its user only, once it holds `.host-lock`; any other
host removes the file. The host writes it rather than the launcher, so two
launchers racing cannot leave the loser's environment beside the winner's
host. The update reads it back through the private-file checks and passes it
through the launcher's allowlist again, so a file changed since cannot add a
variable such as `LD_PRELOAD` to the new host. With no such file, a refused
one, or no binary at the captured path, the running host is left alone and the
update log says why, except for a host with no such file, as one started
before hosts kept it is, which reads as not running. A host that cannot write
the file starts anyway, removes
any it left before and warns in its log. The update finds the state folder from its own
`SWAMP_HOME` and `SWAMP_CONFIG_DIR`, so a host started from a shell that set
another `SWAMP_HOME` is not found and reads as not running.

## Inspecting and stopping the host

Neither command creates `host.yaml` or the state folder. The record is a hint: a
host an older swamp started keeps none. `status` never touches `.host-lock`,
which such a host tries once and would fail to start on, so when no record is
live it says one may still run and is stopped with Ctrl-C or SIGTERM. `stop`
must not report a running host as stopped, so with no live record it tries that
lock and releases it at once, as an attach does.

- **`swamp serve host status`** reads the record and the status files: the
  address, version, pid, who started it, whether the record is live, stopped
  or stale, and each workspace's state. When the record is not live, the
  workspace states are labelled as the host last wrote them, since a host that
  died leaves its status files as they were. It exits 0 whatever it finds.
  Whether an owner holds each workspace comes with the owner lock
  ([Ownership](#ownership)).
- **`swamp serve host stop`** writes `stop-requested` in the state folder and
  waits for the drain. The file holds the reason, `stop` here and `restart`
  from an upgrade or `update.restart-daemons`; a file with no readable reason,
  over 1 KiB or not text, is a `stop`. The host watches its state folder
  already, so it sees the file at its next rescan, removes it, writes
  `state: stopping` and the file's reason as `stopReason` to its record and
  drains every child; that rescan starts no newly wanted workspace. A host
  removes a request left from an earlier host before it writes its record, and
  stop writes one only once a record is live, so a request is never lost and
  never stops the wrong host. With no live record stop writes nothing. It exits
  0 when no host holds `.host-lock`, and non-zero when one still does after 2 s,
  saying how to stop it by hand. It waits up to `--timeout` seconds, 120 by
  default, and exits non-zero naming the pid while the host still drains; a
  Ctrl-C leaves the request, and the host still stops. Stop refuses a host a
  daemon unit runs, and names `swamp serve host daemon disable`, with `--user`
  for a service enabled that way: without it, a swamp binary root owns targets
  the system-wide service only, and disabling one that is not there succeeds. A
  unit someone wrote by hand does not count as daemon-run, so stop says that a
  host that comes back is run by a service. The Windows supervisor's stop works
  the same way, with the file named in `daemonFiles`
  (`src/infrastructure/daemon/windows_supervisor_spec.ts`), for the per-user
  task and the system-wide service alike.

## Port

The attached path uses `host.yaml`'s default `listen.port`: 8080, or 443 with
TLS (see the `host.yaml` table in [serve workspaces](./serve-workspaces.md#the-host)).
Direct serve keeps 9090, so
both modes run on one machine.

## Windows

The attached path supports Windows. `tryLock` is a kernel lock there too, so the
owner lock works as `.host-lock` does. A killed terminal ends the owner and the
kernel releases its lock. The stop request is a file on every platform, so
`swamp serve host stop` needs no signal. The detached host has no console.
Windows has no SIGHUP, so `swamp serve reload` reaches a workspace with
`--server`, as for any serve there.

## Decisions

| Question                                     | Decision                                                                                                                                                                                                                                                                    |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who is the root?                             | `host-root`, at `/`, on every host that takes attached repos. Every user repo is a workspace at `/w/<name>`. A `host.yaml` that sets `root:` still serves that repo at `/`; an attach to it is refused with how to serve that repo at `/w/<name>`. `swamp serve --via-host` inside `host-root`'s folder is refused and names the root's address. |
| How long does the host live?                 | Until stopped. `swamp serve --via-host` starts it detached when none runs and attaches when one does. It never installs a service. No idle exit.                                                                                                                                       |
| How does `swamp serve` opt in?               | `--via-host`, a flag with no variable and no `serve.yaml` key. `SWAMP_EXPERIMENTAL_SERVE_VIA_HOST=1` still attaches for now, with a warning. Direct serve stays the default; making this the default is a breaking migration.                                                        |
| Where do settings come from?                 | Files only. Serve and listener flags and serve variables are refused; general options pass. `--trusted-hosts` and `--reuse-port` are refused as unsupported. Listener keys in `.swamp/serve.yaml` are refused. Proxy and host-trust settings need a host restart.            |
| Who runs the workspace's serve?              | The host. The foreground resumes it with a root admin's effect, by writing the wanted file under the per-name lock, and follows the status file; no root credential, no root audit entry.                                                                                                                |
| How is a terminal's ownership held?          | A kernel lock, `<name>.owner-lock`. The host stops an attached workspace whose lock it can take.                                                                                                                                                                            |
| Which workspaces need an owner?              | Those whose wanted file says `start: attached`. Others run until suspended.                                                                                                                                                                                                 |
| Which name and whose workspace?              | `swamp workspace import`'s rule. The repo stays the operator's own. The address shown is the real `/w/<name>` one.                                                                                                                                                          |
| What environment does the workspace get?     | The invoking shell's, from a user-only file in the state folder, through `hostChildEnv`, under `.swamp/serve.env`. The host itself runs with a minimal environment.                                                                                                       |
| Where do logs go?                            | `logs/host.log` and `logs/workspaces/<name>.log` in the state folder, rolled at 10 MiB. The owner follows its workspace's log.                                                                                                                                              |
| First-time OAuth approval?                   | The workspace's serve asks, and its terminal and the console show the URL and code. The ready deadline waits for the code to expire.                                                                                                                                                                                   |
| When does the owner give up?                 | When the workspace is `failed`. It waits through backoff, and through exit 75 before ready until Ctrl-C.                                                                                                                                                                    |
| How does the launcher know the host started? | The host record. Without one in 30 s, it prints the end of the host's log and exits non-zero.                                                                                                                                                                               |
| What if the host dies?                       | The owner restarts a detached host once and keeps its lock; a second death within 10 minutes exits non-zero. It waits for a daemon unit's restart, and exits for a host run in a terminal.                                                                                                                                                                             |
| What about an upgrade?                       | A host without `attached-start`, or with no record, is refused. Another version restarts an idle detached host, else attaches and warns. `update.restart-daemons` gains a target for the detached host.                                                                                         |
| A second `swamp serve --via-host` in a served repo?     | Beside a live owner, or for a workspace that needs none and runs (`backoff` included), prints the address and state and exits 0. If the owner is gone, or the workspace is `failed`, keeps the lock and becomes the owner.                                                                                                                                                       |
| Simultaneous first starts?                   | `.host-lock` and exclusive creation of `host.yaml` pick one host; the other launcher attaches.                                                                                                                                                                              |
| Inspecting and stopping the host?            | `swamp serve host status` and `swamp serve host stop`, through a stop request file. Stop refuses a daemon-run host. As PID 1, a detached start is refused.                                                                                                                  |
| Which port?                                  | `host.yaml`'s default, 8080 or 443 with TLS. Direct serve keeps 9090.                                                                                                                                                                                                                       |

## Execution plan

Each item was one lab issue and one PR, built behind a gate, the variable
`SWAMP_EXPERIMENTAL_SERVE_VIA_HOST`, which [the flag](#the-opt-in) then replaced
(swamp-club#6626).

1. **Refuse `root:` in `host.yaml`**, behind the gate (swamp-club#5695). Built,
   then undone: a host with `root:` starts and serves as it always did, and only
   an attach to it is refused, as [The root](#the-root) describes.
2. **Attach to a running `swamp serve host`**, behind the gate. The gate module
   and its fitness test, [Settings](#settings), [The attached start](#the-attached-start),
   [Ownership](#ownership), the `start` field, [Names](#names-and-whose-workspace),
   [Environment](#environment), the per-workspace log, the host record and the
   version check in [Upgrades](#upgrades).
   Without a running host it refuses and names `swamp serve host`. Done when
   the in-repo acceptance tests for these pass. After 1.

   Item 2 may be filed as two issues when one PR would be too large to review:
   first the host's side (the owner lock check, the `start` field, the
   environment file, the per-workspace log and the host record), which nothing
   calls yet; then the gated attach that uses them.
3. **The detached start.** [Starting a detached host](#starting-a-detached-host),
   `logs/host.log`, [When the host dies](#when-the-host-dies),
   [Simultaneous first starts](#simultaneous-first-starts), the restart on
   upgrade and the `update.restart-daemons` target, and
   [Inspecting and stopping the host](#inspecting-and-stopping-the-host), behind
   the gate. Done when the remaining acceptance tests pass. After 2.

   Item 3 is filed as two issues: the detached start, `logs/host.log` and
   simultaneous first starts (swamp-club#5700); then what an owner does when
   the host dies, the restart on upgrade and the `update.restart-daemons`
   target (swamp-club#5864).

## Migration

Moving a repo from direct serve to the attached path:

- **Address.** `/` becomes `/w/<name>`. Saved servers, worker connect URLs,
  checkouts and webhook senders are pointed at the new address by their owners.
  `swamp auth server-login` against the new address signs a client in again.
- **Port.** 9090 becomes 8080, or 443 with TLS, `host.yaml`'s default. Set `listen.port` in
  `host.yaml` to keep another.
- **Stop the direct serve first.** Serve holds the datastore's writer lease for
  its whole life. A workspace's serve beside it exits 75 before it is ready,
  saying to stop the other serve, and the host retries it until that serve
  stops. It does so when the other serve publishes no address a follower could
  reach, as a plain `swamp serve` does, wherever that serve runs; it would
  otherwise follow that serve and never become ready. Beside a serve with an
  `--advertise-address` it follows as a node of that team, and if it still has
  no connection to that address after 30 s, as with a certificate it does not
  trust, it exits 75 naming the cause. A workspace on a host older than this
  check stays `starting` instead; the attach warns that the host is older.
- **The other order.** A plain `swamp serve` started beside a hosted workspace
  warns that the other serve holds the datastore and how to stop it. It waits,
  not ready, and takes over once the other stops; a `swamp serve --via-host`
  after that is refused until it stops.
- **The v3 datastore claim.** The owner claim is keyed by address. Release it
  with `swamp datastore release` under the old address and claim it with
  `swamp datastore claim --address <host address>/w/<name>`, as
  [Team mode: claiming a datastore](../enablers/datastores.md#team-mode-claiming-a-datastore-datastore-rework-phase-5)
  describes.
- **OAuth client.** A `host.yaml` `oauth-client` replaces the repo's own, as for
  any child, so delegation links made under the repo's client are no longer
  found and MCP clients register again. A repo whose `host.yaml` names none
  keeps registering its own.
- **The registry entry.** Attach leaves the repo registered. `swamp workspace
  remove` takes the entry away and leaves the folder.
- **A host that set `root:`.** It keeps running as it is. To attach other repos
  to it, follow the steps the attach's refusal lists: import that repo, remove
  `root:`, restart the host, set `host-root`'s `auth.mode` to what the repo's
  `serve.yaml` set and restart, resume the workspace, and point its clients at
  `<address>/w/<name>`. `host-root` takes `/`: it starts in auth mode `none` and
  decides who manages the host, so until its auth is set anyone on the machine
  can, and a host behind a proxy refuses it. A client still set to the bare
  address reaches `host-root` without an error.

## Acceptance tests

**In this repo** (`integration/`, in-process, a second swamp process through
`startProcessHost` where one is needed; no CLI subprocess):

- A host with `root:` starts, serves that repo at `/`, and keeps a record
  without `attached-start`; an attach to it is refused, naming the import
  command and the address, and registers nothing.
- `swamp serve` reaches the attach only through the opt-in: one module names the
  deprecated variable, the help schema is the same whatever it says, and the
  host's child environment never carries it.
- The variable warns that the flag replaces it, and the flag does not warn.
- A workspace beside a serve that holds the same datastore's lease is refused
  with exit 75 until that serve releases it, unless it publishes an address. One
  that cannot connect to the published address exits 75 with the cause.
- Each refused flag, serve variable and `.swamp/serve.yaml` listener key.
- An attach registers by the import rule, writes `start: attached`, and its
  workspace answers at `/w/<name>`.
- A rescan between an owner's environment-file write and its wanted-file write
  keeps the file, for a first attach and for a workspace last resumed without
  an owner.
- A takeover by a second `swamp serve --via-host` writes its own environment file and
  record, does not restart the running workspace, and its Ctrl-C suspends it.
- A stop request drains every child and leaves the record `stopped` with its
  reason; a request left from an earlier host is removed at start and stops
  nothing.
- `stop-requested` with `restart` gives `stopReason: restart`, and owners wait
  through it.
- Releasing the owner lock stops the workspace and removes its environment
  file; a later owner's record is not stopped by an earlier owner's exit, and an
  owner attaching while the host acts on an ownerless workspace keeps its
  environment file and is started once the old serve drains.
- A restarted host keeps running an owned workspace and keeps stopped one with
  no owner.
- The environment file goes through `hostChildEnv`, under `.swamp/serve.env`,
  and a link, an oversize file or one others can read is refused.
- A host without `attached-start` in its record is refused.
- The host record is written in state `starting` once the lock is held, moves
  to `listening` once bound, reads stale after a crash, and is left `stopped`
  with its reason on a clean exit; a held lock with no record is refused as an
  old host; an owner whose host was stopped exits and does not restart it.
- A second `swamp serve --via-host` exits 0 for a workspace with a live owner, also while
  the host is acting on an ownerless one, and becomes the owner of one whose
  owner is gone.
- A root admin's resume of an attached workspace makes its owner exit 0 without
  writing, and the workspace keeps running.
- An owner exits on a record with `stopReason: stop` in any state unless a
  daemon runs the host, waits on `restart`, restarts a stale detached host
  once, waits for a daemon-run one and exits for a foreground one.
- A host started while a launcher or an attach checks `.host-lock` starts
  anyway, after retrying its lock.
- A detached host started from a shell with `SWAMP_API_KEY_FILE` and no
  `auth.json` passes the account gate, also with no network when the shell
  holds `SWAMP_SIGNIN_TOKEN`; a shell with `SWAMP_API_KEY`, or an
  unreadable or empty key file, is refused before a host is launched.
- Two hosts started at once leave one record, the loser's `host_state_locked`
  exit does not fail its launcher, and both launchers attach to it.
- A stop request drains every child, and a daemon-run host refuses it.
- `logs/workspaces/<name>.log` rolls at the cap.

**In `swamp-uat`**, against the compiled binary:

- Plain `swamp serve` still listens on 9090 at `/` while a host runs.
- `swamp serve --via-host` beside a direct serve of the same repo says to stop
  that serve, and is ready once it has stopped.
- `swamp serve --via-host` starts a host, prints the address, and Ctrl-C stops the
  workspace and leaves the host.
- A second `swamp serve --via-host` prints the state and exits 0.
- A killed terminal leaves the workspace stopped.
- Every refusal's message and exit code.
- An upgrade restarts an idle detached host.
- `swamp serve host status` and `swamp serve host stop`.
- A `host.yaml` with `root:` starts and serves that repo at `/`.
- `swamp serve host status` and `stop` work with no variable set.

## Built

Two items of the earlier plan shipped and carry over:

- `host.yaml` takes an optional `version` key and refuses a newer one
  (swamp-club#5341).
- A host can start from an in-memory `HostConfig` (`HostConfig.fromValue`), not
  only from `host.yaml` (swamp-club#5342).

For a host that sets `root:`:

- An attach is refused by `refuseRootKeyIn` in
  `src/serve/host/root_key_refusal.ts`, which `runAttachedStart` asks before it
  starts or restarts a host, and when the host it found takes no attached repo.
  The name the refusal prints is the one import gives (`importedWorkspaceName`
  in `src/libswamp/workspace/workspace_store.ts`).

From item 2 of this plan:

- [The opt-in](#the-opt-in) is decided by `serveViaHostOptIn` in
  `src/domain/serve/serve_via_host_gate.ts`, and
  `integration/serve_via_host_rules_test.ts` holds that no other production file
  names the variable, that the module imports nothing outside the domain layer,
  that only `swamp serve` reaches the attach, inside the branch on the opt-in,
  and that the help schema is the same whatever the variable says.
- A hosted workspace that would follow a serve it cannot reach is refused by
  `unreachableServeLeader` in `src/domain/datastore_v3/serve_leader.ts`, or by
  `hostedFollowerGivesUp` in `src/serve/follower_ready.ts` when the address it
  publishes cannot be connected to, for every workspace of a host, attached or
  not.
- The host drops the variable from every child it starts, in any case, and a
  workspace's `.swamp/serve.env` that sets it is refused (`DROPPED_NAMES` in
  `src/serve/host/child_env.ts`).

And on every host, with [Ownership](#ownership) and [Environment](#environment)
only on one without `root:` (`takesAttached` in
`src/serve/host/host_config.ts`):

- The host record: `HostRecord` and its liveness rule in
  `src/domain/serve/host_record.ts`, the file in
  `src/infrastructure/persistence/host_record_file.ts`, written by
  `startServeHost` through `src/serve/host/host_record_writer.ts`.
  `capabilities` holds `attached-start` (`ATTACHED_START_CAPABILITY`), or
  nothing on a host with `root:`. `startedBy` is a hint, as the record is;
  `daemon enable` writes the marker into the unit's environment, and the host
  drops it from every child.
- The host retries `.host-lock` for up to 2 s at its own start.
- The per-workspace log, as [Logs](#logs) describes.
- [Ownership](#ownership) and [Environment](#environment), the host's side,
  which nothing writes for yet: the owner lock in
  `src/infrastructure/persistence/workspace_owner_lock.ts`, tried at startup
  and at every rescan by `checkOwners` in `src/serve/host/workspace_owners.ts`
  for each workspace that needs an owner and each `<name>.env.json`; the keep-
  stopped order and the owner's environment in
  `src/serve/host/workspace_reconciler.ts`; the file's checks in
  `src/serve/host/attached_env_file.ts`, sharing `readPrivateFile` with
  `.swamp/serve.env`. A record that needs an owner whose environment file is
  missing or refused is held, naming the file.
- `swamp serve host status` and `swamp serve host stop`, as
  [Inspecting and stopping the host](#inspecting-and-stopping-the-host)
  describes, registered in `SERVE_HOST_ROUTES` in
  `src/cli/commands/serve_routes.ts`. The request is parsed in
  `src/domain/serve/host_stop_request.ts` and kept in
  `src/infrastructure/persistence/host_stop_request_file.ts`; `startServeHost`
  sweeps it at start and takes it at each rescan, and `serveUntilStopped`
  drains with its reason. Nothing writes `restart` yet.

- The attached start: `swamp serve`'s action hands off to
  `src/cli/commands/serve_attach.ts` before any direct-serve setup. The
  refusals are decided in `src/domain/serve/attached_settings.ts` from the
  command's own options, the shell and `.swamp/serve.yaml`; the host, takeover
  and follow decisions in `src/domain/serve/attached_start.ts`; and
  `runAttachedStart` in `src/serve/host/attached_start_runner.ts` runs the
  steps over injected effects, removing the environment file and releasing
  the owner lock on every way out. The owner writes its file with
  `writeAttachedEnvFile`, beside the host's reader, and follows the
  workspace's log with `src/serve/host/workspace_log_follower.ts`.

From item 3 of this plan, the detached start
(swamp-club#5700):

- With no live record and `.host-lock` free, `hostVerdict` in
  `src/domain/serve/attached_start.ts` says start, and as PID 1 refuses.
  `startDetachedHost` in `src/serve/host/detached_host_launcher.ts` launches
  the host and waits by `launchWaitVerdict` (`src/domain/serve/detached_host.ts`),
  which reads a lost race from the lock and the record, never the exit code.
  On a failure it prints the end of `logs/host.log`.
- The environment is `detachedHostEnv` in `src/serve/host/detached_host_env.ts`.
  Beside the list in [Starting a detached host](#starting-a-detached-host), it
  passes the proxy and CA settings (`HTTPS_PROXY`, `SSL_CERT_FILE`,
  `SWAMP_CA_CERT` and the like), the telemetry opt-out (`SWAMP_NO_TELEMETRY`,
  `DO_NOT_TRACK`, and `--no-telemetry` on the launching command as
  `SWAMP_NO_TELEMETRY=1`, which the attach also writes into the workspace's
  environment file), `SWAMP_TELEMETRY_ENDPOINT`, `SWAMP_CLUB_URL` and `SWAMP_SIGNIN_TOKEN`. None
  holds a cloud credential, and without them a host the user never started by
  hand would ignore their opt-out, talk to a different swamp-club, or fail the
  account gate offline where its shell passed on a sign-in token. It sets
  `SWAMP_SERVE_HOST_STARTED_BY=detached`, which the record reports.
- A child's stdio cannot be pointed at a file, so the launcher
  (`launchDetachedHost` in `src/serve/detached_host_process.ts`) starts a log
  relay, a `main.ts` fast path like the telemetry sender's
  (`src/serve/host/host_log_relay.ts`). The relay starts `swamp serve host`
  with piped output and writes it to `logs/host.log`, 0600 on POSIX, rolled at
  10 MiB. The relay runs in a helper temp dir (`helperProcessEnv`), so as the
  first process of a freshly updated binary it never leaves the CLI a partial
  code cache, and gives the host the launch env's own temp dir back. The relay
  never writes the host's stdin. A detached host reads end of file there as a
  lost relay: it drains without recording a stop, so its record reads stale.
- On Unix the relay runs in its own session (`setsid`, from Deno's `detached`).
  On Windows Deno's `detached` sets `DETACHED_PROCESS` and
  `CREATE_NEW_PROCESS_GROUP`, so no console is created and the launcher's
  Ctrl-C never reaches it. Every console child of such a process would open a
  visible window, so the launcher runs the relay under `conhost.exe
  --headless`, as the Windows daemon task does. A launcher that is itself in a
  kill-on-close job without breakaway still takes the host with it; Deno cannot
  set `CREATE_BREAKAWAY_FROM_JOB`.
- An update replaces the binary in place, after which a running host's
  `Deno.execPath()` names `<path> (deleted)` and every workspace it starts
  fails. An attach reads that from the host's `/proc/<pid>/exe`
  (`executableReplacedOf` in `src/infrastructure/runtime/process_ancestry.ts`)
  and refuses as `replaced` before registering, naming `swamp serve host stop`,
  unless the host can be restarted for the upgrade (below). Spawning children as `/proc/self/exe` instead would keep such a host working,
  but it makes `/proc/self/exe` their `argv[0]`, which the v2 freeze scan and
  the kill guard read to recognise swamp processes.

From item 3 of this plan, the dead host, the restart on
upgrade and the update target (swamp-club#5864):

- What an owner does once its host is gone is `hostLossVerdict` in
  `src/domain/serve/host_loss.ts`, run by the follow loop of
  `runAttachedStart` once `followVerdict` says the host is gone. A restart or
  a returning host goes back through `findHost`, so a restart is a detached
  start with the owner's own environment and the key checks of any start. It
  launches the binary path the owner read when it started: once an update
  renames a new binary over it, `Deno.execPath()` names the deleted file.
- `hostVerdict` waits on a record stopping or stopped for a restart, and gives
  `restart` for an older idle detached host. Versions are ordered by
  `isNewerCalVer` in `src/domain/update/calver.ts`,
  which the update notice also uses. The write-then-wait of
  `swamp serve host stop` is `stopHostAndWait` in
  `src/serve/host/host_stop.ts`, shared by the stop command, the attach and
  the update target; asked to restart a host already stopping for a restart,
  it waits without writing a second request.
- The kept environment is `src/serve/host/host_launch_env_file.ts`, written
  by `startServeHost` from the environment `swamp serve host` read at its
  start. The update target is `detachedHostRestartTarget` in
  `src/cli/commands/update.ts`, which loads `restartDetachedHost`
  (`src/serve/host/detached_host_restart.ts`) only when it runs; the binary
  path is captured by `daemonRestartScope` before the swap, and
  `launchDetachedHost` starts it in place of its own.
- The foreground takes no [OAuth approval](#first-time-oauth-approval) itself.
  The workspace's serve asks for it, and the owner's terminal prints the URL and
  code from the approval file.

The root and `swamp workspace` write wanted files too: the `start` field is read
by `HostedWorkspace` and its file store, and a resume or suspend through either
writes none. A host with `root:` holds a record with `start: attached` stopped,
naming `root:` and `swamp serve workspace resume`. It tries the owner lock only
of a workspace with an environment file, to remove the file once its owner is
gone.

## Open questions

- Should `swamp serve host status` show each owner's pid and terminal, or only
  whether one holds the workspace?
- When the attached path becomes the default, does a repo's direct-serve
  `serve.yaml` listener block move to `host.yaml` automatically, or stay a
  refusal?
