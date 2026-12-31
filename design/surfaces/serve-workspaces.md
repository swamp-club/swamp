---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-02 @ e0ddeea8c
---

# Serve workspaces

**Status:** Partly built. Addresses with a path, the host, lifecycle and sign-in
(steps 1 to 15 of the [execution plan](#execution-plan)) are built, as are
default off (step 24), taking the workspaces from the registry (steps 19 to 21),
a host with no host folder (steps 22 and 23) and removing the host folder layout
(step 26): `swamp serve host` reads `<config dir>/host.yaml`, lists every entry
of the workspace registry, runs a serve for each one whose wanted file says
`active` and names its folder, and its root takes the `workspace.*` requests,
creates workspaces in the workspace location and issues sign-in codes. A
dashboard session cookie per path (step 16), the sign-in under a workspace
segment (step 17) and the switcher listing the host's workspaces (step 18) are
built. [One approval for OAuth](#one-approval-for-oauth) (steps 28 to 32) is
built only for a workspace that waits on an approval (step 31). It describes how
one address hosts several serves, which [promoting a local
workspace](./workspace-promotion.md) to a server assumes. [Serve via a
host](./serve-via-host.md) covers `swamp serve --via-host`, which runs a repo as a workspace
of one persistent host per user, whose root is always `host-root`. [Managed local
serve](./managed-local-serve.md) covers `swamp serve local up`, which keeps a repo
served by that host and sends its commands there.

## Outcome

A team runs one host at one address. Several teams each have a **hosted
workspace** on it: their own definitions, datastore, vaults, schedules,
webhooks, grants and tokens. A person or a CI job points a client at a
workspace's address and everything works as it does against a serve today.

```
https://serve.acme.internal/              the root workspace
https://serve.acme.internal/w/edge-dns    a hosted workspace
https://serve.acme.internal/w/cost-reports
```

There is one list of workspaces on a machine: the workspace registry that
[workspace](./workspace.md) describes. A host serves entries from it. A
workspace a request creates on the host is a registry entry like any other, and
a repo its user registered with `swamp workspace import` is served where it is
once someone resumes it. [The host](#the-host) describes how.

## The idea

**A hosted workspace is a whole serve.** It is an ordinary `swamp serve`
process for an ordinary repo, reached through a path on the host's address.
Nothing serve does is redone for many tenants. Authentication, grants, tokens,
audit, the scheduler, webhooks, the worker gateway and the datastore API all
stay per serve, so they are per workspace by construction.

**The host is not a serve.** It is a small process, `swamp serve host`, that
holds the listener, forwards each request to the right serve and keeps the
serves running. It has no repo. It loads no extension, opens no datastore and
authenticates no one.

Three things are new:

1. **Addresses with a path.** A workspace's server address is
   `<host address>/w/<name>`. Every client builds its requests from the whole
   address, not from its origin.
2. **The host.** A router and a supervisor in one process.
3. **Workspace lifecycle.** Creating, listing, suspending and deleting a
   workspace are requests to the root workspace.

The **root workspace** is the serve that answers every path outside `/w/`. It
is a child of the host like any other, and it is the one that takes lifecycle
requests. A host can run without one.

## Why this shape

**One swamp process serves one repo.**

- The extension type registries (models, vaults, datastores, reports, webhooks)
  are process-wide and keyed by type name. Two repos that define the same type
  would collide.
- Several process-wide holders carry one repo's object: the remote step
  dispatcher, the worker pool reader, remote-only mode, the datastore lock gate
  and the auto-resolver.
- Extension code runs in the serve process, unsandboxed.
- Some failures are the process's: a serve that loses its datastore's writer
  lease exits 75.

Hosting several repos in one process means making all of that per-repo, and
moving extension code out of the process so one workspace cannot stall or crash
the others. A process per workspace needs none of it, and a later move to one
process would not change anything a client sees.

**The host runs no repo code.** If the listener lived in a serve, that serve's
extensions could stall or crash it, and its exit 75 would stop every workspace
with it. Kept apart, a failing serve is one child restarting, the root
included. The local dashboard's hub already runs this way.

**Access control is written for one datastore.** Tokens, grants, groups and
delegations are records in the serve's own datastore, and
[access-control](../enablers/access-control.md) reasons about them together.
Keeping each workspace a whole serve keeps that design intact. A person still
signs in once; see [Sign-in](#sign-in).

**One serve per v3 datastore.** Serve holds the datastore-wide writer lease for
its whole life, so two serve processes cannot write two namespaces of one
datastore. A hosted workspace has its own datastore.

**The address is already keyed with its path.** `normalizeServerUrl` keeps the
path, so `servers.json` credentials, the datastore owner claim and a team-mode
checkout's copy already tell `…/w/edge-dns` from `…/w/cost-reports`.

## Addresses

Most clients already build their requests from the normalized address with its
path: the CLI's WebSocket and `/api/v1/request` calls, `auth server-login`,
`workflow cancel` and the v3 datastore client. One client is known to drop the
path:

- The worker's data-plane client derives its base URL from the connect URL with
  the path reset to `/`, and resolves each route against that base as an
  absolute path (`src/worker/data_plane_client.ts`).

The worker cannot keep its whole connect path, or even infer the prefix a
forwarder removed: serve accepts a control socket on any path, so existing
proxies that route the socket on a path of its own reach serve today with the
data plane at the root, and either inference would move them. The prefix is
therefore declared, never inferred. A forwarder that removes a prefix sends it
in `X-Forwarded-Prefix`; serve reads that header only with `--trust-proxy` and
passes it to the worker in the enroll reply (`forwardedPrefix`). The worker
keeps the prefix only when it starts its own connect path, and the client joins
each route onto that base instead of resolving it as an absolute path. Without
the header every worker keeps the root, as now. Only the origin of an explicit
`--data-plane-url` is used; a path in it is ignored. The proof is a test that
runs every client against a serve stand-in behind a forwarder that strips a
prefix. A client the list above missed fails there.

Apart from passing that header on, serve needs no change for this. Behind a
forwarder it already takes the public host name in `--trusted-hosts` for its
`Host` and `Origin` checks, and reads the caller's IP from the forwarding header
with `--trust-proxy`. Its `--address` already names the address clients use,
which the owner claim compares. The URLs serve hands out in `/auth/info` and the
device flow are the OAuth provider's, not its own.

This part stands alone: it lets an ordinary serve sit under a path on a shared
reverse proxy. The dashboard is the exception; see [Dashboard](#dashboard).

## The host

`swamp serve host` is listed as a preview feature. It reads
`<config dir>/host.yaml` and keeps a **state folder** at `<data dir>/host/` of small files, one wanted file, one
status file and one lock per workspace, and no repo
(`src/serve/host/host_layout.ts`). An attached workspace also has an owner
lock and an environment file there ([Ownership](./serve-via-host.md#ownership)). Its workspaces are the registry's entries,
and a workspace a request creates goes in the workspace location, beside the
user's own.

The host logs which `host.yaml` it read. With none in the config dir, the
first run creates one and starts from it (`src/serve/host/default_host_yaml.ts`):
a listener on `127.0.0.1:8080` whose address is `http://127.0.0.1:8080`, with
every other key written as a comment saying what it does. Off loopback needs
TLS files no default can name, so the created file never listens off loopback.
It is created exclusively, a temp file hard-linked into place: an existing
`host.yaml`, even an invalid one, is never replaced, and of two hosts starting
at once one writes it and the other reads it. The host reports the file it
created before it listens, a line of its own in `--json`. The created file
names no root, so the host uses its root workspace, and the line names it.
Relative paths in `host.yaml` are taken from the config dir. One host runs per
state folder: the host holds an
exclusive kernel lock on `.host-lock` there while it runs
(`src/infrastructure/persistence/host_state_lock.ts`), which the kernel
releases when the process dies, and a second host exits naming it. The file
has no `.lock` suffix, so no workspace's own lock can be it.

The state folder also holds what `swamp serve --via-host` needs to attach to the
host ([serve via a host](./serve-via-host.md)). `<name>.owner-lock` is a
kernel lock the terminal that started a workspace holds; the host stops an
attached workspace once it can take that lock. `<name>.env.json` holds that
terminal's environment for the workspace. `logs/host.log` holds the host's log.

The host also keeps `host.record.json`, written
as soon as the host holds `.host-lock` and kept current through `starting`,
`listening`, `stopping` and `stopped`, which gives its pid, version,
capabilities, address and state, and `logs/workspaces/<name>.log` holds each
workspace's log, rolled at 10 MiB ([serve via a
host](./serve-via-host.md#logs)). `stop-requested` asks the host to drain and
exit, which `swamp serve host stop` writes; the host takes it at its next rescan
and removes one left from an earlier host before it writes its record.

The host holds the listener and its TLS certificate. A request whose path
starts with `/w/<name>/` goes to that workspace's serve with the prefix
removed. Every other path goes to the root workspace's serve unchanged, or
answers 404 when the host has no root. The `/w/` prefix belongs to the host, so
a route the root's repo defines under `/w/`, such as a webhook route, is never
reached.

```
                 https://serve.acme.internal
                              │
                  swamp serve host                  no repo, no extensions,
                  ├─ router ─────────────────┐      no datastore
                  └─ supervisor              │
                        │                    ▼   127.0.0.1:<port>
          ┌─────────────┼─────────────┬─────────────┐
     swamp serve   swamp serve   swamp serve   swamp serve
     (root, at /)  (edge-dns)    (cost-reports) (…)
                                            each: own repo folder, datastore,
                                            vaults, grants, tokens, schedules
```

**Router.** It forwards HTTP requests with their bodies streamed in both
directions, never buffered, so SSE and the worker data plane pass through. A
WebSocket is relayed frame by frame between the caller's socket and one the
router opens to the child, with the query, subprotocols, `Origin` and cookies
carried over. The router passes `Authorization` and `Origin` through
untouched: each serve authenticates its own callers and the router adds no
credential. To a workspace it forwards only that workspace's own dashboard
session cookie and removes every other, since the root's cookie is scoped to a
prefix of every workspace's path and a browser sends it under `/w/` too; the
root's requests keep every cookie. It overwrites `X-Forwarded-For` with the
one caller address it resolved (its socket peer, or with `trust-proxy` the
rightmost entry after `trusted-proxy-hops` proxies), so each child, which runs
with `--trust-proxy` and one hop, reads exactly that address and never a chain
a caller started. It overwrites `X-Forwarded-Host` with the caller's `Host` and
`X-Forwarded-Proto` with the listener's protocol, so a caller cannot supply its
own. Serve reads the protocol for its dashboard session cookie's `Secure` flag
and expected origin, so the router, which terminates TLS, must send it. It sets
`X-Forwarded-Prefix` to `/w/<name>` for a workspace and removes it for the
root, so a worker's data plane follows the workspace it connected to. A host
that is itself behind a proxy is told so in `host.yaml` and passes on what that
proxy reports, with a workspace's `/w/<name>` appended to the proxy's prefix. A
workspace that is not running answers 503 with its state. An unknown name
answers 404.

The router needs nothing for MCP: a serve that turns on `/mcp` is reached at
`<host>/mcp` for the root and `<host>/w/<name>/mcp` for a workspace, and
authenticates the call itself ([mcp](./mcp.md)). OAuth sign-in for MCP clients is offered by
the root workspace only; a workspace under `/w/<name>` keeps serve tokens.

HTTP goes to the child over `node:http`, not `fetch`: Deno's `fetch` sends a
streamed body chunked and drops its `Content-Length`, which the v3 datastore's
chunk upload requires. `node:http` keeps `Content-Length` and `Host` and does
not decode the reply. A WebSocket is opened with Deno's client, which sets
`Host` from the URL, so a child reads the public host from `X-Forwarded-Host`.
That client reports a refused handshake's status only in its error text, so
the router answers the caller with the child's 4xx or 5xx status and a body of
its own; the child's body and headers (a `Retry-After`) do not survive, which
no WebSocket client could read anyway. The child is asked once, so a refused
credential is never sent twice. A redirect, whose `Location` is lost, and a
child that never answered both reach the caller as 502.

Every request the host makes to a child, forwarded, relayed or a readiness poll,
goes straight to the child's port and ignores the host's proxy variables
(`src/serve/host/child_client.ts`): the port is the host's own loopback, which
no proxy belongs between. The children inherit those variables, so their own
outbound requests use a proxy as under plain serve, except the redeem request of
a workspace given the host's listener (see [Sign-in](#sign-in)).

The worker data plane is HTTP/2 only under TLS and HTTP/1.1 over plain TCP,
with the same handlers. The hop from the router to a child is plain loopback
TCP, so the child side needs nothing new.

The local dashboard's hub also forwards `/w/<name>/…`
(`src/serve/local/workspace_hub.ts`), but only a fixed list of reads to a
read-only child. The router is new code with the same path shape.

**Supervisor.** One `ManagedServe` per child holds the wanted state, the
observed state, the crash count and the backoff. Its `step` is pure: from one
event and the time it returns the next state and one action (spawn, stop or
wait). Observed states are `stopped`, `starting`, `ready`, `backoff` and
`failed`.

- `starting` becomes `ready` when `GET /ready` on the child's port returns 200.
  Serve listens before it is ready, so a listening port is not enough. The poll
  ignores the host's proxy variables, as every request to a child does.
- Exit 75 from a ready child means a restart is safe, as after a lost writer
  lease. The child is started again after a short backoff and the exit never
  counts as a crash. Serve also exits 75 for a temporary refusal at startup,
  such as an unreachable auth server or a busy writer. An exit 75 before ready
  backs off like a crash, doubling up to the cap, but never counts toward
  `failed`: the serve retries until what it waits on comes back, and reaching
  `ready` resets the backoff.
- Any other exit the host did not ask for is a crash: exponential backoff,
  capped. Repeated crashes inside a window hold in `failed` until someone
  resumes the workspace. Suspending or deleting a failed workspace leaves it
  `failed`; like `stopped`, it has no child, so removal accepts either.
- Stop is SIGTERM, so serve's drain path runs. A child still running after a
  grace is killed. The grace defaults to more than a default serve shutdown
  takes, and a workspace whose repo raises its drain timeout is given a longer
  one.
- A child not ready within a deadline is stopped, and that counts as a crash.
- A child's log records go to the host's log at their own level, tagged with
  its serve, as do its stderr lines, at info. Its last stderr lines are kept as
  the reason it exited; a log record is never part of that reason.

**Children.** Each child is `swamp serve --json --json-log-lines` in its repo folder, configured
by that repo's own `serve.yaml`. The host adds `--host 127.0.0.1`, `--port 0`,
`--address` with the child's public address, `--trusted-hosts` with the host's
public name, `--trust-proxy` and `--exit-on-stdin-close`. The child reports the
port it got on its `--json` listening line. The hidden `--json-log-lines` adds
its log records to that output, one `status: "log"` line each, which the host
reads before and after the listening line (`src/serve/host/child_log_line.ts`).
A record is written at the level the child's own repo sets and then passes the
host's; one longer than 8192 characters is cut. Records a run logs under its own
method or workflow stay out, as they do from plain serve's log. With OTel log
export on, a child exports its records itself and the host does not export them
again. A workspace's child also prints a `status: "repo"` line, saying how its
repo is set up, once it is ready and after a reload that changes it; a host with
a console root keeps it ([How the repo is set
up](./host-console.md#how-the-repo-is-set-up)) and any other drops it. The root
alone is also given the state folder and the host's address, as the hidden
`--host-workspaces-dir` and `--host-address`, which make it the serve that takes
the [lifecycle requests](#lifecycle). A host with no `root:` in `host.yaml` also
gives its root the hidden `--host-console`, which makes its page the [host
console](./host-console.md). A workspace is also given the root's address, as
the hidden `--root-address`, which [Sign-in](#sign-in) uses; a host with no root
gives none. When the host's listener is plain HTTP, the workspace is given that
too, as the hidden `--root-listener`. The child inherits the host's environment,
as plain serve inherits its operator's, so models and workers see what they
would under plain serve. `SWAMP_REPO_DIR` and `SWAMP_DATASTORE` are dropped,
since they would point every workspace at one repo or datastore, and
`SWAMP_HOME` and `SWAMP_CONFIG_DIR` are pinned (`src/serve/host/child_env.ts`).
A workspace adds to or overrides that environment with `.swamp/serve.env` in its
own repo (`src/serve/host/workspace_env.ts`): blank lines, `#` comments and
`NAME=value`, optionally after `export`, with quotes around a whole value
stripped and nothing expanded. The host reads it at startup and at every rescan
and lays it over the inherited environment when it spawns that workspace's
serve, so workers get it through the workspace's own `dispatch-env-allow` as
they get anything else. A relative path in it resolves against the workspace's
repo, where the child runs, not where the host started. It cannot set a name the
host drops, pins or blanks, nor a serve setting, which belongs in the
workspace's `serve.yaml`. The host keeps the workspace stopped, naming the line
or the cause in its status but never a value, while the file is malformed,
larger than 64 KiB, a link, outside the repo by its real path, or readable by
others (the check `swamp` applies to a vault key file). Once a workspace's serve
is known, the host acts on a changed file only when two rescans in a row read it
the same way, so an editor's save caught half-written neither stops it nor drops
its values; a running workspace is then stopped when its file turns bad. On
Windows a passed permission check is kept for up to a minute while the file's
modification time and size hold, since each check runs `icacls`. A file created
outside the user's profile inherits read access for every local user there and
is refused until its inheritance is removed; the refusal names the `icacls`
command. A change to a good file reaches the workspace's next start; a live
serve is not restarted, so a suspend and resume applies it now. The root ignores
the file and warns at startup: it is the operator's own serve and runs with the
host's environment. The file is in the repo because it holds the team's own
credentials, which go with the workspace and are deleted with it; swamp's
managed `.gitignore` section ignores `.swamp/`, and a repo that turned that
section off must ignore the file itself. The OAuth client secret is the
operator's and must not reach a team, so a folder holding it keeps the workspace
stopped. No serve setting is passed: an environment variable outranks each
workspace's `serve.yaml`, so one would set grants, addresses and policy (the
explicit-grant rules, the dispatch allow-list, run limits) for every workspace,
unseen by its team. Every name in `SERVE_ENV_MAP` (`src/serve/serve_env_map.ts`)
is held back, and the OAuth client secret with it, except `SWAMP_CA_CERT`, the
operator's outbound trust. The host warns at startup for each one it holds back.
`SWAMP_SERVE_CERT_FILE` and `SWAMP_SERVE_KEY_FILE` are set empty, which outranks
a `tls:` block in the repo's `serve.yaml`: the host terminates TLS and polls
`/ready` over plain loopback HTTP. A workspace `swamp serve --via-host`
attached gets its owner's environment from a file in the state folder in place
of the host's, through the same rules and under its `.swamp/serve.env` ([serve
via a host](./serve-via-host.md#environment)).

The host is one trust domain, as plain serve is: whoever starts it is trusted
by every workspace, as plain serve's operator is trusted by its repo. Every
workspace's models see the host's whole environment, cloud credentials
included, by the same rules as under plain serve: code inside the serve reads
all of it, a method's external tool gets it without `SWAMP_*`, and a worker
gets what the workspace's own `dispatch-env-allow` lets through. Only serve
settings are held back, because they would override a team's `serve.yaml`
where the team cannot see it. A workspace's `.swamp/serve.env` lets two
workspaces hold different credentials, but it separates configuration, not
trust: every workspace's code runs as the host's user and can read another
workspace's file.

A serve with auth mode `none` relies on its loopback bind and its Host check to
stay private. Behind the router that bind no longer hides it, so a host whose
listener is off loopback refuses to start or route to a child in auth mode
`none`. A host on loopback behind a proxy refuses it too, since the proxy in
front is usually public: one with `trust-proxy: true`, or one whose `address`
is not a loopback name, since each child trusts that name in its Host check and
something must forward it to a loopback listener. `host.yaml` can set
`allow-unauthenticated-behind-proxy: true` for a proxy that authenticates every
caller. A child reports its auth mode as `authMode` on its `--json` listening
line. A refused child is stopped as a requested stop, never restarted, and
answers 503 with state `refused` until the host restarts or its folder is
removed and added again. The root workspace is no exception, and its refusal
names its `.swamp/serve.yaml` to set an auth mode in, or says to set `root:`.

A host with no `root:` on loopback runs its root workspace `host-root` with
serve's default auth, which is `none` today. Until an auth mode is set in that
workspace's `serve.yaml`, anyone on the machine can create, resume and delete
workspaces through the root, and a workspace it creates copies that mode, so
anyone on the machine can run code as the host's user. Both of the host's
lines about the root workspace say so, as `swamp serve host --help` does. The
listed command keeps that default, as plain serve has it on loopback.

`--exit-on-stdin-close` is a new hidden flag: serve starts its drain when stdin
reaches end of file, as the dashboard child already does. The host keeps each
child's stdin open, so a child never outlives the host and the host needs no pid
files and no orphan clean-up. Stopping the host stops its children through
their drain paths first: SIGTERM, a kill after the grace, then their stdin
closes.

**The root workspace**, with no `root:` set, is an ordinary workspace named
`host-root`
(`src/serve/host/root_workspace.ts`). On its first start the host runs
`swamp workspace create host-root` as a child, with the same config and data
dirs it pins every child to, so the repo goes where that command puts one, in
`workspaces.dir` or `<data dir>/workspaces`, registered as created under the
create lock and with no `serve.yaml`. The host loads no repo code itself, and
it still never writes the registry. It keeps `root-workspace.yaml` in its state
folder, naming that folder and its repoId, and on later starts it finds the
root by that record and the registry entry, and never creates it again. It
does not start when the entry's folder is gone or holds another repo, when
`host-root` is registered with no record of its own, or when a folder is
already where a new one would go, as `swamp workspace remove` leaves one. Each
refusal names the folder and what to do: put it back, import it with
`--name host-root`, move it aside, or set `root:`. A record
whose entry was removed, with its folder gone or moved aside, gets a new root
workspace, and the host names any earlier folder it leaves on disk. Its auth is
plain serve's: the host writes none, and the root reads its own `serve.yaml`
only, since the host's serve settings never reach a child. Its folder is the root's, so like
any root it is never listed, has no address under `/w/`, and no workspace
request can suspend or delete it. Naming a `root:` later leaves it an ordinary
workspace the host never deletes, since it has no wanted file. The host logs
the root workspace's name and folder when it creates and when it starts it,
and `--json` adds a `root_workspace` event and a `rootWorkspace` field on
`listening`.

`host.yaml` also takes `root:`, naming a repo to be the root in place of
`host-root`, at `/` with its own dashboard. Such a host takes no attached repo:
`swamp serve --via-host` is refused with the `swamp workspace import` and resume
commands and the repo's address at `/w/<name>`
([Serve via a host](./serve-via-host.md#the-root)).

**The registry is the list.** A workspace of the host is an entry in the
workspace registry of the user the host runs as, `<config dir>/workspaces.json`
([workspace](./workspace.md)), and its serve runs in the entry's folder. The
registry does not store every folder by its real path, so the host resolves
each one before it compares one with another. Steps 19 to 21 of the
[execution plan](#execution-plan) build this, and are built: the host's
workspaces are every entry, each at the real path of its folder. One rule in
`hostedWorkspaceFolders` (`src/libswamp/workspace/hosted_roster.ts`) decides
this for the host and the workspace services alike.

- The host never writes the registry itself. `workspace.create` registers the
  workspace it makes, and a delete removes that entry; `swamp workspace import`
  and `swamp workspace remove` are the operator's.
- The host reads the registry with each rescan, every 5 seconds, which finds an
  entry another command wrote. Its read adopts nothing and takes no lock a
  workspace command would wait on.
- The supervisor keeps a serve's folder from its first start, so a serve
  already running keeps its folder when the entry's folder changes; the wanted
  file rule below stops it until its wanted file names the new folder.

The host watches its state folder without recursing, so a changed wanted file
is seen at once and the children's own writes never wake it.

**Listed is not started.** Every workspace of the host is listed and has a
status file, wherever its folder is. The host never starts a serve for a
workspace on its own. It starts one only when the workspace's wanted file says
`active`, which a resume writes. Reading a registry entry and creating a
workspace both leave the workspace listed and stopped, and its address answers
503 with its state. Registering a repo never starts one. The choice is kept in the wanted file, so a workspace someone
resumed comes back after a host restart. The root is the one exception: the
host always starts it. The host logs one line for
each workspace it lists and does not start, naming the wanted file to write.
Under `--json` that line is a log record in the output stream. The `listening`
and `workspaces` events carry a count and names, not each workspace's state;
its status file and the 503 its address answers say whether it runs. Status
files are written at most 32 at a time, and the host raises its open-file soft
limit at startup as plain serve does, warning when it cannot, so a registry of
thousands of entries does not exhaust its descriptors.

**Whose a workspace is** (step 21). Every workspace is one of two kinds, and
`workspace.list` and `workspace.get` say which, in the optional field `owner`:
`host` or `operator`. A name with a wanted file and no workspace has no
`owner`. An operator's own workspace with no wanted file is reported
`suspended`, as the host treats it.

- **The host's own** is a workspace a request created. Grants on
  `workspace:<pattern>` reach it, and `workspace.delete` removes its folder and
  its registry entry. A workspace is the host's own when
  its wanted file has a creator, names the entry's folder, compared by real
  path, and records the `repoId` of the repo create made, which only
  `workspace.create` writes; the folder must hold a `.swamp.yaml` with that
  `repoId`, or be absent, since create registers before it renames. So a repo
  made at the same folder after a `swamp workspace remove` while the host was
  stopped is the operator's own, and a copy of the repo create made, put back
  at its folder, is the host's own again. A wanted file without a `repoId`, as
  one written before it was recorded, is the operator's own. Removing the
  creator, the folder or the `repoId` by hand makes it the operator's own, the
  safe direction; writing them by hand makes a repo the host's own, which only
  someone who can already write the state folder can do. No request carries a
  creator to another folder: a suspend or resume of the operator's own writes
  its folder with no creator and no `repoId`, and the host removes a wanted
  file that has a creator once the registry names another folder for its name,
  as after a `swamp workspace remove` and an import elsewhere under the same
  name, or once its folder holds a `.swamp.yaml`, read whole, with another
  `repoId`, so the old workspace's wanted state never reaches the new repo. A
  `.swamp.yaml` that cannot be read makes the workspace the operator's own and
  keeps its wanted file. A name no entry holds
  is the host's own when its wanted file has a creator and a folder: a create
  stopped before it registered. The host settles one at its next rescan, once
  it holds the name's create lock and so knows no create is running: it removes
  the wanted file and the hidden set-up folder, so a repo made later at that
  folder is not the host's own. While the registry cannot be read, a workspace
  listed from its wanted file has an owner no one can confirm: only the root's
  admins may suspend or resume it, its creator is kept, and no delete runs.
- **The operator's own** is any other registered workspace: a repo the host's
  user registered, wherever it is. `workspace.delete` refuses it, for the
  root's admins too, and names `swamp workspace remove`, since no workspace
  command deletes a registered folder. Only the root's admins may suspend or
  resume it. A grant on `workspace:<pattern>` does not reach those, even when
  its name matches: the grant was given for workspaces its holders create, and
  a registered repo is the host user's own. `workspace.get` follows the `read`
  grant, as for any workspace. A root admin can start a serve for any repo the
  host's user registered.

The wanted file is trusted as the host user's own, like everything in the state
folder. Code in a workspace runs as that user and could edit a wanted file to
make a repo the host's own, but it could as well remove the folder itself;
[Limits](#limits) already rules out tenants that do not trust each other.
Removing the creator or the folder from a wanted file makes a workspace the
operator's own, which is the safe direction. A repo's `.swamp.yaml` is read
with the same trust, and capped in size, since the same code can write it.

Registering is an act of the host's user on the host's machine. No request
registers a repo, since that would let a remote caller name a folder for the
host to run code from. A request can create a workspace, never import a folder.
The registry's trust mark is about agents and does not gate serving.

A registered workspace is served where it is, at `/w/<name>` under its registry
name, once someone resumes it. The repo keeps the datastore, vaults and
`serve.yaml` it already has. Nothing copies the root's auth mode or admission
lists into it, and the host admits it by the same rule as any child, with the
same flags and environment. Clients, workers and checkouts that used another
address for the repo keep using it. Their owners point them at the new one.

**A wanted file belongs to one folder** (step 21). A wanted file is never
applied to a folder other than the one it was written for. Otherwise a wanted
file left by a removed workspace, or by a create that did not finish, would
start a serve in whatever repo is imported under that name later.

- A wanted file names its folder. One that names none starts nothing.
- The host starts a serve only when the wanted file's folder is the entry's
  folder, and the status file's reason says when it is not.
- A `deleted` the host cannot act on, because it was written for another
  folder, is never left waiting: freeing the name later, as the host advises, would carry it out. The
  host removes that wanted file, unless it was rewritten since, logs that it
  deleted nothing, and the workspace is stopped as one with no wanted file. To
  delete it, delete it again once the name is the host's own.
- `suspend` and `resume` write the entry's folder.
- An operator who resumes one of their own workspaces by hand names its folder
  in the wanted file. Editing the `wanted` line of an existing file works as
  before.
- A name whose registered folder changes is stopped, and is not started in the
  new folder until its wanted file names it.

The field is `folder`, an absolute path, and is optional, so every wanted file
written until now still parses. Suspend and resume write the real path of the
entry's folder, and the host compares both sides by real path, so another
spelling an operator writes still matches.

**Names and folders.**

- A registered folder that is the root's repo is passed over, so no repo has two
  serves from one host.
- Two entries for one folder are one workspace, under the first name, so no
  repo has two serves.
- A registry entry whose name is not a workspace name is passed over.
- A registered folder that is gone, or holds no `.swamp.yaml`, is listed and
  not started, and its status file's reason says so. The host looks again at
  every rescan.
- A workspace's wanted and status files are in the state folder under its
  registry name, wherever its folder is.

**Leaving the registry** (step 21). A workspace is stopped when it leaves the
registry, and its wanted and status files are removed. One
that is no longer listed but still registered, as when another entry names its
folder by a second spelling, is stopped and keeps its files. Its
folder is not touched. A later import under the same name starts nothing. A
wanted file written since it left, as by a resume after a new import, is kept.

**A registry that cannot be read** (steps 19 to 21), because it is corrupt or a
newer swamp wrote it. While the host runs, it logs that, changes nothing and
keeps the entries last read whole. At startup, with
nothing read yet, it serves what the wanted files name, each `active` one in the
folder that file names, so a bad registry does not stop a host at
its next restart. A folder a wanted file names is served only when it holds a
`.swamp.yaml`, is not the root's repo, and is not already another wanted
file's folder, so no repo gets two serves, and
the host logs each one it lists.
When the registry can be read again, a workspace listed only from its wanted
file that has no entry is stopped, and its wanted file is kept. The workspace
services answer the same way while the registry cannot be read. They then
see no clash, so `workspace.delete` refuses every workspace, the host's own
included, and a name they cannot place gets the operator's rules: only the
root's admins may suspend or resume it. Each refusal says the registry is
why. A name with no entry whose wanted file names a folder gets them too,
since only a change to a registered repo writes that. A registry file
that does not exist at startup is an empty one: a host with no registry file
lists nothing and creates no file. One that
disappears while the host runs is treated as one that cannot be read, since no
command removes it: the host keeps the entries it last read, stops nothing,
and logs it once, until the file is back.

**A hand-written `deleted` for a workspace of the operator's own** (step 21).
The delete
service refuses one, but an operator can still write the file. The host never
removes or renames a folder a request did not create, whatever the wanted file
says. It
stops the serve, the workspace stays listed, and the status file's reason says
why nothing was removed and names `swamp workspace remove`. Unlike `deleted`
for the host's own, it is not final: writing `active` again, or a root admin's
resume, resumes it, since nothing that cannot be undone has started.

**The refusals** these rules add use `operator_workspace`, which is in the
client's list of codes whose message the root wrote, as is
`workspace_name_clash`, which a root from before step 26 sends, so an older client
shows the root's own message. `workspace.delete` refuses an operator's own
workspace with it for everyone. `workspace.suspend` and `workspace.resume`
refuse it for a caller who is not one of the root's admins (admin on
`access:*`, as every caller is in auth mode `none`); the request handler
decides that and passes it in, and the service refuses under the workspace's
lock, so no other request changes the workspace between the check and the
write. Registry commands such as `swamp workspace import` take no such lock,
which is why the host checks a wanted file's folder again before it acts on
it. That refusal is audited as a denial of `admin` on `workspace:<name>`, like
any refused grant; the same request also has the allow of the grant check it
passed first. `workspace.create` refuses a name the registry holds with
`already_exists`.

**`host.yaml`** (`src/serve/host/host_config.ts`) refuses unknown keys and names
the field that is wrong:

| Key                                  | Default                       | Meaning                                                                                  |
| ------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------- |
| `version`                            | `1`                           | The format version; a later one is refused with a message to upgrade swamp. An older swamp refuses the key itself, so the file a first run creates leaves it out |
| `address`                            | required                      | The public address; may carry a path when a proxy serves the host under one             |
| `listen.host`                        | `127.0.0.1`                   | Off loopback needs TLS, as for serve                                                     |
| `listen.port`                        | `443` with TLS, `8080` without |                                                                                          |
| `listen.cert-file`, `listen.key-file` | none                          | Given together; relative to the config dir                                               |
| `root`                               | the root workspace `host-root` | The repo served at `/` in place of `host-root`; a host that sets it takes no attached repo ([serve via a host](./serve-via-host.md#the-root)); relative to the config dir, never inside the state folder nor containing it; a folder without `.swamp.yaml` is refused at startup. Unset, the host makes and uses its root workspace (see The root workspace), held to the same rules |
| `trust-proxy`                        | `false`                       | The host is behind a proxy, whose forwarding headers it passes on                        |
| `trusted-proxy-hops`                 | `1`                           | With `trust-proxy`, how many proxies in front append to `X-Forwarded-For`; refused above 1 without it |
| `allow-unauthenticated-behind-proxy` | `false`                       | Admits a child in auth mode `none` behind a proxy; only on a loopback listener with `trust-proxy` or a public `address` |
| `oauth-client.id`, `oauth-client.secret-file` | none                 | Given together; every child is started with them. The file is relative to the config dir, never inside the state folder nor the root, and a missing, unreadable or empty one is refused at startup; a workspace whose folder holds it is not started, and its status says why |

The `host.yaml` a first run creates sets `listen.host`, `listen.port` and
`address` to the loopback defaults above and lists every other key but
`version` as a comment.

A `HostConfig` can also be built from a value with the same keys
(`HostConfig.fromValue`), held to every rule above. Its relative paths are taken
from a base dir given with it, and are refused without one. Its errors name the
source given with it in place of `host.yaml`.

The host binds its listener before it starts any child, so a listener that
cannot bind starts nothing. SIGTERM and SIGINT stop the watcher, drain every
child, then close the listener. SIGHUP follows plain serve: where serve would
reload (stdin is not a terminal) the host sends SIGHUP to every ready child,
skipping any still starting, which may not handle it yet; at a terminal it is a
hangup and drains like SIGTERM.

#### Running it as a service

`swamp serve host daemon enable|disable|status` installs the host as
`swamp-serve-host` (systemd), `club.swamp.serve-host` (launchd) or the
per-user `swamp-serve-host-<SID>` task with its Run key entry (Windows, see
**Daemon units** in [serve](../primitives/serve.md)), beside any
`swamp-serve`. Both services share the schedulers in
`src/infrastructure/daemon/*_service_scheduler.ts`; each has its own unit and
rendering. Enable refuses what a start would, through the checks a start runs
(`checkHostConfig`, `planRootWorkspace`, `requireRootPlacement`), before it
touches an installed service, and creates a missing `host.yaml` as a first run
does. It never creates the root workspace. It refuses a root in auth mode
`none` that the host would refuse, and warns about one it would serve. After it
stops its own service it tries the host state lock, so a host run by hand is
reported rather than leaving a service that exits on every start. A folder that
cannot be locked at all is refused before the service is touched, and a failure
after that says the earlier service is gone.

- **Stopping.** Under systemd the unit has `KillMode=mixed` and a 180 s stop
  timeout: the children's 120 s grace and 60 s for the host. launchd grants at
  most 60 s whatever `ExitTimeOut` says (macOS 26), so there the plist says 60,
  enable says a longer drain is cut short, and a child the host left draining
  ends by its closed stdin. Enable waits for a draining job to go as serve's does
  (`stopLoadedJob`). The host's disable waits too, and stops a job whose plist is
  gone; serve's disable does neither.
- **Environment.** The service gets `SWAMP_HOME` and `SWAMP_CONFIG_DIR`, as
  serve's does, and `SWAMP_API_KEY_FILE` from `--club-api-key-file`, since the
  host takes no flags and its children inherit its environment. A `--user`
  service also gets the enabling shell's `PATH`, absolute entries only. A
  system-wide one runs as root and keeps the manager's default `PATH`: its
  children find tools elsewhere only through a systemd drop-in, and launchd has
  no equivalent.
- **Whose workspaces.** The registry, config dir and data dir are per user. A
  system-wide host serves root's and says so. It would run as root whatever
  another user can change, so enable refuses it unless root alone can change the
  swamp binary, data dir, config dir, state dir, root repo and every registered
  workspace: each file in them, each folder above them, and each link's target
  (`RootOnlyPaths`). `workspaces.dir` and the folders above it are checked too.
  A link to a standard device (`/dev/null`) is accepted; one into the rest of
  `/dev`, or `/proc` or `/sys`, is refused, as Deno lets no binary without
  `--allow-all` look there. Not checked: ACLs, what is inside the target of a
  link out of the folder, folders a repo's config names (`modelsDir` and the
  like, `.swamp-sources.yaml`), and the key, secret and TLS files. The check is
  enable's: a workspace root imports later is listed and can be resumed without
  it.
- **Reporting.** Disable and enable fail when systemd cannot be reached (no user
  bus, as under cron or `sudo -u`); status does too for an installed unit, and
  says not configured for one that is not. Disable and enable also fail when
  systemd refuses to stop or disable the unit, or when the unit or plist cannot
  be removed; the definition stays until the service has stopped. A launchd job
  with no pid is loaded, not running. A
  service still held after its definition is gone has `leftover: true` in
  status. Plain serve's daemon shares all of this.

With `--json`, stdout is one JSON object per line: `listening`, `workspaces`
and `stopped` by `status`, and every log record, the children's records
and stderr included, as `status: "log"` with its level, category and message
(`isJsonLogLineCommand` in `src/cli/stdout_contract.ts`). Other commands, plain
serve among them, drop records below fatal in JSON mode. A 503 names only the state, since it goes to
anyone who can reach the address; the reason, such as an admission refusal or
a child's exit, is in that log.

## Compatibility

Serve workspaces are a preview feature and may change in any release.

The command was hidden when the host folder layout was removed (step 26), which
kept no compatibility for it: a host folder is no longer read. The command's
addresses and its clients stayed compatible:

- The same addresses, and the same `host.yaml` keys.
- The registry file gains no field and no schema version, so an older swamp
  reads and rewrites it without loss.
- A wanted file with no `folder`, as an older host wrote, still parses; it
  starts nothing.
- An older `swamp serve workspace` client works against a newer root, and a
  newer client against an older root. A field added to a reply is optional, and
  a new refusal reaches an older client with the root's own message.

Restart the host after an update. A host from before `--root-listener` starts
its workspaces without it, so one that it restarts from the newer swamp offers
no sign-in exchange when the host's address is `http`.

Every repo the host's user has registered is listed on the host, stopped. None
starts until a root admin resumes it. Its workspaces also appear in
`swamp workspace list` and on the `swamp start` page.

## A hosted workspace

A hosted workspace is a repo folder, the one its registry entry names. One a
request creates is `<location>/<name>` in the workspace location. It has:

- **Its own datastore**, the one a new repo gets, inside its folder. Pointing
  it at a bucket is ordinary datastore setup, run in the folder while the
  workspace is suspended.
- **Its own vaults**, configured in the workspace like any repo's.
- **Its own access records.** Its `serve.yaml` is written at creation: the
  root's auth mode, OAuth provider and admission lists, and the workspace's own
  `admins`.
- **Its own schedules, webhooks and workers**, at its own address. A webhook URL
  is `<host address>/w/<name>/<route>`. A worker that connects to the
  workspace's address works for that workspace.

In `oauth` mode a serve without a client registers one on first start, which
needs a collective key or a person. `host.yaml` can name one OAuth client and
its secret file. The host passes it to each child, root included, with the
existing `--oauth-client-id` and `--oauth-client-secret-file` flags
(`src/serve/host/serve_process.ts`). The path reaches a child, never the
secret. A flag outranks `serve.yaml`, so the host's client replaces a root's
own, and delegation links the root made under its old client are no longer
found: people sync holds each as `club_unknown`.

A supplied client skips registration, but serve still looks up each entry in
`admins` or `allowed-users` its cache lacks, and without a collective key that
lookup is a device grant. A `user:` prefix is no way around it: in `oauth` mode
serve strips it and looks the rest up as a username (`usernameOf`), so a
subject is not found and, with a collective key, startup refuses because no
configured admin exists. `oauth` mode needs at least one admin, so a new
workspace's first start always looks names up. It does so unattended only with
a collective key in the host's environment (`SWAMP_API_KEY` or
`SWAMP_API_KEY_FILE`, which reach every child); otherwise a person completes one
device grant. [One approval for OAuth](#one-approval-for-oauth) plans the
operator's login in place of both grants. The names it resolves are kept in
the workspace's vault (`oauth-resolved-admins`), so later starts look up only
names added since.

`create` spares the creator that grant: it seeds the new workspace's
`oauth-resolved-admins` from names the root already holds. The creator's
username is the workspace's one admin and maps to the subject the root
authenticated; each copied allowed-user takes the root's record, resolved or
skipped, so a name skipped on the root stays skipped. With the host's OAuth
client, a first start then makes no lookup. An allowed-user the root never
resolved is still looked up. Seeding was chosen over an entry form that is
already resolved: that form would change the access-list grammar serve,
`check-config` and reload all parse, give an operator a hand-written way past
the pinned lookup, and still leave the root's allowed-users to look up. A
caller the root knows only by subject cannot create an `oauth` workspace,
since serve skips an admin that is not a plain username.

Names follow `parseWorkspaceName`. A name is the workspace's address, and its
tokens, owner claim and checkouts' copies are keyed by that address, so a
workspace is never renamed.

### One approval for OAuth

**Status:** Needs approval, below, is built: a host in `oauth` mode takes one
device grant per workspace without a collective key, and an admin approves it in
the host console. The rest is not. Looking names up with the operator's login
and the host's own check (items 28 and 30 of the
[execution plan](#execution-plan)) were cancelled, and registering the client
with that login (item 29) is planned. The text on them below says what they
would have done.

**The credential.** Serve, and so `host-root` and every workspace, picks one
credential for two jobs, registering its OAuth client and looking up names:

1. A collective API key, when one reaches the process: `SWAMP_API_KEY`,
   `SWAMP_API_KEY_FILE`, `--club-api-key-file`, or a workspace's own
   `.swamp/serve.env`. `host-root` ignores a `.swamp/serve.env` and runs with
   the host's environment, so its key comes only from there. A workspace's
   file that sets either variable replaces both inherited ones, so a team's
   key overrides the host's instead of meeting it as two key sources, which
   serve refuses as mutually exclusive. A file that sets `SWAMP_CLUB_URL` and
   no key drops both inherited ones too, so an inherited key always runs
   beside the host's `SWAMP_CLUB_URL`, where it was verified.
2. Otherwise the swamp-club login stored in the config dir serve runs with
   (`auth.json` under `SWAMP_CONFIG_DIR`, which the host pins for every child).
3. Otherwise none. At startup that is a device grant, as today. While serve
   runs nothing can complete a grant, so a reload or a grant file that names a
   new username holds it back until a restart, as it does today without a key.

Each credential goes only to the server it belongs to, and serve skips one
that belongs elsewhere. A login belongs to the server `auth.json` records. A
key belongs to `SWAMP_CLUB_URL`, else the default server: that is where the
account gate verified it (`src/cli/auth_gate.ts`), and serve does not start
with a key that server refused, so another provider could only ever have
refused it, and skipping it there breaks nothing that works today. A
workspace cannot move the host's key to its own provider by naming that
provider in its `SWAMP_CLUB_URL`, since doing so drops the key (item 1).
Servers compare as `canonicalServerUrl` spells them
(`src/libswamp/auth/oauth_client_register.ts`), so an `oauth-provider` still
naming the old `https://swamp.club` matches a login or key for the current
default. This is what lets one workspace name another `oauth-provider`: the
host's key and the operator's login never reach that provider, and the
workspace's own key or a device grant does the job there.

The rule covers every lookup: `admins` and `allowed-users` at startup,
`allowed-users` on reload, and grant-file usernames after startup, which today
resolve only with a collective key once serve is running
([access control](../enablers/access-control.md)). It covers nothing else; the
club check-in (`src/serve/club_heartbeat_service.ts`) keeps its own access
token.

Using the operator's login is a decision, not a consequence of serve already
requiring it to start. swamp-club accepts a login key at
`/api/auth/oauth2/register`, where it makes a client owned by that person, as
today's device grant does, and at `/api/auth/resolve-user`, so swamp-club
needs no change. `swamp auth oauth-client register` refuses a login on purpose:
it exists to put a client in a collective. Serve has always made personal
clients, so registering with a login makes the same client without the grant.

**A client per workspace.** The host registers no OAuth client of its own and
keeps no client secret beyond a `host.yaml` `oauth-client`. Each workspace
registers its own once, with the credential above, into its own
`_token-secrets` vault, as plain serve does, and finds it there on later
starts. A shared client would save no approval once none is needed, and would
cost three things: a secret the host holds and passes to every child, every
workspace losing its links at once when that secret is rotated or the client
disabled, and a client to adopt from the root, which is now `host-root`, never
a user repo. `host.yaml` `oauth-client` stays as the way to give every
workspace one client, with the limits below. An attached repo keeps the client
its vault already holds
([serve via a host](./serve-via-host.md#first-time-oauth-approval)).

A client exists only at the provider that registered it, and the host passes
its client as flags, which outrank a workspace's `serve.yaml`. So
`oauth-client` gains an optional `provider`. When it is set, the host reads
each workspace's `auth.oauth-provider` at each start and passes the client
only to a workspace on that server, compared as above; a workspace on another
provider registers its own there. Unset, every child gets the client as today,
since the host cannot tell where an existing client was registered.

**When the login lapses.** Serve reads the login when it makes a call, not once
at startup, so a `swamp auth login` while the host runs reaches every
workspace's next call. A login key lapses after 90 days without use, and each
call extends it. With the login missing, expired or refused, a stored client and
the cached names keep working. A new client, or a new name at startup, falls to
a grant, and a new name on reload or in a grant file is held back until a
restart; each says so, naming `swamp auth login` and a collective key. Every
workspace now calls swamp-club as one person, so a rate-limited registration or
lookup is retried with backoff and the workspace shows as waiting, never as a
crash. Serve logs which credential it used: the key's source, or the login and
its username. A serve that asked for a grant before and now registers without
one says so.

**Before the host starts.** `swamp serve host` in a terminal checks that it has
a collective key or a stored login belonging to the root's provider, and with
neither says so and names `swamp auth login`. It runs no grant itself: each
workspace can name its own provider, and a grant run for one would serve none of the
others. `swamp serve host daemon enable` warns with neither, beside its
auth-mode `none` check, since a service cannot complete a grant, and installs.
It does not refuse: a host whose workspaces already hold their clients and
resolved names, from grants approved before, runs with no credential, and
telling which workspace would need one means reading every workspace's vault,
as root for a system-wide service, for an answer the next create or new name
changes. A workspace that does end up needing a grant shows that it needs
approval (below). The service
gets the enabling user's `SWAMP_CONFIG_DIR` and `SWAMP_API_KEY_FILE` from
`--club-api-key-file` ([Running it as a service](#running-it-as-a-service)), so
its credential is that key or the login in that config dir. A system-wide
service requires that dir to be administrators' alone, so the login it reads is
root's on Unix, enabled with `sudo`, and the enabling administrator's on
Windows, run as LocalSystem. Its warning names `--club-api-key-file` and a
`swamp auth login` run as that account. A key in one workspace's
`.swamp/serve.env` serves that workspace only, and never `host-root`, whose
key is `--club-api-key-file`'s. `swamp serve --via-host` runs its
own check before it attaches
([First-time OAuth approval](./serve-via-host.md#first-time-oauth-approval)),
and with a stored login reaches its foreground grant only on the fallback.

**Needs approval** (built). A workspace that still needs a grant is waiting on a
person, not crashed. Its serve waits for as long as the provider says the code
lives, at most an hour (`runDeviceGrant` in `src/serve/device_grant.ts`), and
reports the grant to the host as a line on its stdout, in place of a log record
(`src/serve/grant_line.ts`), then another when the wait ends. A code no one
approved exits 75, so the host backs off and starts the serve again, which asks
for a new code. That is never counted as a crash, and it goes on for as long as
the workspace is wanted active.

A grant waits for longer than the supervisor's ready deadline
(`DEFAULT_READY_TIMEOUT_MS`, 120 s, in `src/serve/host/supervisor.ts`). So while
one is pending the deadline is the code's expiry and a short grace, which lets
the serve say itself that the code ran out, and a new ready deadline starts once
the grant ends. The supervisor cuts a child's expiry to the same hour, ignores a
grant from a child that is not starting or is being stopped, and never lets one
put off a kill. The serve stays `starting` throughout: the grant is a field
beside the state, not a state of its own.

Whoever approves the code owns what it makes: the client is registered on their
account and names are looked up with their token. So the URL and code go only
where the operator or an admin reads them:

- a user-only `<name>.approval.yaml` beside the status file, written before the
  status with the same `updatedAt` and removed when the grant ends;
- the host's own log, and an attached owner's terminal, which follows the
  status file and reads the approval file beside it;
- `workspace.get` from a console root, for a caller with both `admin` and `read`
  on `workspace:<name>` ([host console](./host-console.md#needs-approval)).

The workspace's own log says only that it waits, since `read` on
`workspace-log:<name>` is a wider permission. No audit event or error has the
code. A reader takes the approval file only for a status of `starting` with the
same `updatedAt`, and never after the code expires, so one left by a host that
died shows nothing.

The status file is not changed. Its schema is strict
(`src/infrastructure/persistence/hosted_workspace_status_file.ts`), so a new
state or field would make every older swamp reading a newer host's file call
it unreadable. While a grant waits, the status file says `starting`, which is
true, and an older reader shows a workspace still starting.

Anyone else sees that the workspace needs approval, with no code. A root in auth
mode `none` treats every caller as an admin, so there anyone who reaches it sees
the code, as they reach everything else on that host.

An app or a delegation is never given the code, whatever its ceiling allows.
A page is offered as a link only on the root's own provider. That proves the
site and not who asked: workspace code can print a line of its own with a code
of its own, and comparing the two codes does not show it. It gains little, since
that code already gets the approver's token once a real approval is given.

**Trust.** A workspace a team member created registers its client on the
operator's account and looks names up as the operator, and its admins can add
names and reload. Code in any workspace can read the login already, through the
pinned config dir. Both follow from the host being one trust domain, and
[Limits](#limits) says so.

**Seeding stays as it is.** With the login, a registered or resumed workspace
looks its names up with no approval, so the host seeds no `oauth-resolved-admins`
beyond what `create` copies today.

## Lifecycle

The root workspace takes the lifecycle requests. Its grants decide who may make
them and its audit log records each one. The host gives the root the state
folder, and a serve without it refuses these requests. A workspace of the
operator's own is held to the rules in [Whose a workspace is](#the-host):
delete refuses it and only the root's admins may suspend or resume it.

| Request             | Does                                                                                           | Needs on the root                |
| ------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------- |
| `workspace.create`  | Makes the folder in the workspace location, sets up the repo, writes its `serve.yaml` with the caller as its first admin | `write` on `workspace:<name>`    |
| `workspace.list`    | Names, addresses and states. A console root also sends, on each, `allowed`: whether this caller may suspend, resume or delete it ([host console](./host-console.md#actions)), and its `authMode` ([host's facts](./host-console.md#the-hosts-facts)) | any authenticated principal      |
| `workspace.get`     | One workspace: state, restarts, and why it is not ready, described by state. A console root also sends `start`, `heldBy` and `changedAt` ([host console](./host-console.md#the-workspace-table)), and `creator` for one a request created, with `creatorName` beside it ([inspector](./host-console.md#the-inspector)), and what the host knows of the serve, with its folder for a root admin ([host's facts](./host-console.md#the-hosts-facts)) | `read` on `workspace:<name>`     |
| `workspace.suspend` | Stops its serve and keeps everything; `resume` starts it again                                 | `admin` on `workspace:<name>`    |
| `workspace.delete`  | Stops its serve and removes its folder and its registry entry; refuses the operator's own      | `admin` on `workspace:<name>`    |
| `workspace.sign-in` | A single-use code the named workspace redeems for a token of its own (see [Sign-in](#sign-in)) | any person signed in to the root |
| `workspace.log`     | The last lines of a workspace's log, with an optional follow. Only a console root answers ([host console](./host-console.md#reading-a-workspaces-log)) | `read` on `workspace-log:<name>` |
| `host.get`          | The host record: address, version, how it was started, state, whether it is live and its uptime. Only a console root answers ([host console](./host-console.md#server-side-additions)) | any authenticated principal      |

`workspace` is a resource kind in grants, with a pattern that is a workspace
name, a prefix of one ending in `*`, or `*`. With no grant naming it, only the
root's admins (`admin` on `access:*`) make these requests, since a request no
grant decides falls back to that check. A deny on `workspace:<pattern>` refuses,
the root's admins included, as a deny on any kind does. A grant naming
`workspace` on a serve that is not a host's root is accepted and never checked,
since that serve refuses every `workspace.*` request.

A caller acting through an integration or a delegation is held to its ceiling,
which can name a workspace for `read` only: it may get a workspace its ceiling
and grants reach, and its `list` names only those, but it never creates,
suspends, resumes or deletes one, as a ceiling never carries `write` or `admin`.
A consented ceiling can carry a workspace entry, which allows only `read`.
`swamp access can-i` answers for the kind as the requests do, except that it
lists grants and so shows nothing for a root admin's fallback. A token-mode
root creates as an `oauth` one does, and its creator reaches the new workspace
through the [sign-in exchange](#sign-in). Each request, allowed or refused, is in the
root's audit log with the caller and the workspace name
(`src/serve/handlers/workspace_handlers.ts`). A follower root answers them
itself, since only the node holding the folder can. A grant of `write` and `admin` on
`workspace:data-*` to a group lets that group create, start and remove its own.
With `write` alone it creates a workspace that an admin then starts. No grant
reaches the suspend or resume of a workspace of the operator's own, as
[The host](#the-host) describes.

The root and the supervisor never call each other. They share two small files
per workspace in the state folder, under its name:

- **Wanted**, `<name>.wanted.yaml`, written by the root: `wanted`
  (`active`, `suspended` or `deleted`), `creator`, `changedAt` and `folder`,
  and, for one a create wrote, the new repo's `repoId`. A workspace without
  one is listed and not started, and its status file says
  `wanted: suspended`. Only `wanted` is required, so an operator can suspend or
  resume a workspace by editing that one line while the host runs. An
  optional `start: attached`, written by `swamp serve --via-host`, makes the
  workspace run only while its owner lock is held
  ([serve via a host](./serve-via-host.md#which-workspaces-need-an-owner)).
- **Status**, `<name>.status.yaml`, written by the host: `state`
  (the observed state), `wanted`, `restarts` (spawns after an exit the host did
  not ask for, over the host's lifetime), `reason` and `updatedAt`. The reason
  is an unreadable wanted file, an admission refusal, or the last lines of the
  serve's stderr in `backoff` or `failed`; it is null otherwise. A host that
  shuts down writes `stopped`. A status write that fails is tried again every
  5 s, since a serve held in `failed` reports nothing more.

Both are written atomically through a hidden temporary file, so a reader never
sees half of one. `HostedWorkspace` (`src/domain/serve/hosted_workspace.ts`)
is the aggregate, and the only place the file word `active` meets the
supervisor's `running`; its file store is
`src/infrastructure/persistence/hosted_workspace_file_repository.ts`.

The host reads the wanted files with each rescan
(`src/serve/host/workspace_reconciler.ts`):

- `suspended` stops the serve and keeps everything. A workspace already
  suspended when the host starts is never started.
- `active` starts it again. A changed `active` record is also what takes a
  workspace out of `failed`; rereading the same record does nothing, so an
  operator resuming by hand changes the file, and the services always write a
  new `changedAt`.
- A wanted file that cannot be read (bad YAML, an unknown field, over 4 KiB,
  not a regular file) is reported in the host's log and in the status file,
  and changes nothing: the workspace keeps the last state read whole, and is
  not started when the host has read none. A wanted file that is absent while
  its workspace is listed follows the same rule, whether the scan listed it and
  it was gone by the read, as while an editor saves by removing and recreating
  it, or the scan saw none: a running workspace keeps running and a suspended
  one stays stopped until a wanted file says otherwise.
- A wanted file with no entry starts nothing. One a create left, with a creator
  and a folder, is settled as [Whose a workspace is](#the-host) describes.

`create` makes the repo at `<location>/<name>`, where `swamp workspace create`
would: the location set with `swamp config set workspaces.dir`, else
`<data dir>/workspaces`. It holds the host's per-name lock and then the
registry's create lock, the one `swamp workspace create` holds, for the whole set-up, so a
`swamp workspace create` of the same name meanwhile waits and may time out; the
per-name lock also serialises suspend, resume and delete. Under both it reads
the registry as every writer does, adopting the data dir's repos first, and
runs the registry's own checks (`newWorkspaceLocation`,
`checkNewWorkspaceFolder`), answering `already_exists` with no host path.
Then, in order:

| Step | What create does                                                   | Left if create stops here                     | How it ends                                                                                   |
| ---- | ------------------------------------------------------------------ | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 1    | sets the repo up in `<location>/.<name>.creating-<uuid>`           | the hidden folder                             | nothing names it, so `delete` answers `not_found`; the next create of the name removes it     |
| 2    | writes the wanted file, `suspended`, with its creator, folder and the set-up repo's `repoId` | the hidden folder and the wanted file         | the host's next rescan, holding the name's lock, removes both; a `delete` before then also does |
| 3    | registers the entry as created, strictly                           | and an entry naming a folder not there yet    | `delete`: no folder to rename; the host removes the hidden folder, the entry and both files   |
| 4    | renames the hidden folder into place                               | a whole workspace                             | `delete` as for any workspace of the host's own                                               |

The entry is written before the rename, not after: with the rename first, a
create stopped between the two would leave a whole repo no entry names, which
no delete may remove. For the length of the rename, `swamp workspace list`
shows the entry's folder as missing, and a host rescan then lists it as not a
swamp repo; it is suspended, so nothing starts. A failure undoes the steps in
reverse: it removes the entry only while it still names the folder, then the
wanted file, then the hidden folder. An import that takes the name before
step 3 makes the strict registration fail, and create answers `already_exists`
having removed only what it made; one after step 3 is refused, since the name
is taken. Create refuses to rename a hidden folder that some entry has taken,
and a target already there, so it never moves or replaces a folder it did not
make.

`delete` writes `deleted`. Once the host sees `deleted` it removes the
workspace, and a later edit of the file does not stop it: it stops the serve
and waits for it to exit, renames the folder to a hidden
`.<name>.deleting-<uuid>` beside it so no reader sees half a folder, removes
that, removes the registry entry, removes the status file, and removes the
wanted file last. A registry write that fails keeps the wanted file, so a later
rescan finishes the removal. Until the end the wanted file still says
`deleted`, so a host that stopped halfway finishes at its next start. A removal
touches only names that pass `parseWorkspaceName`, and a rename never follows a
link, so a workspace folder that is a link loses only the link. The host never
removes or renames a folder a request did not create.

Delete renames the folder the wanted file records, and only while
the registry, read afresh, still names that folder for the workspace; an entry
that now names another folder ends the removal, keeping the folder and the
entry. It removes the hidden `.<name>.creating-` and `.<name>.deleting-`
folders in that folder's parent, and, for a name no entry holds, only in the
current workspace location and `<data dir>/workspaces`, never a directory the
wanted file alone names; no live create owns one, since create refuses while
a wanted file exists. It removes the entry only while it names that folder.
The registry's first read passes over the hidden folders. When
`swamp workspace remove` takes the entry of a workspace the host created, the
host stops its serve, keeps its folder and removes its wanted file, so a later
repo at that path is not the host's own. With the host stopped that removal is
not seen, and a repo made at the same path under the same name afterwards
would read as the host's own; swamp-club#4967 records an identity of the repo
in the wanted file to close that.

Setting up a repo runs as a child process in its folder, the hidden
`swamp serve provision-workspace`, which reads its access settings as JSON on
stdin, initialises the repo, writes `serve.yaml` and seeds the name cache. The
root's process never loads another workspace's extensions, and never registers
another workspace's `_token-secrets` vault, which is process-wide.

What the services return reaches remote callers, so it names no host path, but
for the folder a console root's `get` sends the root's admins
([the host's facts](./host-console.md#the-hosts-facts)).
`get` and `list` describe the host's reason by state (backing off, failed, a
removal being retried, another problem) and never repeat it: it can hold host
paths and the serve's own stderr. The reason itself stays in the status file. A
file-system error the services did not expect returns `host_error` and goes to
the host's log.

The root's admins hold the lifecycle, not the contents. They are not principals
inside a workspace unless its own admins add them, except in `token` mode (see
[Sign-in](#sign-in)). When a workspace's admins
are gone, an operator on the host suspends it, edits the admins in its
`serve.yaml` and resumes it.

CLI: `swamp serve workspace create|list|get|suspend|resume|rm`, each with log
and json output, each a request to the root at the host's address
(`src/cli/serve_workspace_request.ts`). `create` makes a workspace without
starting it, and `resume` starts it. `rm` sends `workspace.delete` and asks first in log mode
unless given `--yes`. The client checks a name with `parseWorkspaceName` before
sending it, since serve refuses a malformed name as `invalid_request`, which the
client reads as a serve that predates workspace requests. The root's own
messages for `not_found`, `already_exists`, `busy` and the other service codes
reach the caller as written; `unauthorized`, `not_a_host_root` and
`invalid_request` are explained in terms of the address given.

## Sign-in

A person signs in once, to the root. Each workspace still mints and checks its
own tokens, so every access record stays in the workspace.

1. The client asks the root for a sign-in code for one workspace
   (`workspace.sign-in`). The root gives any person signed in to it a
   single-use code that names the workspace and expires within a minute.
2. The client gives the code to the workspace (`POST /auth/exchange`).
3. The workspace redeems the code at the root and sends its own name with it.
   The root refuses a code that names another workspace. Otherwise it answers
   once with who the code was issued to: the principal, the username, the
   collectives and the root token's expiry.
4. The workspace applies its own admission lists and mints its own server
   token for that principal.

The root token never reaches a workspace, where extension code could read it. A
code taken to any workspace but the one it names is refused there. That holds
for an honest workspace: the root does not authenticate the redeemer, so
hostile code in one workspace could redeem a code issued for another by
claiming its name. It would gain a token only inside its own workspace, and
[Limits](#limits) already rules out tenants that do not trust each other.

The CLI does this by itself. Given a server address `<address>/w/<name>` and no
token for it from any source, it exchanges when the workspace's `/auth/info`
offers the exchange and `servers.json` holds a token for `<address>`. The host's
address is the one the user gave with `/w/<name>` removed, never one a serve
answers. A serve that was given no root address, or has no route to it that it
can trust, offers no exchange.

**What the CLI signs in with, and keeps** (`src/cli/workspace_sign_in.ts`).

- Only a host token `swamp auth server-login` stored is exchanged. A host token
  from `SWAMP_SERVER_TOKEN` (bound to the host by `SWAMP_SERVER_URL`, or with
  that unset by `SWAMP_SERVE_URL`) or a token file is not: an exchange from it
  would either write a credential to a machine that chose to keep them out of
  files, or mint a workspace token on every command. A token file or
  `SWAMP_SERVER_TOKEN` bound by `--server` to a workspace's address is sent
  there as it is, whatever it holds, since the user named that address.
- The workspace token goes into `servers.json` under the workspace's address,
  with an `expiresAt` on the client's clock (the lifetime the workspace granted,
  measured by its `Date` header). Within a few minutes of that expiry the CLI
  exchanges again before it sends the token; if that fails, the still-valid
  token is used. An expired token that cannot be replaced is not sent. A token
  a workspace refuses before its expiry (deleted, or the workspace rebuilt)
  gets the usual refusal, not a retry: a 401, which for an exchanged token
  names signing in to the host again, which replaces the token. An older host's
  router turned that refusal into 502, so a 502 from a workspace the CLI sent an
  exchanged token to names the same sign-in.
- A token stored by `swamp auth server-login` to a workspace's address carries
  no `expiresAt` and is used as it is.
- An exchanged token records a SHA-256 digest of the host sign-in it came from
  (the host entry's `obtainedAt` and token), and stands only while the host's
  stored entry still matches it. Any `swamp auth server-login` to the host,
  device or `--token`, as someone else or with the same token, replaces the
  workspace token on the next command: the workspace runs as the new identity,
  and a token the workspace revoked has a way out in every mode. A host entry
  removed from `servers.json` stops the workspace token being sent. The CLI has
  no server sign-out.
- Two commands that both find no workspace token both exchange; the later write
  wins. Writes to `servers.json` hold an OS advisory lock on a sidecar file, so
  neither drops another server's entry. On a filesystem that cannot lock (some
  NFS and SMB mounts) the write goes ahead without it, as before the lock, so
  `swamp auth server-login` keeps working there.
- When the workspace offers the exchange and no host token is usable (none
  stored, or one from `SWAMP_SERVER_TOKEN`), a `--server` command stops before
  it sends anything, naming the sign-in that covers the host.
- A network failure or a busy root or workspace leaves the command to go on as
  it would have. Only a refusal stops it, and the message says which: the host
  refusing the stored sign-in, the root refusing the code, or the workspace's
  admission lists refusing the principal, which signing in to the host again
  does not cure. Before asking for a code over the WebSocket, whose refusal
  carries only a status, the CLI asks the root's HTTP route, which checks the
  token first and whose body carries serve's error code and wait. Serve's own
  401 there
  (its `unauthorized` code, not a proxy's bare 401) is a refused
  host token and costs the root's lockout (five failures a minute per token
  name) one failure per attempt; an accepted token clears the count. A 429
  there, the lockout or a rate limit, stops the command with the wait the root
  gave, since the code request could only be turned away too (a 429 without
  serve's `rate_limited` code goes on to the socket); the lockout
  covers every token of that name, so a valid new one waits as well.

A workspace token lives no longer than the root token it came from, and its
collectives are the ones the root knew at the exchange. The exchange is the
same in `token` mode, so the creator of a workspace reaches it with the token
they already hold.

**Who gets a code.** Only a person: a worker's root credential must not reach
into every workspace. A caller acting through an integration or a delegation is
refused one too, since the workspace token would not carry that caller's
ceiling. A root in `none` mode issues none; its workspaces need no sign-in. The
root does not look the name up, so the request tells no one which workspaces
exist; a code for a name with no workspace is never redeemed. Each request is
in the root's audit log with the caller and the workspace name, and the code is
in neither the audit log nor a log line.

**Where the root keeps codes.** In memory, in the root process the host
started, keyed by the code's hash. That process is the only node holding the
host's state folder, so it alone answers `workspace.sign-in`, and the root's
public address routes there through the host's router. Redeem
(`POST /auth/sign-in-code/redeem`) is answered on the node that received it,
never forwarded to a leader. A code is gone after its first redeem, refused or
not, or after a minute; a restart of the root drops the codes outstanding. Each
person holds at most 20 unused codes.

**How a workspace reaches the root.** The workspace mints a token for whichever
principal the reply names, so it redeems only over a route whose reply must be
the root's (`rootRoute`, `src/serve/host/root_route.ts`):

- A host whose listener is plain HTTP, which is always on loopback, gives its
  workspaces that listener as `--root-listener`. The request goes straight to it
  and ignores the proxy variables, whatever the root's address is: `http`, or
  `https` with TLS ended in front of the host. It names the address's host and
  leaves out the address's path, as whatever fronts the host would.
- Otherwise the request goes to the root's public address, the `--root-address`
  the host gave it, when that is `https`. The certificate vouches for the reply.
  It may pass through a proxy. A TLS listener cannot be reached the first way:
  its certificate names the public host.
- With neither (a TLS listener and an `http` address) there is no route. The
  workspace offers no exchange, and the host warns as it starts.

The route is chosen once (`src/serve/root_transport.ts`); a request that fails
is never tried over another. The workspace sends the code and its own name,
never a token. Its own name is what its `--address` adds to the root's
(`<root address>/w/<name>`).

**What redeem answers.** The principal, the username, the login email, the
collectives and groups, and the root token's expiry. Every refusal answers 404
with `sign_in_code_refused`; a workspace takes any other 404 for a root it
cannot reach, so a proxy's 404 never reads as a refused code. Redeem has no
rate limit: every workspace reaches it from the host's own address, and a
256-bit code cannot be guessed. The root audits a redeem and the refusal of a
code it issued, never a made-up code, so anonymous callers cannot fill its
audit log. A workspace in `oauth` mode refuses a principal with no login email,
applies its own admission lists, and records the login identity on the token it
mints, so its lists keep applying to that token. The exchange route is rate
limited per address as `/auth/device` is, and a refused code counts against
that address. A root token revoked in the minute between issue and redeem still
yields a workspace token, as any change on the root reaches a workspace only
when the workspace token expires.

**`token` mode trusts whoever mints root tokens.** A `token`-mode identity is a
name an operator chose, so a workspace cannot tell a person's own root token
from one minted for them. A root admin can mint a root token for any principal,
or reveal an existing one, and so can act as that principal at the root; through
the exchange the same holds in every `token`-mode workspace, its admins
included. This was accepted over tracking who minted or revealed each token,
which would still leave a root admin able to run steps on the host, where
[Limits](#limits) already put every workspace in reach. An `oauth` workspace is
not exposed: a token minted by hand carries no login email, and it refuses
such a grant.

## Dashboard

The root serves the dashboard bundle once, at `/dashboard/…`. The bundle
already knows a workspace segment: a workspace's pages are
`/dashboard/w/<name>/…` and their server calls go to `/w/<name>/…`
(`packages/dashboard/src/client/workspace_path.ts`). Three things stand between
that and a hosted workspace:

- A workspace segment does not by itself mean the local dashboard. The page
  reads `/w/<name>/auth/info` and follows the answer
  (`packages/dashboard/src/client/connection.ts`). The local dashboard
  answers `local: true` and its hub answers 401 to a page without the local
  token; a serve never sends `local`, and the page's token handling depends on
  that. The page sends any local token it holds on that first request, since
  the hub demands it there, so the router drops the `x-swamp-local-token`
  header from everything it forwards and a token left by an earlier hub on the
  same origin never reaches a serve. Under a host the page drops the token,
  shows the sign-in for the workspace's own auth mode, and sends it to
  `/w/<name>/auth/…`. A browser signed in to the root signs in to each
  workspace directly; using the [sign-in exchange](#sign-in) from the browser
  is not built. A 404 from anything (the host, the hub, a plain serve) and the
  host's JSON 503 take the place of the sign-in with a page saying the
  workspace does not exist or naming its state, and a 503 is retried until the
  workspace answers. The workspace switcher is described below.
- The root serves the pages: `/dashboard/w/<name>/…` reaches the root
  unchanged and the bundle's assets load from `/dashboard/`, so a hosted
  workspace's pages need the root's own `dashboard` setting on. The page's
  `/apps/w/<name>/…` area passes the same check. A hosted workspace's serve
  answers its own `/dashboard…` and `/apps…` with a 302 to the root's
  `/dashboard/w/<name>/…` and `/apps/w/<name>/…`, whatever its own `dashboard`
  setting: its bundle would load its assets from the root's `/dashboard/` and
  find no workspace segment. The Location is a path, the address's own path
  first, so the browser stays on the origin it used
  (`src/serve/hosted_dashboard_route.ts`). A path that already has the `/w/`
  segment reached the workspace's own port, not the router, so it is answered
  with a 404 naming the root's page instead of a redirect that would loop, and
  a hosted workspace with `dashboard` on logs that page's address, not its own
  port's. A root that hosts workspaces with
  its `dashboard` setting off answers those pages with a 404 naming the
  setting. It logs a warning naming its `serve.yaml` the first time it refuses
  one, and again after a reload changes the setting, never at startup: most
  roots are never browsed. Its app frames load
  `/w/<name>/app-files/…` from the workspace's own serve, which answers them
  without its own `dashboard` setting and names that prefixed path in the
  frame's policy from the router's `X-Forwarded-Prefix`. The frames'
  `/app-platform/` imports reach the root (see [Apps](apps.md#serving)).
- With one cookie name at `Path=/`, the root's and every workspace's sessions
  would overwrite each other. A workspace a host runs names its cookie for its
  address path and scopes it to that path
  (`src/serve/dashboard_session_cookie.ts`). The name is
  `swamp-dashboard-session` followed by the path with every byte other than a
  letter, digit or hyphen written as `_` and two hex digits, so `/w/data` is
  `swamp-dashboard-session_2Fw_2Fdata`: the same on every start, a legal
  cookie name, and different for every path. The path comes from the
  normalized `--address`, never a forwarding header. The host marks each
  workspace with the hidden `--hosted-workspace` flag; such a serve reads only
  its own cookie and ignores the plain one. Every other serve, the root and a
  lone serve with a path in its `--address` included, keeps the plain name and
  `Path=/`: the dashboard bundle calls origin-absolute paths, so a lone serve
  behind a path prefix is reached at the origin root and would never be sent a
  cookie scoped to its path. The router derives each workspace's name from the
  same address the workspace is given.
- Every workspace shares one browser origin. The pages are all swamp's own
  dashboard, so one workspace's page is not another tenant's code, but a
  script-injection bug in the dashboard would reach every workspace a browser
  is signed in to. The tabs' sign-in and sign-out notices go over a channel
  named for the page's workspace segment, so signing out of one workspace
  leaves the root's and the others' tabs signed in.

**The switcher.** On the local dashboard the switcher reads the hub's list at
`/api/local/workspaces`, unchanged. Under a host, on a workspace page or on a
root whose `/auth/info` says `hostRoot: true` (a serve that answers workspace
requests), it lists the root, which opens `/dashboard/`, and every workspace
`workspace.list` on the root returns, by name. A workspace that is not ready
is marked stopped, starting (backoff included), failed, or not running when
the host has written no state, and choosing it opens its page, which names the
same state. The page's own workspace is always listed, read
or not (`packages/dashboard/src/client/host_workspace_list.ts`,
`components/HostWorkspaceSwitcher.tsx`). A plain serve, not a
host's root or workspace, shows the switcher disabled with its one workspace,
named by its registered workspace name or else `default`, and a note to run
`swamp serve host` to serve several.
On a host with no `root:` in `host.yaml`, the root page is the host console
instead, and the switcher's root entry, named "All workspaces" once the root's
`/auth/info` says `console: true`, opens it ([Host console](./host-console.md)).
On the console the switcher shows the console's own list and reads none itself.

- **Reaching the root.** A workspace page's connection goes to the workspace,
  and `workspace.list` is a host folder request, never answered on the HTTP
  route that takes a cookie. So the page opens a second WebSocket to the root's
  own address, which carries the root's `Path=/` cookie and never the
  workspace's, and sends only `workspace.list` over it
  (`client/root_workspace_reader.ts`). The root page asks over its own
  connection.
- **Not signed in to the root.** Before opening that socket the page reads the
  root's `/auth/info` and, unless the root is in mode `none`, asks
  `GET /auth/dashboard/session` there once. On a 401 it lists the page's own
  workspace and the root with a link to sign in to the host, and opens no
  socket, so the root is sent nothing it would refuse. A refused upgrade hides
  its status from the page, so a socket that closes before opening asks the
  session once more instead of reopening.
- **How often.** The socket is held only while the tab is visible, and the
  list is read every 30 seconds, at once on coming back into view, and when a
  root tab broadcasts a sign-in on the root's channel. A sign-out broadcast
  there closes the socket.

## What a client sees

- **CLI.** `--server <host address>/w/edge-dns`, or that address in
  `serverAddress`. A sign-in to the host's address covers it, and
  `servers.json` keeps the workspace's token under the workspace's address.
- **Team mode.** A v3 checkout whose serve address is a workspace's address
  writes through that workspace's datastore API. `swamp datastore claim` names
  the workspace's address as the owner.
- **Workers.** `swamp worker connect <workspace address>`.
- **Integrations and webhooks.** Every `/api/v1/…` and webhook route, under the
  workspace's path.
- **Dashboard.** `<host address>/dashboard/w/edge-dns/`, with its own sign-in.

## Domain model

| Concept           | Building block      | Notes                                                                                           |
| ----------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| `HostedWorkspace` | Aggregate root      | Name, creator, wanted state; deleted is never left; the wanted file is its store                |
| `ManagedServe`    | Entity              | Wanted state, observed state, crash count, backoff; property-tested over random event sequences |
| Workspace router  | Host transport      | Prefix match, forward, 503 and 404; in `src/serve/host/`                                        |
| `WorkspaceRegistry` | Aggregate root (existing) | The host's list of workspaces; read with each rescan, written only through the workspace store |
| Reconciler        | Host service        | Joins the registry, the wanted files and the supervisor; runs removals                          |
| Status writer     | Host service        | Writes each workspace's status file, one write in flight; a projection, not a repository        |
| Provisioner       | Application service | Sets a repo up under a temporary name as a child process and renames it into place              |
| `workspace`       | Resource kind       | In `resource_selector.ts`; `read`, `write`, `admin`                                             |
| Sign-in code      | Value object        | Workspace name, principal, expiry; single use; kept by the root                                 |

The server address stays the string `normalizeServerUrl` returns. Tests follow
the ddd skill: property tests for `ManagedServe` and for `HostedWorkspace`
state changes, and an integration test with a host in-process, a fake process
port and port-0 serve stand-ins behind the router. That test covers a request
and reply, a streamed body each way, SSE, a WebSocket, a 503 for a stopped
workspace and a 404 for an unknown one. A fitness rule keeps `src/serve/host/`
from importing the model, vault and datastore registries.

## Execution plan

Each item is one lab issue and one PR. Each leaves `main` working and can ship
on its own. The first four groups are the phases, in order. Journeys that
spawn the binary belong in `swamp-uat` and are not listed.

### Addresses with a path

1. **The worker's data plane keeps the connect URL's path.** Serve passes a
   trusted proxy's `X-Forwarded-Prefix` to the worker in the enroll reply,
   `dataPlaneUrlFromConnectUrl` keeps it when it starts the connect path, and
   the client joins each route onto its base instead of resolving it as an
   absolute path. Done when a worker connected at `…/w/x` through a forwarder
   that strips `/w/x` and declares it sends its data-plane requests under
   `/w/x/`, and a worker with no declared prefix sends the requests it sends
   today (`src/worker/data_plane_client.ts`).
2. **Every client works behind a prefix.** An integration test puts a forwarder
   that strips a prefix in front of an in-process serve and runs each client
   through it: the CLI's WebSocket and `/api/v1/request` calls, server login,
   workflow cancel, the v3 datastore client, and a worker's control socket and
   data plane, with the forwarder declaring the prefix it removes so the
   worker's data plane follows it. A small fix for a client that fails goes in
   the same PR. A large one becomes its own issue. After 1.

After these two, an ordinary serve works under a path on a shared reverse
proxy, without its dashboard.

### The host

3. **`serve --exit-on-stdin-close`.** A hidden flag. End of file on stdin
   starts the same drain SIGTERM starts. Done when a serve whose stdin closes
   drains and exits 0, and a serve without the flag ignores its stdin
   (`src/cli/commands/serve.ts`).
4. **`ManagedServe`.** The entity and its pure `step`: the five states, the
   exit 75 rule, crash counting and backoff. No I/O. Its property test runs
   random event sequences and checks that the backoff never passes its cap,
   that exit 75 never raises the crash count or leads to `failed`, and that
   `failed` is left only by a resume (`src/domain/serve/`).
5. **The supervisor.** It drives one `ManagedServe` per child through a process
   port: spawn, read the port from the listening line, poll `/ready`, SIGTERM,
   hold stdin. Tests use a fake port. The `Deno.Command` adapter stays thin,
   since tests here do not spawn processes. After 3 and 4.
6. **The router.** Prefix match, streamed HTTP forward, WebSocket relay, the
   forwarding and prefix headers, 503 and 404. It takes a lookup from name to
   port and state, so it needs no supervisor. Done when the integration test in
   [Domain model](#domain-model) passes (`src/serve/host/`).
7. **`swamp serve host`.** It reads `host.yaml`, scans and watches
   `workspaces/`, starts the root and each workspace with the child flags, and
   listens with TLS. Log and json output. The fitness rule for
   `src/serve/host/` lands here. Done when a root and two workspaces made by
   hand answer at their own addresses. After 5 and 6.

After 7 an operator who sets each workspace up has a multi-workspace host.

### Lifecycle and sign-in

8. **Wanted and status files.** `HostedWorkspace` and its file store. The
   supervisor stops a suspended workspace, removes a deleted one and writes
   each status. Done when an operator can suspend and resume a workspace by
   editing its wanted file. After 7.
9. **The host passes an OAuth client to its children.** `host.yaml` names the
   client and its secret file. Done when a workspace in `oauth` mode starts
   with no stored client of its own and registers none. After 7.
10. **Workspace services.** The provisioner and the application services for
    create, list, get, suspend, resume and delete, working on the host folder.
    Create sets up under a temporary name and renames into place. Create writes
    the wanted file as `suspended` before the rename, so a new workspace has no
    serve until a resume. Without a
    collective key in the host's environment, a new workspace's first start
    needs a device grant for its names, so create seeds the workspace's
    `oauth-resolved-admins` from names the root already resolved (see A hosted
    workspace for why not an entry form that is already resolved). The services
    are exported from `mod.ts`, and an integration test runs them on a temp
    folder (`src/libswamp/hosted_workspace/`). After 8.
11. **Workspace requests on the root.** The host gives the root the
    `workspaces/` folder, and serve handles `workspace.*`: protocol types,
    request schemas, the follower lists, authorization for the root's admins
    and audit. A serve without the folder refuses them. After 10.
12. **`swamp serve workspace` commands.** `create`, `list`, `get`, `suspend`,
    `resume` and `rm`, each with log and json output. `create` says that the
    new workspace is stopped and names the command that starts it. After 11.
13. **A `workspace` kind in grants.** `workspace` joins the resource kinds and
    the lifecycle requests check it: `write` to create, `read` to get, `admin`
    to suspend, resume and delete. Root admins pass as before. A ceiling can
    name a workspace for `read`, and a ceilinged caller's `list` names only
    what it could get. Once item 21 is built, no grant reaches the suspend or
    resume of a workspace of the operator's own.
    The access suites cover the new kind
    (`src/domain/access/resource_selector.ts`). After 11.
14. **The sign-in exchange on serve.** The root issues and redeems sign-in
    codes. A workspace offers `/auth/exchange`, says so in `/auth/info` and
    mints a token from a redeemed code. The host passes each workspace the
    root's address. A token-mode root stops refusing `create`. Done when the
    holder of a root token gets a working workspace token, the root token is
    sent only to the root, and a code for one workspace is refused at another.
    After 11.
15. **The CLI signs in to a workspace through the root.** Credential lookup
    exchanges when it has no token for a workspace's address and holds one for
    the host's. Done when `--server <host address>/w/<name>` works after one
    `server-login` to the host. After 14.

### Dashboard

16. **A dashboard session cookie per path** (swamp-club#4912, built). A
    workspace a host runs names its cookie for its address path and scopes it
    to that path, and the router forwards to a workspace only its own cookie.
    Every other serve is unchanged (`src/serve/dashboard_session_cookie.ts`).
17. **Sign-in under a workspace segment** (swamp-club#4913, built). The page
    tells a host from the local dashboard by `/auth/info`, and under a host it
    signs in to the workspace's serve instead of asking for the local token.
    After 16.
18. **The switcher lists the host's workspaces** (swamp-club#4914, built).
    Under a host it reads `workspace.list` from the root over a second socket
    once the root's session check passes, every 30 seconds while the tab is
    visible. After 11 and 17.

### Default off and the registry

19. **A host registers the workspaces it runs** (swamp-club#4918). At startup
    and with each rescan the host registers every workspace folder in
    `workspaces/` the registry lacks, create registers the workspace it made,
    and delete removes the entry. The folder scan still decides what is
    served. A folder that cannot be registered is logged once and still served,
    and a registry that cannot be read is logged and left alone. Done when a
    host started on a host folder with two workspaces lists both in
    `swamp workspace list` at their own folders, both still answer at their
    addresses, and the JSON written has only the registry's keys. After 10.
20. **The host takes its workspaces from the registry** (swamp-club#4919). The
    host and the workspace services work from registry entries whose folder is
    inside `workspaces/`, plus folders that could not be registered, each with
    a folder of its own. Nothing an operator or a client sees changes. Done
    when the in-process host test passes unchanged apart from supplying a
    registry, one folder under two spellings is one workspace, a repo
    registered outside `workspaces/` is not listed, and a host started with a
    registry that cannot be read serves the folders in `workspaces/`. After 19.
21. **A workspace registered anywhere is listed and served in place**
    (swamp-club#4865, built). Every registry entry is a workspace of the host, listed
    and stopped until resumed, and served from its own folder. A wanted file
    names its folder, delete refuses the operator's own, and only the root's
    admins suspend or resume one. Done when a repo registered with
    `swamp workspace import` is listed as stopped within one rescan, a resume
    serves it at `/w/<name>`, `swamp workspace remove` stops it and leaves its
    folder, a left-behind `active` wanted file starts nothing for a later
    import, a hand-written `deleted` leaves its folder untouched, and the
    access suites cover the refusals. After 20.
22. **A host with no host folder** (swamp-club#4920, built). With no `--host-dir` and
    no `host.yaml` in the current folder, the host reads
    `<config dir>/host.yaml` and keeps its state folder at `<data dir>/host/`.
    One host runs per state folder, in both layouts. Done when such a host serves its root and each
    resumed registered workspace, a host folder runs unchanged with no file
    moved, a second host on one state folder refuses to start, and
    `swamp serve host --help` describes both layouts. After 21.
23. **A host with no host folder creates workspaces** (swamp-club#4921, built).
    Create makes the repo in the workspace location under the registry's
    create lock, registers it as created, and writes a wanted file that names
    the folder, which makes it the host's own. Done when create makes a folder
    and an entry there, `swamp serve workspace rm` removes both, a workspace
    the user made with `swamp workspace create` is refused by delete, and a
    test that stops create at each step, or imports the same name at each
    step, never sees a folder a request did not create removed. After 22.
24. **Default off.** The host starts a serve only for a workspace whose wanted
    file says `active`. A folder in `workspaces/` with no wanted file is listed
    and not started, and a wanted file that cannot be read starts nothing. A
    running workspace is stopped by `suspended` or `deleted`, never by a wanted
    file that cannot be read, or that is absent for one scan, as while an
    editor saves it. The root still starts with the host. Done when a folder
    added by hand has no serve until its wanted file says `active`, a resumed
    workspace comes back after a host restart, and replacing a running
    workspace's wanted file does not stop it. After 8.
25. **A first host run creates `host.yaml`** (swamp-club#4971). With no
    `--host-dir` and no `host.yaml` found, the host writes
    `<config dir>/host.yaml` with the loopback defaults and the other keys as
    comments, and starts from it. Done when such a host serves from the file it
    wrote, an existing or invalid `host.yaml` is never replaced, two hosts
    started at once write it once, `--host-dir` naming a folder with no
    `host.yaml` is still refused, and `swamp serve host --help` says the first
    run creates it. After 22.
26. **Remove the host folder layout** (swamp-club#4970, built). The host always
    reads `<config dir>/host.yaml` and keeps its state in `<data dir>/host/`;
    `--host-dir`, the current-folder lookup, the hidden `--host-no-folder` and
    the `workspaces/` scan are gone, and the host writes no registry entry. A
    workspace is the host's own only when its wanted file has a creator and
    names the entry's folder and records the repo in it. Done when the host
    reads or creates only the config dir's `host.yaml` and the in-process host
    tests run against a config dir and data dir. Closes swamp-club#4951.
    After 25.
27. **A host with no root uses a root workspace** (swamp-club#4975, built).
    With no `root:`, the host's root is the workspace `host-root`, which
    `swamp workspace create` makes on the first start and the host finds again
    by its record and registry entry. It runs with serve's default auth, and
    the host's no-auth refusal names its `serve.yaml`. Done when a fresh host
    serves its root workspace at the address and never lists it, a restart
    creates nothing, each folder left by a remove or gone from its entry is
    refused with what to do, and an explicit `root:` never creates one.
    After 26 and 25.

### OAuth without approvals

Designed in [One approval for OAuth](#one-approval-for-oauth) (swamp-club#5618).

28. **Names are looked up with the operator's login** (swamp-club#5903,
    cancelled). One
    selection for swamp-club calls, a collective key, else the stored login,
    else none, each only for the server it belongs to, moves out of
    `src/cli/serve_check_config_token.ts` into `src/domain/auth/`, beside
    `auth_credentials.ts`, as a pure rule with no I/O, so serve and
    `check-config` share it without `src/serve/` importing from `src/cli/`.
    Servers compare through `canonicalServerUrl`, which moves there too.
    `check-config` keeps refusing where serve skips. A workspace's
    `.swamp/serve.env` that sets `SWAMP_API_KEY` or `SWAMP_API_KEY_FILE`
    replaces both inherited names, and one that sets `SWAMP_CLUB_URL` and no
    key drops both. Startup, the
    `allowed-users` reload and the grant-file resolver take it, reading the
    login at each call, and serve logs which credential it used. Done when a
    serve with a stored login and no key resolves new names at startup, on
    reload and in grant files with no device grant; neither the host's key nor
    the login is sent to a workspace whose `oauth-provider` is another server;
    an `oauth-provider` of `https://swamp.club` matches a login for the
    default server; a workspace key in either variable overrides a host
    key in the other; and a workspace setting only `SWAMP_CLUB_URL` to its own
    provider gets no host key.
29. **The client is registered with the operator's login** (swamp-club#5904).
    Registration takes the same credential, falls to a device grant only when
    there is none, and retries a rate limit with backoff. A login is not held
    to `registerClientWithApiKey`'s `oauth:manage` check: swamp-club's whoami
    lists scopes only for a collective token, so a person's key would always
    fail it. `host.yaml` `oauth-client` gains an optional `provider`, and the
    host passes the client only to workspaces on that server. Done when a serve
    and a host's workspace with a stored login, no key and no stored client
    register with no grant and reuse that client on the next start, and, with
    `provider` set, a workspace on another provider registers its own there
    while one with `provider` unset still gets the host's client. After 28.
30. **The host checks its credential before starting** (swamp-club#5905,
    cancelled).
    `swamp serve host` and `swamp serve host daemon enable` warn about an
    `oauth` host with neither a key nor a login for the root's provider,
    per-user and system-wide, and start or install it anyway, as
    [One approval for OAuth](#one-approval-for-oauth) says under Before the
    host starts. Done when both warn with neither and stay quiet with either,
    and enable never refuses for this. After 28 and 29.
31. **A workspace waiting on a grant needs approval** (swamp-club#6353, in place
    of #5906). Built as Needs approval in
    [One approval for OAuth](#one-approval-for-oauth) says. The observed state
    stays `starting`, with the grant beside it, so nothing that reads a state
    changed. `swamp serve host status` and the switcher do not show the code.
32. **The manual** (swamp-club#5907). The serve OAuth and host pages describe
    a first-time approval in the console. After 29 and 31.

Issues 16 and 17 need only the first two groups, so the dashboard can proceed
beside the lifecycle. Issues 19 to 23, 26 and 27 run in order, after issue 10,
issue 24 needs only issue 8, and issue 25 needs issue 22.
Issue 29 needs nothing beyond what is built, and issue 32 follows it.
Promoting a local workspace builds on issues 13 and 15. See
[workspace promotion](./workspace-promotion.md).

## Limits

- **Tenants that do not trust each other.** Workspace processes run as one OS
  user, and extension code runs inside them. Code in one workspace can read and
  write another's folder, vault key, datastore files and wanted file, and read
  everything in the host's environment, cloud credentials included. This
  design separates failures, not hostile code. A child trusts the forwarding headers of anything that reaches
  its loopback port, not only the router.
- **One environment.** Workspaces on a host cannot have environment variables of
  their own (swamp-club#4843).
- **One host.** A workspace's folder is on one machine, and its serve listens
  on that machine's loopback.
- **One worker pool per workspace.** A workspace's workers connect to its
  `<host>/w/<name>` address with a token it minted, and its fan-out jobs reach
  only them; workspaces share no pool. See "Fan-out and serve workspaces" in
  `design/primitives/workflows.md`.
- **Lifecycle and sign-in need the root.** While the root is down no workspace
  can be created, suspended or deleted through the API, and no sign-in code is
  issued. Running workspaces and tokens already minted are not affected.
- **One OAuth client for every workspace, when `host.yaml` names one.**
  Disabling that client, or replacing its secret, which ends every link held
  under it, reaches every workspace at once. A workspace that registers its own
  ([One approval for OAuth](#one-approval-for-oauth)) is not affected. Planned:
  with `oauth-client.provider` set, a workspace on another provider registers
  its own and is not affected either.
- **A workspace on another provider approves its own grants.** Planned: a key
  in its `.swamp/serve.env` must still pass the account gate at
  `SWAMP_CLUB_URL`, so only a provider that is that server can take one. A
  workspace whose `oauth-provider` is outside swamp-club gets no host key and
  no operator login, and needs a device grant for its client and for new names
  at startup, while a reload holds new names back until a restart.
- **Clients and lookups belong to the operator's account.** Planned: without a
  collective key, every workspace registers its OAuth client and looks names
  up with the operator's swamp-club login, whoever created the workspace.
  Those clients are the operator's, listed under no collective; removing the
  operator's account or login stops new registrations and lookups on every
  workspace. A collective key, on the host or in one workspace's
  `.swamp/serve.env` (never `host-root`'s), registers under the collective and
  looks names up as it instead.
- **Two hosts run by one user share one registry.** Each lists every entry,
  the other host's workspaces included, and a name is unique across both, since
  the registry keeps names unique. Run a second host under its own `SWAMP_HOME`.
- **`access can-i` does not know whose a workspace is.** It answers a grant
  holder's suspend or resume of an operator's own workspace as the grant
  decides, and the request is then refused with `operator_workspace`.
- **A host depends on a registry it can read.** A registry file removed while
  the host is stopped is an empty registry at its next start, so no registered
  repo is listed. Their wanted files stay, so restoring the file brings each
  back as it was. While the registry cannot be
  read, a running host keeps the entries it last read and registers nothing,
  and a host started then serves only what the wanted files name (see
  [The host](#the-host)). A new or removed workspace is not seen until the
  registry can be read again.
- **A registered repo that another serve already runs.** While a `swamp serve`
  started outside the host holds the repo's datastore writer and publishes no
  address, the host's serve for it exits 75 at startup
  (`unreachableServeLeader` in `src/domain/datastore_v3/serve_leader.ts`). The host
  retries without end, since that exit never leads to `failed`, and the status
  file shows `backoff` with the reason. Stop the other serve, or suspend the
  workspace. A serve that advertises an address is followed as the leader of a
  team instead, and the host's serve exits 75 with the cause when it has no
  connection to that address after 30 s (`hostedFollowerGivesUp` in
  `src/serve/follower_ready.ts`).
- **Behind a TLS listener, a workspace reaches the root at its public
  address.** Redeeming a sign-in code then needs the host to reach its own
  public name. Split DNS, hairpin NAT or a proxy that cannot reach that name
  breaks the exchange, and the workspace answers 502; a proxy may need
  `NO_PROXY` to name the host. A proxy that inspects TLS with a CA the system
  trusts could forge the reply, and so a sign-in.
- **In `token` mode a root admin reaches every workspace.** Anyone who can
  mint or reveal a root token can sign in to a `token`-mode workspace as any
  principal (see [Sign-in](#sign-in)). Use `oauth` mode for a host whose root
  admins should not be principals inside its workspaces.
- **A workspace token outlives changes on the root.** Revoking a root token, or
  a change to the person's collectives, reaches a workspace only when its
  token expires. A workspace's admins can revoke the token there.

## Later

- **Several hosts.** Serve nodes of one workspace on different hosts must reach
  each other, and a node's advertised address has no path today
  (`normalizeAdvertiseAddress`). The v3 datastore client also follows a leader
  by origin. Each host would also need its own copy of a workspace's folder.
- **A shared worker pool.** A worker that connects to the host and works for
  several workspaces. Until then a workspace's serve runs its own steps, or
  takes workers at its own address.
- **A datastore chosen at creation**, from a template in the host's config, or
  shared with the caller's own remote datastore.
- **A host name per workspace**, for a browser origin each.
- **One process.** Per-repo registries and out-of-process extension code, behind
  the same addresses.

## Open questions

- **What swamp-club sees.** One client used from many workspaces is accepted:
  swamp-club keeps an instance row per client and process, and binds no
  address to a client. With a collective key each workspace registers a row
  under the same client name and hostname, and a link consent page shows that
  same name and hostname for every workspace. Should a registration carry its
  workspace's address, and should a host appear as one serve?
