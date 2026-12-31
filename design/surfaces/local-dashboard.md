---
audience: maintainer
last-verified: 2026-11-08 @ 4be2fa59
---

# Local dashboard

The local dashboard is the [serve](../primitives/serve.md) dashboard bundle
working on the repos on this machine, with no `swamp serve` running. It is
reached two ways:

- **`swamp start`** — after a workspace is open, "Open dashboard" (header) and
  "Open the dashboard" (after a launch) lead to that workspace's dashboard. The
  sidebar's **Workspace** picker switches between registered workspaces and
  "All workspaces and tasks" goes back to the start page.
- **`swamp dashboard`** — in a repo (or with `--repo-dir`), opens that repo's
  dashboard and only it: no picker, no start-page link, and nothing is added to
  `workspaces.json`. A registered folder keeps its workspace name in the URL,
  anything else uses its folder name. It prints no sign-in line: the auth gate
  has passed before it runs and its page has no login. `--port` fixes the
  hub's port, `--trusted-hosts` lets a reverse proxy on this machine reach it
  and `--host` serves it on another address (see Security); `swamp start`
  takes the same three.
- **`--json` is a deliberate exception** to "every command supports log and
  json": `swamp dashboard --json` is refused (`UserError`, exit 1) because the
  command's only result is a page in a browser. `swamp start --json` keeps its
  read-only inspection.

Both run the same loopback server, the [start](./start.md) server, which this
page calls the **hub**.

## Why this shape

**One swamp process serves one repo.** The extension type registries (models,
vaults, datastores, reports, webhooks) are process-wide and bound to one
`repoDir` when the CLI starts (`src/cli/mod.ts`, `setLoader` /
`setTypeLoader`). The hub therefore never answers a workspace's requests
itself: each workspace gets a **child**, `swamp dashboard --child --repo-dir
<folder>`, which runs serve's `handleConnection` in-process for its repo.

**One origin for every workspace.** The browser only ever talks to the hub, so
switching workspace keeps the page's origin (theme, sidebar state, the start
token in `sessionStorage`). The hub forwards `/w/<workspace>/…` to that
workspace's child.

**Children never hold a writer.** A child opens its repo read-only
(`requireInitializedRepoReadOnly`): it never takes a v3 datastore's
writer lease, so CLI commands in the same repo keep working while a
dashboard is open, and it never writes a remote datastore's cache without
syncing. Actions run as CLI commands instead (see [Actions](#actions)).

## Routes

| Path | Answered by | Notes |
| --- | --- | --- |
| `/dashboard/start` | hub | The start page (`start.*` socket at `/start/ws`, token-checked); `swamp start` only, 404 under `swamp dashboard` |
| `/dashboard/w/<workspace>/…` | hub | The dashboard bundle; the SPA reads the workspace from the path |
| `/dashboard/assets/…` | hub | Shared by every page (Vite `base: "/dashboard/"`) |
| `/api/local/workspaces` | hub | `{ workspaces: [{name, path}], switchable }` for the picker |
| `/w/<workspace>/` (WebSocket) | child, through the hub | Only the reads the dashboard makes; four actions are taken by the hub, anything else refused |
| `/w/<workspace>/apps/<launch-id>/…` | child, through the hub | An app's files. The launch id replaces the hub token, and only a running child answers. See [apps](./apps.md) |
| `/w/<workspace>/dashboard-theme[/…]` | child, through the hub | The repo's [dashboard themes](./dashboard-themes.md): index, one theme, assets |
| `/w/<workspace>/auth/info` | child | `{ mode: "none", local: true }` |
| `/w/<workspace>/api/v1/health[/stream]` | child | A local snapshot: scheduling off, no workers or webhooks |
| `/w/<workspace>/auth/dashboard/session` | child | 401: there is no login |

Every `/w/…` and `/api/local/…` request needs the hub's token (the start
token) as the `bearer.<token>` subprotocol or the `x-swamp-local-token` header,
checked before anything is listed or started; without it the answer is 401. An
unknown workspace is 404 and starts nothing. In `swamp dashboard` mode only its
one repo resolves. The bundle itself (`/dashboard/…`) needs no token.

## The SPA in local mode

`/auth/info` carries `local: true` only from a child; serve never sends it, and
with no flag and no `/w/<workspace>` segment every path and view is exactly
serve's (`client/workspace_path.ts`, `serverPath`). In local mode:

- Schedules and Webhooks are "Off" ("Needs swamp serve") in the sidebar and
  their pages, deep links included, explain what serve gives and how to run it
  (`views/ServeOnlyStates.tsx`), in the Activity page's audit-off style.
  Activity shows its own audit-off state as under serve.
- Agent sessions is never "Off": like under serve, its sidebar item is hidden
  until the viewer can read a session ([agent-sessions](./agent-sessions.md#the-page)).
- There is no Logout, the System page skips Serve Configuration, the loading
  screen says "Connecting to The Swamp", and a run that can't be read says it
  is not recorded in this repo (`views/run_load_error.ts`).
- Both commands hand the token in the URL fragment, never sent to the server
  in the URL. `main.tsx` keeps it (the tab's `sessionStorage` and, so other
  tabs work, the origin's `localStorage`, which is per hub since each binds its
  own port) and strips it; `client/workspace_path.ts` offers it on every
  request. A workspace page with no token says to open it from `swamp start`
  or `swamp dashboard`. One whose token the hub refuses, at load or when a
  reconnect finds a newer run on the port, says the page restarted and to
  open the new link, and stops reconnecting; a hub that is down or stopping is
  still retried.
- Every dashboard's expanded sidebar shows the workspace switcher, named from
  the page's `/w/<workspace>` segment and never its folder. Where it cannot
  switch, it is disabled and offers only that workspace: a fixed repo's
  (`swamp dashboard`) says to run `swamp start`, and a plain serve's, which
  has no segment, says to run `swamp serve host`. A plain serve's is named
  from `server.version`'s `workspaceName` when its repo is a registered
  workspace, else `default`.
  Until `/auth/info` answers it offers the page's own, with no note
  (`SingleWorkspaceSwitcher` in `components/WorkspaceSwitcher.tsx`). Only
  the start page shows none.

## Actions

The child gets only `FORWARDED_READS`: exactly the reads the dashboard makes.
Every other request (`workflow.run`, `model.method.run`, `vault.put`,
`data.delete`, the schedule writes, and `vault.get`, which the dashboard never
sends) is refused with `not_available_locally` and never reaches it, and a
`cancel` is forwarded only for a read the socket sent there. Approve, reject,
resume and cancel (`src/serve/local/local_actions.ts`) never reach the child
either. The hub reads each browser frame, and for these four runs the
matching CLI command in the workspace's folder (`--repo-dir`), so each takes its
locks and syncs like any CLI write, on every datastore:

| Request | Command | Reply |
| --- | --- | --- |
| `workflow.approve` / `.reject` | `swamp workflow approve\|reject <wf> <step> --run=<id> [--suspended-at=<time>] --json` | The command's JSON as `data`, or an error frame with its message |
| `workflow.cancel` | `swamp workflow cancel <wf> --run=<id> --json` | As above |
| `workflow.resume` | `swamp workflow resume <wf> --run=<id> --json`, **detached** | `event` once the run tracker shows the run running under that pid, then `done` if it ends while the hub is up |

Actions run with `SWAMP_SERVE_URL`, `SWAMP_SERVER_URL` and `SWAMP_PROFILE` removed from their
environment, so the hub's environment never sends them to a serve: the
dashboard shows the local repo. A repo whose `.swamp.yaml` names a server
(`serverAddress`) still sends them there, as every CLI command in it does. A
name the page sends must not start with `-` and a run id must look like one,
so nothing it sends reads as a flag. A resume runs in its own process group with
no pipes: it outlives the dashboard (Ctrl-C included) and never writes to a
closed pipe. The hub never waits for it, so stopping the dashboard is never held
up by a run. A resume that exits before its run starts is reported with the
command to run by hand. The page's detach (`cancel` with the request id) stays in
the hub.

The Swampify page's `swampify.launch` is not a CLI command: the hub calls
start's `startLaunchTask` in its own process for the workspace's folder, which
saves the brief as a `swampify` start task and opens the agent
([start](./start.md), [swampify](./swampify.md#the-page)). The request carries
the task text, a harness id that must not start with `-`, and
`trustConfirmed: true`; the reply's `data` says whether a terminal opened and
the command, or the error frame carries start's refusal.

## Lifetime

- The hub is `swamp start`'s server: a dashboard tab counts as an open page, so
  under `swamp start` the server stays up while one is open and follows the
  start server's usual end conditions once none are. Under `swamp dashboard` it
  is a long-running server: it never stops itself for want of a tab
  (`idleStop: false`), and it and its children ignore SIGHUP, so it outlives the
  terminal or session that started it. SIGINT (130) and SIGTERM (143) still
  stop it; `swamp start` still stops on SIGHUP with 129 (`hubStopSignals`).
- A child starts on its workspace's first request. With no dashboard socket and
  no HTTP request (the health stream) open it stops after 10 minutes
  (`DEFAULT_CHILD_IDLE_MS`), unless its `/local/busy` says a run it started is
  still going; the next request starts it again. A
  child also stops when the hub closes its stdin, so it never outlives the hub.
- A child's output never reaches the hub's terminal; its last 20 stderr lines
  explain a child that fails to start (502 to the page, a warning in the
  terminal). A child that is not listening within 60 seconds is killed; one
  that does not stop within 10 seconds of its stdin closing gets SIGTERM, then
  SIGKILL.
- The hub stops before the start server does, ends every stream it forwards
  (the health SSE) and stops any action command still running, so neither a
  tab left open nor a stuck action holds a shutdown up. A detached resume is
  never waited for. Approve, reject and cancel run in their own process group
  too, so a terminal hangup never reaches them; the hub's abort on shutdown
  still stops them.

## Live runs

A child's health snapshot adds the run tracker's running workflow runs (any
process in the repo, heartbeat within `STALE_TTL_MS`) to its own active runs
(`mergeActiveRuns`, `trackedWorkflowRuns`), so runs started from the CLI show as
live and the views' refresh-on-change covers them. Direct behavior runs join them
through `directRunTracker`, named from their definition once while they run. The
tracker row's `triggeredBy` tells them from workflow steps and nested runs, which
are left out, as is a row an older swamp registered without it.

The Executions page and the Overview show workflow and direct runs together
(`execution.search`), each with a toggle per type kept in `?kind=`. A live direct
run is shown above the first page, and one that just ended stays there until
serve's next answer lists it. While serve is still reading behavior runs, a view
says so and asks again each second.

Refresh-on-change drives the dashboard's reads; the only clocks are a live run's
poll and the second-by-second clocks beside it. Run summaries, the model usage
summary behind the Models page and the model output search behind a model's page
are re-read when a run starts or stops being driven and when the tab comes back
into view, at most once per 30 seconds (`RUN_ACTIVITY_REFETCH_MS`) and never
while the tab is hidden. Such a re-read, and the age-out re-read below, does not
supersede a read still in flight: it waits for that read, whose answer is shown,
then reads once more, however many changes came meanwhile (`refresh` in
`useRequest`). A read slower than the throttle is still shown while runs keep
starting, and the re-read after it is sent as soon as it settles, outside the
throttle, so a slow serve has one such read in flight at a time
(swamp-club#3960). A payload or time-range change still supersedes it. A live
run's page polls only the run and its logs; its run-search row is re-read when
the run's status or the active runs change. Overview and Approvals re-read their
run search when a run starts or stops being driven, or a driven run still reads
suspended, at most once per 5 seconds (`ACTIVE_RUNS_REFETCH_MS`): the first
change at once, later ones in one re-read at the end of the window. They re-read
the approvals listing, and Approvals also `workflow.waits`, only when the
suspended runs in that run search change, a run the listing shows starts being
driven, a run stops being driven while the run search shows it suspended (it may
have reached a later gate between two re-reads), or, when Overview's search is
at its 500-run limit, a run outside it stops being driven
(`approvalsRefetchNeeded`); entering the page and deciding a gate read it
themselves. A poll tick, and the re-read on coming back into view, waits for a
read of the run or its logs still in flight instead of sending another (`reload`
in `useRequest`), so a slow serve sees at most one of each per page rather than
one per tick (swamp-club#3742). There is no client-side request timeout: a read
serve never answers holds the page's live reads until it answers or the socket
closes, which rejects it. A preset time range is sent as a duration (`since:
"7d"`) to the run queries, `model.output.search` and `model.usage.summary`, so
the request does not change as the clock moves.

The Models page reads its counts from `model.usage.summary`, so they are exact
at any volume, and a card's run history is that row's newest outputs. A serve
that refuses the request leaves the cards up without their usage strip. Each read
goes through every output in the window, unlike a search with a `limit`, so on a
busy repo with a wide window run activity can keep one read going at a time.
There is no age-out re-read as run summaries have, which would add a read each
time the oldest output leaves a preset window. Between re-reads the counts can
include an output that has since left the window.

The sidebar, overview and Approvals page share one approvals request owner.
Entering either page or retrying a read joins an in-flight listing. A completed
decision, cancellation or resume starts a fresh listing so an earlier reply
cannot restore stale gates. All consumers share one read and its refresh
state, but a page shows only a listing that settled after it opened: until
then it shows the loading state while the badge keeps the retained listing,
and a failed entry read shows the error and its retry rather than the listing
retained from before. Expiration becomes visible when the next listing reports
it. Each socket gets a new dashboard lifetime, so reconnects and principal
changes discard the previous listing
(`packages/dashboard/src/client/approvals_request.ts`).

A preset's window still moves, so a counted run eventually leaves it. Serve's
run summary reports `oldestStartedAt`, the start of the oldest counted run, and
a run search with a `since` bound reports the resolved `since` and the oldest
match's `oldestStartedAt` beside `total`. On a preset range the dashboard
schedules one refetch for when that run leaves the window: `oldestStartedAt`
minus the echoed `since`, both on serve's clock, so the browser's clock does not
matter. It goes through the same throttle and is held while the tab is hidden;
each answer sets the next deadline. Run summaries, the Executions list and the
schedule and webhook run lists do this. Custom and all-time ranges do not move
and schedule nothing, nor does a serve that predates the fields. Request volume
follows run activity and runs ageing out of the window, not how long a tab stays
open.

A hidden tab does next to nothing (swamp-club#3661). It closes its health
stream, keeping the last snapshot, so nothing re-renders and serve's per-token
stream slot is freed; a live run's page stops polling, and the run and
held-signal clocks stop. On coming back into view the stream reconnects — serve
sends a snapshot as soon as a stream opens, and a token refused earlier is
tried again — views re-read their runs as on any return, and a live run is
re-read once.

## Security

- The hub binds `127.0.0.1`, on an ephemeral port unless `--port` names one,
  and answers any other `Host` with 421 (DNS rebinding), naming the host and
  the `--trusted-hosts` fix as [start](./start.md#security) does. `--host` binds another
  IP address of this machine instead, as for [start](./start.md#security): a
  non-loopback one serves the page to other machines over plain HTTP, adds this
  machine's own name and addresses to the trusted Hosts, and is warned about on
  every run. The per-repo children always bind loopback behind the hub.
- `swamp dashboard --trusted-hosts a,b:8443` (comma-separated, as `swamp serve`
  takes it) also serves those Host names, for a reverse proxy on this machine
  that forwards the client's Host (tailscale serve, caddy); nginx sends its
  upstream address by default and needs only `--port`. As in serve, an entry's
  port does not narrow the Host check. `TrustedHosts`
  (`src/serve/local/trusted_hosts.ts`) refuses an entry that is not exactly
  host or host:port (a scheme, path, user info or wildcard) at startup, and a
  Host header that is not exactly host or host:port (an empty port, a trailing
  dot) is not trusted. The page token is still required on every route, and the
  printed proxy URLs assume the proxy serves HTTPS; through a plain-http proxy
  the token crosses the network in the clear.
- There is no login, but every workspace route needs the hub's one-time token,
  which only the page `swamp start` or `swamp dashboard` opened holds: another
  process on the machine that finds the port gets 401. A dashboard WebSocket
  must also come from the hub's exact origin (`http://<host>`, port included)
  when it names one; for a trusted Host its `https://<host>` origin also
  counts, since a TLS-terminating proxy serves the page there.
- The child runs serve's handlers with no auth, so the hub is its gate: only
  the dashboard's reads reach it, and actions run as CLI commands.
- A child takes requests only with the hub's per-child token (header or
  `bearer.` subprotocol); the browser never talks to it.
- The start page keeps its own one-time token, as in [start](./start.md).
- `swamp dashboard` serves no start page: `/`, `/dashboard/start` and the
  `/start/ws` socket answer 404, so its token reaches only the hub routes and
  the `/start/ping` liveness check, and can never add, create or open a
  `swamp start` workspace.

## Where the code lives

| Piece | Path |
| --- | --- |
| Command | `src/cli/commands/dashboard.ts` (hub mode via `runStart`, `--child` mode) |
| Hub | `src/serve/local/workspace_hub.ts`, mounted by `src/serve/start/start_server.ts` (`hub` option) |
| Child server | `src/serve/local/local_dashboard_server.ts` |
| Actions | `src/serve/local/local_actions.ts` |
| SPA | `packages/dashboard/src/client/workspace_path.ts`, `client/workspace_list.ts`, `components/WorkspaceSwitcher.tsx`, `views/ServeOnlyStates.tsx`; under a serve host `components/HostWorkspaceSwitcher.tsx` instead, and on a gated host's root `views/host_console/` ([Host console](./host-console.md)) |
| Fixed repo | `src/serve/local/fixed_repo.ts` (`resolveFixedRepo`) |
| Trusted hosts | `src/serve/local/trusted_hosts.ts` (`TrustedHosts`), on serve's parser in `src/serve/origin.ts` |
| Tests | `integration/workspace_hub_test.ts`, `integration/local_dashboard_server_test.ts`, `integration/start_server_test.ts` (dashboard tab lifetime), unit tests beside each file |

## Not yet

- A second `swamp dashboard` or `swamp start` starts its own hub instead of
  reusing a running one. Two are safe side by side, only redundant.
- On a remote datastore a child reads the local cache as CLI read commands do
  (`requireInitializedRepoReadOnly` does not pull); actions sync, reads may lag.
- Windows: the spawns follow the CLI's own patterns but are not exercised.
