---
audience: operator, maintainer
last-verified: 2026-12-23 @ 4fe7652f6
---

# Serve

Serve is a long-running swamp that others run primitives through. `swamp serve`
is the CLI binary with one listener on one port (`src/cli/commands/serve.ts`,
the single `Deno.serve` call). Each request (workflow run, method run, data
query, vault read) reaches the libswamp use case the CLI would call in-process.
`src/serve/deps.ts` builds `WorkflowRunDeps` / `ModelMethodRunDeps` from a
`RepositoryContext`, and the handlers call `executeWorkflowWithLocks`
(`src/serve/handlers/workflow_handlers.ts`) or `modelMethodRun`
(`src/serve/handlers/model_handlers.ts`).

Serve is not a scheduler daemon (cron is one trigger of several) or a message
broker (no queue between client and executor). On a v2 datastore it is not a
cluster either: instances never connect to each other, and coordinate only
through small records in the datastore's control-plane store
(`src/domain/datastore/control_plane_store.ts`). On a v3 datastore in team mode,
one leader writes and the other instances forward writes to it and follow its
commit feed ([datastores](../enablers/datastores.md), team mode).

[remote-execution](../enablers/remote-execution.md) covers workers, leases,
runners and the data plane; [run-tracker](../enablers/run-tracker.md) covers the
SQLite run ledger and `run doctor`. The `ServerRequest` union in
`src/serve/protocol.ts` is the authoritative WebSocket request list. Principals,
grants and tokens are under [Identity and access](#identity-and-access).

## Why

**One port, four transports.** WebSocket upgrades, the worker data plane, plain
JSON routes and SSE share the listener. They are told apart by request shape, in
that order (`src/cli/commands/serve.ts`, the request handler passed to
`Deno.serve`). One port means one TLS certificate, firewall rule, reverse-proxy
entry and `--server` URL for every client: an operator's laptop, a CI worker or
the dashboard.

**A control-plane store instead of gossip.** Instances share nothing in memory.
What they must agree on (who is alive, which runs are in flight where, which
cron fire is claimed) is a slash-keyed record under the datastore's `_control/`
prefix (`src/domain/datastore/control_plane_store.ts`). Every instance already
has credentials for this durable, shared store, so reusing it avoids a second
network surface, service discovery and leader election. The one atomic
operation, `putIfAbsent`, is optional on the interface, and every serve consumer
degrades gracefully without it. Workflow signal waits do not: a workflow that
contains one is refused on a datastore whose store lacks it (see
[workflows §Wait for Signal](workflows.md#wait-for-signal-wait_for_signal)).

**Workers connect out.** Workers open their control socket and data-plane
connection outbound; serve never connects to a worker
(`src/serve/worker_gateway.ts` header). See
[remote-execution §Why this shape](../enablers/remote-execution.md#why-this-shape).

## Configuration

`mergeServeOptions` (`src/serve/serve_config.ts`) resolves options by
precedence: **explicit flag > environment variable > `.swamp/serve.yaml` >
built-in default**. Only options in `SERVE_ENV_MAP` have an env var (`port` and
`host` do not). A boolean variable takes `true` or `1` for on and `false`, `0`,
`no` or `off` for off, in any letter case; a numeric one takes a number. For
both, a blank value counts as unset, so `serve.yaml` decides, and any other value
stops `serve` and `serve check-config` with an error naming the variable but not
its value. A blank string variable is a value. Explicit flags are read from
`Deno.args`, so a flag set to its default still beats the file
(`parseExplicitFlags`). A file with no `version` key, or `version: 1`, is
version 1: unknown YAML keys are warned about and ignored. `version: 2` means the same settings with the same defaults, refuses an
unknown key in any mapping the file defines, and is the only version that takes
a `federation` block ([serve federation](../enablers/serve-federation.md)).
`swamp serve check-config` lists what version 2 would refuse in a version 1
file, and `--upgrade` stamps `version: 2` when nothing would be (`--output`
writes a copy or prints it); serve never rewrites the file itself. A known key of the wrong type — a scalar
where a list or mapping belongs, or a list entry that is not a string — stops
`serve` and `serve check-config` with an error naming the key
(`validateConfigValues`); an empty key is unset. `--config` names another file;
without it the default file is optional.

| Option (flag / yaml key) | Env var | Default | Notes |
| --- | --- | --- | --- |
| `--config` | — | `.swamp/serve.yaml` | Alternative config file; a relative path resolves against the repository (`resolveServePath`) |
| `--port` / `port` | — | `9090` | |
| `--host` / `host` | — | `127.0.0.1` | Off-loopback needs TLS and an auth mode (`assertOffLoopbackSecurity`) |
| `--cert-file`, `--key-file` / `tls.*` | `SWAMP_SERVE_CERT_FILE`, `_KEY_FILE` | unset | Both set ⇒ TLS; `ws://` becomes `wss://`; relative paths resolve against the repository, from any source (`resolveServeTlsPaths`) |
| `--auth-mode` / `auth.mode` | — | `none` | `none` \| `token` \| `oauth`; `none` logs a deprecation warning |
| `--admins`, `--allowed-collectives`, `--allowed-users` / `auth.*` | — | unset | See [Identity and access](#identity-and-access) |
| `--oauth-provider` / `auth.oauth-provider` | — | `https://swamp-club.com` | Must be HTTPS unless localhost (`src/domain/access/serve_auth_config.ts`) |
| `--oauth-client-id`, `--oauth-client-name` / `auth.oauth-client-{id,name}` | `SWAMP_OAUTH_CLIENT_ID`, `SWAMP_OAUTH_CLIENT_NAME` | unset, `swamp-serve-{repo}-{host}` | Omitted: a client is registered on first start and stored in `_token-secrets`. Set: serve never registers; the secret comes from `--oauth-client-secret-file`, or the stored secret unless the store records a different client id, else serve refuses to start (`src/serve/oauth_registration.ts`). `swamp auth oauth-client register` registers one up front with a collective key and prints its id and secret once |
| `--oauth-client-secret-file` (flag only) | `SWAMP_OAUTH_CLIENT_SECRET_FILE`, `SWAMP_OAUTH_CLIENT_SECRET` | unset | Secret for `--oauth-client-id`, used for that run only and never written to `_token-secrets`, so supplying one cannot replace the stored client's secret; a start with one skips the OAuth secret migration and never reads those keys from the user vault; both env vars together is an error; a secret without a client id is refused; method subprocesses never inherit `SWAMP_OAUTH_CLIENT_SECRET` and `buildEnvContext` hides it, and `SWAMP_API_KEY`, from `env.*` in expressions, neither covers extension code, which runs in-process unsandboxed and can read the environment or the secret file (`src/serve/oauth_client_secret_source.ts`) |
| `--keep-oauth-client-in-vault` / `auth.keep-oauth-client-in-vault` | `SWAMP_KEEP_OAUTH_CLIENT_IN_VAULT` | `false` | Opt-in: the OAuth secret migration leaves `oauth-client-id` and `oauth-client-secret` in the user vault for seeded vaults, which leaves the secret readable there (`src/serve/oauth_secret_migration.ts`) |
| `--groups-field` / `auth.groups-field` | — | `collectives` | Userinfo field the collectives are read from |
| `--restricted-model-types`, `--restricted-commands` / `auth.restricted-*` | — | unset | Comma lists needing admin authority; need mode `token` or `oauth`. A restricted behavior type needs admin to create, run, edit or delete a behavior of it, delete or rename its data, or add or change a workflow step running it. A behavior type matches in any spelling: a leading `@` is ignored on the entry, the request and the stored type. Command names match exactly. serve warns at startup about an entry that can match nothing; an entry naming no type (`@`, `::`) stops it starting |
| `--approve-requires-explicit-grant` / `auth.approve-requires-explicit-grant` | `SWAMP_APPROVE_REQUIRES_EXPLICIT_GRANT` | `false` | Opt-in; changes on reload |
| `--signal-requires-explicit-grant` / `auth.signal-requires-explicit-grant` | `SWAMP_SIGNAL_REQUIRES_EXPLICIT_GRANT` | `false` | Opt-in; changes on reload |
| `--tag-requires-explicit-grant` / `auth.tag-requires-explicit-grant` | `SWAMP_TAG_REQUIRES_EXPLICIT_GRANT` | `false` | Opt-in; changes on reload |
| `--steps-require-explicit-grant` / `auth.steps-require-explicit-grant` | `SWAMP_STEPS_REQUIRE_EXPLICIT_GRANT` | `false` | Opt-in; changes on reload, at a run's next step |
| `--group-refresh-interval` / `auth.group-refresh-interval` | `SWAMP_GROUP_REFRESH_INTERVAL` | 4 h | OAuth only; `0` disables |
| `--dashboard-idle-timeout` / `auth.dashboard-idle-timeout` | `SWAMP_DASHBOARD_IDLE_TIMEOUT` | 24 h | How long a dashboard session may go unused; 1 h to 30 d. Stored on each session when it is created, so a change, including on reload, applies to sessions created after it |
| `--grants-file`, `--grants-dir`, `--grant-reload` | `SWAMP_GRANTS_FILE`, `_DIR` | unset, unset, `manual` | Relative paths resolve against the repository, from any source; `auto` starts a `GrantsDirectoryPoller` (30 s); `manual` holds grant-file changes until `access reload`, while a grant or group behavior run through serve applies before it is answered; a source startup would refuse (invalid, unreadable or missing) keeps its stored grants. All three change on reload (see Reload) |
| `--no-schedule` / `schedule` | — | `true` | Disables cron triggers. A reload turns scheduling on or off: off drains the scheduler (queued runs stay pending for replay, runs in flight finish), on builds a new one with the file's triggers. A reload that arrives before boot has replayed pending runs is reported as not applied, and the next reload applies it |
| `--no-lifecycle-timers` / `lifecycle-timers` | — | `true` | Off, the lifecycle timer service is never built: no index, tick, catalog load or firing. Manual method runs are unaffected. Startup logs one line when it is off. A reload does not change it; restart serve. A timer due while it was off fires once after it is turned back on, its lateness audited |
| `--no-lifecycle-triggers` / `lifecycle-triggers` | — | `true` | Off, the lifecycle trigger service is never built, so no trigger fires; manual method runs are unaffected. Startup logs one line when it is off. A reload does not change it; restart serve |
| `--no-event-sources` / `event-sources-enabled` | — | `true` | Off, the sources in `event-sources` do not run. Startup logs one line when it is off. A reload applies it |
| `event-sources[]` | — | none | yaml only: extensions that watch an external system, each event sent as a workflow signal. `target`, `labels` or `platform` runs one on a remote worker. A reload starts, stops and replaces them. See [event sources](../enablers/event-sources.md) |
| `--max-concurrent-scheduled-runs` / `max-concurrent-scheduled-runs` | `SWAMP_MAX_CONCURRENT_SCHEDULED_RUNS` | `1` | Scheduled runs in flight at once; a workflow never overlaps itself. Separate from `--max-concurrent-runs`. A reload applies it: a raised limit starts queued runs at once, a lowered one stops no run in flight |
| `--webhook <route:workflow:secret[:scheme[:header[:prefix]]]>` / `webhooks[]` | — | none | Flags replace the file list entirely and are fixed until restart; only the file list reloads |
| `--webhook-routes-dir` / `webhook-routes-dir` | `SWAMP_WEBHOOK_ROUTES_DIR` | `webhook-routes` | Directory of route files, one route per YAML file, read at startup and on every reload, flag mode included. A relative path resolves against the repository; a directory that is or sits inside the webhook extensions dir, `extensions/` or `.swamp/` loads no file routes and is reported as an error (see Webhooks) |
| `--webhook-routes-poll` / `webhook-routes-poll` | `SWAMP_WEBHOOK_ROUTES_POLL` | `off` | Polls the routes directory at this interval (minimum `1s`) and applies changed route files without `swamp serve reload`; a change applies once two polls agree, one to two intervals after it lands. Needs no `--hot-reload` and no managed config. A reload changes the interval, and turns the poller on or off |
| `--max-concurrent-webhook-runs` / `max-concurrent-webhook-runs` | `SWAMP_MAX_CONCURRENT_WEBHOOK_RUNS` | `1` | Webhook runs in flight at once, across all routes; deliveries to the same route may overlap. Separate from `--max-concurrent-runs`. A reload changes it: a raised limit starts queued deliveries, a lowered one lets running runs finish |
| `--max-concurrent-signal-runs` / `max-concurrent-signal-runs` | `SWAMP_MAX_CONCURRENT_SIGNAL_RUNS` | `20` | Runs started by signals for a workflow's signal trigger key that are executing at once on this instance; a run suspended at a wait does not count. A signal past it is refused `busy` and nothing is stored. A reload changes it; running runs finish |
| `triggers.<workflow>.{schedule,inputs}` | — | none | yaml only; overrides a workflow's own trigger |
| `--trust-proxy`, `--trusted-hosts` | `SWAMP_TRUSTED_HOSTS` | `false`, unset | `X-Forwarded-For` and WebSocket `Origin` handling. Behind `--trust-proxy` the client address, which keys the per-address limits and `sourceIp` in audit, is the rightmost `X-Forwarded-For` entry after the trusted proxies (`forwardedClientAddress` in `src/serve/client_address.ts`), resolved once per request by `requestClientAddress`; a client writes only entries to the left, so it cannot pick it |
| `--trusted-proxy-hops` / `trusted-proxy-hops` | — | `1` | With `--trust-proxy`, how many proxies in front each append to `X-Forwarded-For` (a CDN then nginx is 2). Above 1 holds only while the inner proxies are reachable solely through the outer ones. Refused above 1 without `trust-proxy`, at startup and on reload. A reload applies it |
| `--ws-idle-timeout`, `--queue-timeout` | `SWAMP_WS_IDLE_TIMEOUT`, `SWAMP_QUEUE_TIMEOUT` | unset | Worker-facing |
| `--verify-on-enroll` | `SWAMP_VERIFY_ON_ENROLL` | `false` | Fleet probe on each enrolling worker; failures marked unverified |
| `--reserved-worker-labels` / `reserved-worker-labels` | `SWAMP_RESERVED_WORKER_LABELS` | none | Label keys a worker may carry only when its enrollment token supplies them; a worker that sets one itself is refused with `label_conflict`. Needs a restart to change. Set it on every node of an HA serve. See [remote execution](../enablers/remote-execution.md#enrollment-tokens) |
| `--dispatch-env-allow` / `dispatch-env-allow` | `SWAMP_DISPATCH_ENV_ALLOW` | unset | Only these variables ship in the environment snapshot (case-insensitive, denylist still applies); an empty list (`[]` in serve.yaml, or an empty env var; the flag needs a value) ships none; unset ships the whole environment. See [remote execution](../enablers/remote-execution.md#the-execution-environment) |
| `--heartbeat-interval`, `--stale-ttl`, `--reconciliation-interval` | `SWAMP_HEARTBEAT_INTERVAL`, `SWAMP_STALE_TTL`, `SWAMP_RECONCILIATION_INTERVAL` | 30 s, 90 s, 60 s | `stale-ttl` must be ≥ 2× heartbeat; no effect without a remote control plane |
| `--hydration-timeout` | `SWAMP_HYDRATION_TIMEOUT` | 60 s | Startup pull of the remote datastore |
| `--shutdown-drain-timeout` | `SWAMP_SHUTDOWN_DRAIN_TIMEOUT` | 30 s | How long shutdown waits for in-flight runs; `0` aborts at once; in serve.yaml quote the value (`"0"`) |
| `--shutdown-listener-grace` | `SWAMP_SHUTDOWN_LISTENER_GRACE` | 1 s, `0` with `--reuse-port` | How long shutdown keeps listening after `/ready` turns 503; never more than the drain timeout in force when shutdown starts. A reload changes it (see Rolling restart) |
| `--exit-on-stdin-close` (hidden) | — | off | End of file on stdin starts the same drain SIGTERM starts; stdin is never read without it. For a supervising parent that holds the pipe ([serve workspaces](../surfaces/serve-workspaces.md)), so it has no serve.yaml key |
| `--json-log-lines` (hidden) | — | off | With `--json`, log records go to stdout as `status: "log"` lines instead of being dropped. A serve host passes it to every child ([serve workspaces](../surfaces/serve-workspaces.md)), so it has no serve.yaml key |
| `--datastore-poll-interval` | `SWAMP_DATASTORE_POLL_INTERVAL` | 30 s | Config, access and runtime pollers; min 1 s; no effect without a remote datastore or managedConfig |
| `--continuation-sweep-interval` | `SWAMP_CONTINUATION_SWEEP_INTERVAL` | 30 s | How often serve looks for suspended runs that need no further decision and continues them; `0` disables; whole seconds or larger; in serve.yaml quote the value (`"0"`) |
| `--max-signal-wait-timeout` | `SWAMP_MAX_SIGNAL_WAIT_TIMEOUT` | 1 y | Longest `timeout` a `wait_for_signal` step may ask for on this server; at most one year; a step that asks for more fails when it would start waiting |
| `--token-gc-interval`, `--token-gc-grace-period` | `SWAMP_TOKEN_GC_INTERVAL`, `SWAMP_TOKEN_GC_GRACE_PERIOD` | 1 h, 1 h | Server token GC (see Tokens below); interval `0` disables, grace `0` collects at expiry; whole seconds or larger; in serve.yaml quote the value (`"0"`) |
| `--max-concurrent-runs`, `--max-runs-per-principal`, `--max-run-duration` | `SWAMP_MAX_*` | `100`, unset, unset | Enforced by `ActiveRunRegistry` |
| `--hot-reload` | — | `false` | Makes SIGHUP reload even when serve runs on a terminal (a serve not on a terminal reloads on SIGHUP anyway), and an extension pull, update, install or rm made through serve reloads it (swamp-club#3594); `swamp serve reload --server` works without it; not supported on Windows |
| `--enable-internal-api` | `SWAMP_ENABLE_INTERNAL_API` | `false` | Exposes `/internal/runs` (`limit` default 100, clamped 1–10 000) |
| `--mcp` / `mcp` | `SWAMP_MCP` | `false` | Answers MCP clients at `/mcp`; refused with `--auth-mode none`. See [mcp](../surfaces/mcp.md) |
| `mcp-oauth` | — | no apps | serve.yaml only: the MCP client allowlist and default ceiling for OAuth sign-in; with no `clients` list no app may sign in, and serve warns. Changes on reload, and narrowing or removing an app reaches its existing sign-ins. See [OAuth for MCP clients](../enablers/access-control.md#oauth-for-mcp-clients) |
| `--remote-only` | `SWAMP_REMOTE_ONLY` | `false` | User steps run only on workers |
| `--min-workers` / `min-workers` | `SWAMP_MIN_WORKERS` | unset (1 under `--remote-only`) | Workers that can take a step (connected, idle or busy) this serve needs. Below it the admin health snapshot carries an unhealthy `workers` component. Setting it also serves `GET /ready/workers`; unsetting it removes that probe. `/ready` never counts workers. A reload applies it (see "Worker readiness") |
| `--reuse-port` | `SWAMP_REUSE_PORT` | `false` | Listens with `SO_REUSEPORT` and opens the port only once startup completes, so a new process can start beside the old one. Only Linux lets two processes share the port: elsewhere serve warns at startup, and a second serve beside the first fails before startup does any work. On Linux both processes must run as the same user, or the second fails the same way. Set at startup, not on reload (see Rolling restart) |
| `--dashboard` | `SWAMP_DASHBOARD` | `false` | Serves `/dashboard/*` when the build embeds the SPA |
| `--auto-resume` | `SWAMP_AUTO_RESUME` | `false` | Resumes a run once every approval gate is decided and every wait for a signal is settled |
| `--restart-on-heap-pressure` | `SWAMP_RESTART_ON_HEAP_PRESSURE` | `false` | Drains and exits 75 once replaced extension versions nearly fill the heap, so a supervisor starts serve again; without a supervisor it stays stopped. Off, serve only warns (see Heap pressure) |
| `--detach-runs` | — | `false` | Deprecated, no effect: runs are always detached |

Table notes:

- `--approve-requires-explicit-grant`: deciding an approval gate needs a grant
  naming `approve` (see "Actions" in access-control.md). Every replica must
  share the value.
- `--signal-requires-explicit-grant`: delivering a signal to a wait needs a
  grant naming `signal`; a `run` grant alone no longer passes. Every replica
  must share the value.
- `--tag-requires-explicit-grant`: an edit that changes a behavior's or
  workflow's tags or name needs a grant naming `tag`; a `write` grant alone no longer
  passes (swamp-club#3085, see "Actions" in access-control.md). Turn it on
  when grants read tags in conditions and members may write the resources
  they cover. Every replica must share the value.
- `--steps-require-explicit-grant`: each step a run reaches is judged against
  the principal that started it, as a direct run is (see "Workflow execution
  context" in access-control.md); a `run` grant on the workflow alone no
  longer covers its behaviors and nested workflows. It joins the settings hash
  only when on, so every replica must share the value.
- The worker timeouts are covered in remote-execution. Related built-in
  defaults: 60 s reconnection grace (`DEFAULT_GRACE_WINDOW_MS`,
  `src/serve/worker_gateway.ts`) and 600 s queue ceiling
  (`DEFAULT_QUEUE_TIMEOUT_MS`, `src/serve/dispatch_service.ts`).
- The run limit's `100` is the registry's own fallback
  (`src/serve/active_run_registry.ts`).
- Durations that drive a timer (`--heartbeat-interval`,
  `--reconciliation-interval`, `--group-refresh-interval`,
  `--hydration-timeout`, `--shutdown-drain-timeout`,
  `--datastore-poll-interval`, `--continuation-sweep-interval`,
  `--max-run-duration`)
  are capped at 2 147 483 647 ms, about 24.8 days (`parseTimerDuration`,
  `src/cli/duration_parser.ts`). Deno fires a longer timer after 1 ms.
- SIGHUP reloads a serve whose stdin is not a terminal (a daemon, container or
  service, including the generated systemd unit's `systemctl reload`) or one
  started with `--hot-reload`. A serve on a terminal without `--hot-reload`
  keeps SIGHUP as a shutdown signal, so closing the terminal still stops it
  (`reloadsOnHangup`, `src/serve/serve_settings_reload.ts`;
  `src/infrastructure/process/shutdown_handlers.ts`).
- `--remote-only` never moves built-in `swamp/*` control-plane behaviors (server
  tokens, enrollment tokens, workers, step leases, etc.) off the orchestrator
  (`src/domain/remote/remote_dispatch.ts`).
- `--auto-resume` applies to workflows that declare no inputs and leave
  `autoResume` unset (see "Manual Approval" in workflows.md). The same policy,
  read from the parent's workflow, decides whether serve resumes a parent
  once the nested run it waits on finishes ("Gates inside a nested workflow"
  in workflows.md).
- `--continuation-sweep-interval` sets how often the continuation sweep runs
  after its pass at boot (`ContinuationSweepService`,
  `src/serve/continuation_sweep_service.ts`). The sweep continues a suspended
  run whose gates are all decided and whose waits for a signal are all
  settled, under the workflow's auto-resume policy, and is what retries a
  launch that was lost. It also settles a wait past its deadline as timed
  out, so the run's `failed` handlers run without a client (see "Timing out"
  in workflows.md). On a synced datastore it does not start when the boot
  hydration failed, and it runs only its boot pass when the sync service has
  no `fetchContent` to compare a run record with the remote one. Two instances never resume the same run: see
  "Continuation claims" in workflows.md. The sweep of pending signals rides
  these passes on its own, longer cadence: at boot, then at most every ten
  minutes whatever this interval is (see "Early signals" in workflows.md).
- `--max-signal-wait-timeout` is not a timer and is not capped at 24.8 days:
  it is compared with a step's `timeout` when the step would open its wait
  (`parseMaxSignalWaitTimeout`, `src/cli/commands/serve.ts`). Waits already
  open keep their deadline.
- Once shutdown begins the active-run registry refuses every new run
  (`ActiveRunRegistry.beginDraining`, called first by `runShutdownDrain`), so
  a resume chained after another cannot start on an instance that is going
  away.

### Under a serve host

`swamp serve --via-host`, an opt-in preview, runs no serve of its
own: it attaches its repo to a running `swamp serve host` as the workspace
`/w/<name>`, refusing every serve flag, serve variable and `.swamp/serve.yaml`
listener key, and owns it until Ctrl-C. See
[Serve via a host](../surfaces/serve-via-host.md#the-attached-start).

### Deployment mode

At startup serve classifies the datastore and vault into a mode
(`resolveDeploymentMode`, `src/domain/serve/deployment_mode.ts`). The probe runs
in `src/cli/commands/serve.ts` right after the registries load. The mode is
reported on `/ready`, in the `--json` listening line, and to swamp-club on OAuth
registration.

| Datastore                           | Vault                                  | Mode                | Meaning                                                              |
| ----------------------------------- | -------------------------------------- | ------------------- | -------------------------------------------------------------------- |
| filesystem                          | any                                    | `local`             | Runs survive a process restart                                       |
| remote, no `controlPlane` capability | any                                   | `local`             | Warns: "Update <type> for cross-machine durability"                  |
| remote with control plane           | none                                   | `durable`           | Warns that secret-dependent workflows fail after instance replacement |
| remote with control plane           | `local_encryption` only                | `durable (limited)` | Runs survive; secrets do not travel                                   |
| remote with control plane           | at least one non-local vault           | `durable`           | Runs survive instance replacement                                    |

On a v3 filesystem datastore a run survives a crash as well as a restart: it
checkpoints as it saves its record, so the boot reaper settles it from
its last checkpoint (swamp-club#3587).

A v3 datastore's serve keeps its control plane in the datastore itself
(swamp-club#4096): every serve node of the datastore shares it, the node
holding the writer lease leads and the others follow. A v3 bucket datastore
classifies as remote with a control plane. See "Team mode: leader election
and followers" in `design/enablers/datastores.md`.

A follower that forwards to a frozen leader fails fast (swamp-club#4679). It
marks the leader frozen when a forward is never sent (a connect-level failure)
or when two forwards in a row go unanswered, each sent after the last timed
out, so one slow commit never marks it. While the mark holds, forwards are
refused at once with the retryable `503` `serve_not_leader`, never sent, so
not in flight, and one forward every 5 s probes the leader
(`FROZEN_LEADER_PROBE_MS`, `src/serve/leader_link.ts`). Any answer, or a
change of leader, clears the mark.

"Remote control plane" means the datastore extension advertises
`capabilities().controlPlane` and exposes `controlPlaneStore()`. Otherwise serve
uses `FileSystemControlPlaneStore` under the repository's `.swamp/_control/`
(`src/infrastructure/persistence/fs_control_plane_store.ts`), whatever the
datastore, except a v3 one, whose serve uses the datastore's own. It keeps the same key layout and `putIfAbsent` (the record is written
in full and hard-linked into place, so a reader never sees half of one) but is
visible to one machine only. The two wait key families below are the exception:
they always live with the datastore, never in this fallback.

## Surface

Everything below shares the one listener, dispatched in table order
(`src/cli/commands/serve.ts`, request handler).

| Transport | Route(s) | Auth | Purpose |
| --- | --- | --- | --- |
| WebSocket | any path with `Upgrade: websocket` | token (bearer header, `bearer.<token>` subprotocol, `?token=`, or an origin-bound dashboard session cookie) unless mode `none` | Serve protocol: 121 request types in `ServerRequest` (`src/serve/protocol.ts`), handled in `src/serve/connection.ts` and `src/serve/handlers/*` |
| HTTP | `/data/*`, `/bundle/*` | worker session bearer | Remote-execution data plane (`src/serve/data_plane.ts`); see [remote-execution §Data plane](../enablers/remote-execution.md#data-plane-two-transports) |
| HTTP POST | configured webhook routes | HMAC per scheme | `src/serve/webhook.ts` |
| HTTP POST | `/api/v1/cancel/{workflow-run\|method-run}/{id}`, `/api/v1/cancel` (bulk) | token + admin; a `workflow-run` cancel takes `run` on the run's workflow instead (IP burst and per-token rate limits) | `cancelExecution` (see below) |
| HTTP POST | `/api/v1/signal/{waitId}`, `/api/v1/signal` (by workflow and key, in the body) | token + `signal` on the wait's workflow (IP burst and per-token rate limits) | Delivers a signal to a `wait_for_signal` step (`src/serve/signal_http.ts`; see "Signal" below) |
| HTTP POST | `/api/v1/request` | bearer token, or the dashboard session cookie from its own `Origin`, unless mode `none` | Reads whose replies can outgrow a WebSocket frame (`HTTP_REQUEST_TYPES`), streamed as NDJSON (`src/serve/http_request_route.ts`) |
| HTTP POST | `/api/v1/action` | bearer token only, unless mode `none` (per-principal rate; failed credentials counted per token name and address) | Workflow actions for an integration (`HTTP_ACTION_TYPES`), one JSON reply each (`src/serve/http_action_route.ts`; see "Actions over HTTP" below) |
| HTTP POST | `/mcp` | bearer token only (a serve token, or an OAuth sign-in's access token); refused in mode `none` (per-principal rate; failed credentials counted per token name and address); `Origin` checked as on the WebSocket; 404 unless `--mcp` | MCP over Streamable HTTP, versions 2025-11-25 and 2026-07-28, with workflow tools that read, start and steer runs (`src/serve/mcp/`; see [mcp](../surfaces/mcp.md)) |
| HTTP GET/POST | `/.well-known/oauth-*`, `/oauth/*` | none (the authorization server's own); `oauth` mode with `--mcp` only, 404 under a forwarded prefix | OAuth sign-in for MCP clients (`src/serve/mcp/oauth/`; see [OAuth for MCP clients](../enablers/access-control.md#oauth-for-mcp-clients)) |
| HTTP GET | `/api/v1/health` | any valid bearer token or dashboard session (`authenticateToken`, `src/serve/admin_auth.ts`) | Health snapshot (`src/serve/health_collector.ts`). Admins get it whole, less workers when denied `read` on `access:worker`; other tokens get it narrowed by `healthSnapshotFor` (`src/serve/health_snapshot_view.ts`) to the runs, schedules and webhooks of workflows and behaviors they may `read`, decided on each resource's resolved name, tags and behavior type (entries that do not resolve are hidden), without run principals or component detail, and with workers only for `read` on `access:worker` |
| SSE | `/api/v1/health/stream?interval=` | any valid bearer token or dashboard session; at most 10 open streams per token, else 429 | The same narrowed snapshot every 1–60 s (default 5 s), resumable via `Last-Event-ID` (`src/serve/health_stream.ts`). The stream is a token session: when its token is revoked, rotated or expires, or its principal loses access, it ends with a `session-ended` event carrying the close code and reason. A change to the principal's collectives or groups ends it with 4004 so the client reconnects under the new access |
| HTTP GET | `/api/v1/cluster/instances`, `/api/v1/serve/config` | admin (`authenticateAdmin`, `src/serve/admin_auth.ts`) | Heartbeat roster, redacted merged options |
| HTTP GET | `/internal/runs?limit=&offset=` | admin; 404 unless `--enable-internal-api` | Full run-tracker history |
| HTTP POST | `/auth/device`, `/auth/device/token` | none (IP burst limit) | OAuth device grant, mode `oauth` only (`src/serve/device_auth_handler.ts`) |
| HTTP | `/auth/dashboard/session` | same-origin browser session (its own guess limit, not the IP burst) | Dashboard session status, manual-token exchange and logout. It sets or clears the host-only `HttpOnly`, `SameSite=Strict` cookie, which holds an opaque control-plane session id and a `Max-Age` running to the session's 30-day end; TLS deployments also set `Secure`. Every serve names it `swamp-dashboard-session` with `Path=/`, except a workspace a serve host runs, which names it for its address path and scopes it there (`src/serve/dashboard_session_cookie.ts`). |
| HTTP POST | `/auth/dashboard/device`, `/auth/dashboard/device/token` | same-origin browser session (IP burst limit) | Browser OAuth device grant. Completion sets the dashboard session cookie and returns no server token; the CLI device-auth JSON contract remains unchanged. |
| HTTP POST | `/auth/sign-in-code/redeem` | none: the code is the credential | A host's root only: a workspace redeems a sign-in code for who it was issued to (`src/serve/sign_in_code_redeem_handler.ts`; see [serve workspaces](../surfaces/serve-workspaces.md#sign-in)) |
| HTTP POST | `/auth/exchange` | none (IP burst limit; refused codes counted per address) | A host's workspace given `--root-address` and a route to it that it trusts (see [serve workspaces](../surfaces/serve-workspaces.md#sign-in)), in mode `token` or `oauth`: trades a root's sign-in code for a server token of its own (`src/serve/auth_exchange_handler.ts`); any other serve answers 404 `exchange_not_offered` |
| HTTP GET | `/auth/info` | none | `{ mode, verificationBaseUri?, exchange? }` so clients pick a login flow; `exchange: true` when `/auth/exchange` is offered |
| HTTP GET | `/ready/workers` | none | Served only while `--min-workers` is set, else 404. It gives `/ready`'s answer first, then 503 `too_few_workers` while fewer workers than the minimum can take a step, else 200 `ready`; the body carries `status` and `instanceId`, never a count. A team follower asks its leader and answers 200, with its own `instanceId`, only when the leader did; any other reply, a failed forward or no answer within 5 s is 503 `too_few_workers`. A probe for monitors and updaters, never for a load balancer (see "Worker readiness") |
| HTTP GET | `/ready`, `/` and `/health` | none | `/ready` is 503 until startup completes (a team follower's included: its copy and commit effects caught up with the leader, with no timeout, see `design/enablers/datastores.md`) and again (`shutting_down`) once shutdown begins; a follower also answers 503 `follower_broken`, with a `reason`, after three local failures in a row to apply the leader's commits (a full disk, a read-model apply error) or once its copy's WAL passes 1 GiB, a team leader answers 503 `lead_lost` from the moment it finds its writer lease gone until it stops (a lost lease starts the leadership check at once, not on the next tick), a leader that cannot commit answers 503 `cannot_commit`, ahead of `shutting_down`, with a `reason` naming only the class of storage failure (full, I/O error, read-only) while it steps down, while failures the leader or the network cause, dropped sockets, staleness and restores never count toward `follower_broken`, since the load balancer drops a node whose `/ready` fails; on a team, a leader whose writer lease the store has not confirmed within its TTL (as after the process was stopped and resumed) answers 503 `lead_unconfirmed` until a renewal confirms it, and a follower that has had no frame from its leader's commit feed for 12 s answers 503 `feed_silent`, with a `reason`, but only once the leader's lease, as its last leadership check read it, is past its lapse plus 1 s, and never while it is taking or holding the lease itself; a frame, a renewal it reads, or leading ends it (see "Load balancer health checks on a team"); a 200 is `{ status: "ready", mode, instanceId }`, where `mode` is the deployment mode (`local`, `durable` or `durable (limited)`), not whether steps run remotely, and `/ready` never counts workers; `/` and `/health` answer 200 `{ status: "ok", version: "1" }`, or `{ status: "draining", version: "1" }` once shutdown begins (still 200, so a liveness probe never ends a drain), in every auth mode and name no schedule, webhook or setting: the dashboard and `/api/v1/health` show those to a caller who may read them (swamp-club#3842) |
| HTTP GET | `/apps/<launch-id>/*` | the launch id; no credential is read | An enabled app's build, sandboxed by its response headers. See [apps](../surfaces/apps.md) |
| HTTP GET | `/dashboard`, `/dashboard/*` | none for assets (the SPA logs in itself) | Static files from `packages/dashboard/dist`, SPA fallback to `index.html`; without the dist, 404 "Dashboard assets not available in this build" |

The CLI checks every reply against a schema from `src/serve/reply_schemas.ts`;
a reply sent in parts has its summary and each part checked.
`integration/server_reply_schema_rules_test.ts` fails on a request that passes
none. A schema requires only what the command or its renderer reads, so an older
serve's reply still passes, and the reply itself is used, not a parsed copy. A
mismatch is `malformed_server_reply`. It is neither retried nor reported as an
unreachable serve, and it says the request may have taken effect unless the
request type is in `READ_REQUEST_TYPES` (`src/cli/remote_run.ts`), which a test
keeps apart from serve's write requests.

`/auth/dashboard/session` does not spend the IP burst, so traffic on other
routes from the same address (a NAT, a proxy without `--trust-proxy`, a page on
another origin) never refuses a session restore and logs dashboards out. It has
its own per-IP limit (`limitDashboardSessionGuesses`): 50 failed guesses a
minute, where a guess is an unknown session cookie (on restore or logout) or a
rejected token exchange, with at most 50 in flight. A restore without a cookie, a known
session from another origin, a successful restore or exchange and a store
error are not guesses, and a success does not clear the count. An authenticated
restore or exchange is limited instead by the failed-attempt limit on its
session or token and by the principal's request rate. The dashboard waits out a
429 on restore and retries at most twice; a restore still refused after that
signs the dashboard out.

Every WebSocket upgrade, even in mode `none`, has its origin checked against the
bind host and `--trusted-hosts` (`validateWebSocketOrigin`). A `--trusted-hosts`
entry is a hostname or `host:port`. A bare hostname admits that host's origin on
any port; a `host:port` entry admits only that exact origin, so a public address
on a port other than 443 is listed as `host:port`, the same form the dashboard
session check needs. The Host check compares hostnames only, so both forms
trust the entry's hostname there. Two rate limits
also apply to every upgrade that presents a token or a dashboard cookie
(`src/serve/rate_limiter.ts`; one that presents neither is refused 401 first):
50 upgrades per IP per minute, and 5 failed auth attempts per minute per token name (per IP if the
token is malformed; checked before authenticating, counted only when it fails,
cleared on success), with at most 200 attempts per token name authenticating at
once. A follower's `not_ready` refusal while it holds authorization is not an
attempt and counts toward neither limit.

A refused token gets one reply whatever the reason, `Unauthorized: invalid
token` (`TOKEN_REFUSED_MESSAGE`), on the upgrade and every HTTP route, so a
caller cannot tell an unknown token name from a known one with a wrong secret,
an expired or a revoked one. The reason goes to serve's log only (never the
presented token text), and refusals are not audited beyond `not_admitted`, so
probing cannot flood the audit log. Timing is not equalised: an unknown name
is refused after the definition lookup (a miss scans every server-token
definition), while a known name with a wrong secret also reads its record and,
unless it matched within the last 60 s, its vault secret; a revoked or expired
record is refused before the vault read. Matching the vault read with a decoy
would let an unauthenticated caller drive vault calls, a cost and rate-limit
risk on a cloud vault, so it is not done. The per-name limit does not cap
probing across names; the 50-per-minute IP burst does. A connection allows at most
`MAX_ACTIVE_REQUESTS` in-flight requests and rejects an already-active id with
`duplicate_id` (`src/serve/connection.ts`).

Each WebSocket request is checked against a zod schema in
`src/serve/connection.ts` before dispatch. zod strips unknown keys, so a
`ServerRequest` payload field with no schema field silently reaches the handler
as `undefined`. A request type with no schema is refused with `invalid_request`.
`src/serve/connection_schema_parity_test.ts` enforces both at compile time and
pins the allowed exceptions: client `groups` on
`access.check`/`access.can-i`, which handlers take from the authenticated
connection.

Anything a token holder sends is parsed as untrusted (swamp-club#3862), so a
refusal costs the same however much they sent. Request, worker-frame,
capability, data-plane and commit-envelope parses go through `parseUntrusted`
(`src/domain/untrusted_parse.ts`), which stops each array, object and union at
its first failing element. A record whose values can fail is a `boundedRecord`
of at most `MAX_UNTRUSTED_RECORD_ENTRIES` (1000) entries, or `MAX_DATA_TAGS`
(10,000) for data tags, because zod records ignore `abortEarly`.
`invalid_request` names at most `MAX_REPORTED_REQUEST_ISSUES` (10) issues.
Serve also sets the process's argument parse policy to `"untrusted"`, so run
arguments and inputs, including webhook-triggered and resumed runs, are
refused at their first failing element. The local CLI and dashboard keep
listing every one. `integration/untrusted_parse_rules_test.ts` holds all of
this in place. The unauthenticated sign-in routes read at most
`MAX_AUTH_BODY_BYTES` (16 KiB), and bulk cancel at most
`MAX_CANCEL_BODY_BYTES` (8 KiB).

Over WebSocket, `cluster.instances` and `serve.config` need `admin` on
`access:*`, like their REST routes.

Deno's `upgradeWebSocket` cannot negotiate `permessage-deflate`, so clients opt
into message-level compression with `?compress=gzip` on the upgrade URL.
`send()` then gzips frames of 16 KiB or more into binary frames. Smaller frames,
clients without the parameter, worker transport frames and audit stream frames
stay text (`src/serve/handlers/shared.ts`). The dashboard and the CLI's
single-request client (`requestServerResponse`) opt in.

Deno's WebSocket receiver closes the socket on any frame of 64 MiB or more, so
`sendSerialized` caps every client frame at `MAX_RPC_FRAME_BYTES` (the worker
control socket's limit), measured after compression. An oversize reply, error
reply or run outcome event (`completed`, `cancelled`, `suspended`) is replaced
by a `frame_too_large` error for that request, and a later reply or `done` frame
for it (and, on a follower, any frame relayed for it) is dropped; an oversize progress event is dropped and its stream goes on. The
socket and its other requests survive. Each refusal logs the frame type,
request id and size, never the payload.

Reads whose replies grow without bound (`HTTP_REQUEST_TYPES` in
`src/serve/protocol.ts`: data, output, history and report reads) are answered
over `POST /api/v1/request` instead (`src/serve/http_request_route.ts`). The
route sits behind the same no-auth host and Origin checks as every `/api`
route, accepts a bearer token or the dashboard session cookie
(`authenticateHttpCaller`) without the per-principal request rate a socket read
never had, caps the body at 64 KiB,
and applies the follower freshness gate. It runs the request through
`handleMessage` against a WebSocket-shaped reply channel, so validation,
authorization, audit and the handler are the socket's own, and streams every
frame as one NDJSON line with no size cap, gzipped when the client accepts it.
A type outside the list (404) and a caller already holding as many replies as
the WebSocket's per-connection request cap (429; the reply goes to the response
writer in chunks of at most 64 KiB, so a slot is held until the TCP peer has
taken all but the transport's fixed buffers or has disconnected, and a
buffering reverse proxy counts as the peer; anonymous callers are counted per
source IP) are refused with `use_websocket`. `requestServerResponse` sends the listed types
there and falls back to the socket on `use_websocket`, on 404 or 405 (a serve
that predates the route, or a proxy that does not pass it), and on any refusal
that is not a serve `{code, message}` body; serve's own refusals map to the
socket path's errors. Run streams stay on the socket under the cap.

`data.query` with `inParts: true` answers its matches in `data.query.part`
frames (`{items}`, cut at about 4 MiB each by `src/serve/data_query_parts.ts`)
before the `data.query` reply, which carries the rest of the result with its
matches emptied and `partItems` beside `data`; no frame on either end then
holds the whole result as one string. Only the CLI's `swamp data query
--server` sends it (`requestServerParts`, which reads the NDJSON body line by
line and keeps the parts of the attempt that answered), and the client refuses
a reply whose parts do not add up to `partItems`. A request without it, which
is every other client, gets the single reply it always did: the dashboard's
app broker drops the key from an app's query, and the published client library
does not carry it. A serve that predates it drops the unknown key and replies
whole, which the CLI reads as before.

`data.query` never waits on a catalog rebuild once the catalog has been
complete: after a runtime-data poll pulls another checkout's writes and
invalidates the catalog, it answers from the rows already stored while one walk
rebuilds it in the background, and other reads, access lookups among them,
still wait (see "Population Strategy" in `design/enablers/data-query.md`).

`data.get` with `inParts: true` does the same for one record's content, which
otherwise crosses the wire as one JSON string escaped a second time: serve
sends the content string in `data.get.part` frames (`{content}`, slices of
about 4 Mi characters cut by `src/serve/data_get_parts.ts`, never between the
halves of a surrogate pair), then the `data.get` reply with `content` emptied
in place and `contentParts` and `contentLength` (UTF-16 code units) beside
`data`. Only `swamp data get --server` sends it; the client joins the parts
back into `content` and refuses a reply whose parts do not match those counts.
The same rules hold as for `data.query`: a request without the key gets the
single reply byte for byte, the app broker drops it, the published client
library's `DataGetPayload` does not carry it, and an older serve drops it and
replies whole. The reassembled content is still one string, so a remote read
reaches what a local one does, no more.

`model.output.data` (`swamp behavior output data --server`) takes the same
opt-in `inParts`. Its value travels as parsed JSON rather than one string, so
serve serializes it to compact JSON text once and sends that text in
`model.output.data.part` frames cut by the same module, then the reply with
`data` emptied in place (`null`) and `dataParts` and `dataLength` beside it; the
CLI joins the parts and parses the value back. The compatibility rules are the
same as for `data.get`: a request without the key gets the single reply byte for
byte, an older serve drops it, and the published client library's
`ModelOutputDataPayload` does not carry it. A value whose compact JSON passes
V8's maximum string length still cannot be sent, as it could not be decoded
locally either.

The dashboard sends the same types there first and falls back to the socket on
the same rules (`packages/dashboard/src/client/http_request.ts`, whose copy of
`HTTP_REQUEST_TYPES` a test pins to core's). It holds no token, only its
session cookie, so the route accepts that cookie when the request's own
`Origin` header matches the origin the session was created from
(`resolveDashboardSessionForOrigin`, the WebSocket upgrade's check, without the
`x-swamp-dashboard-origin` stand-in): a missing or other origin is 403, and
an unknown session 401. Only the unknown session counts toward the IP burst,
since a known session from the wrong origin presented a real cookie, and a
request that presents no credential at all costs no lookup and is not counted. Only a
failed authentication counts toward the token's attempt limit, so a page's
concurrent reads, which share it, are not refused. The dashboard treats the
route's 401 as signed out, as it does a logout in another tab; a permission
denial arrives as an error frame in the reply instead. This
cookie-authenticated POST is safe only because the route runs reads: a test
pins every `HTTP_REQUEST_TYPES` member to `FOLLOWER_READ_REQUESTS`. The datastore
API shares `authenticateHttpCaller` but does not pass the session store, so it
stays bearer-only. The local dashboard reaches the route through the workspace
hub, which forwards `POST /w/<name>/api/v1/request` to the workspace's child
only for a type in `FORWARDED_READS` (others get `use_websocket`), and drops
`content-encoding` from every forwarded reply, whose body `fetch` has already
decoded.

### Actions over HTTP

`POST /api/v1/action` lets an integration act for a person in one short request
rather than a WebSocket per person. Its body is `{type, payload}`, its limit
128 KiB, and it requires `Content-Type: application/json`. It runs each action
through `handleMessage` against the same reply channel as the read route, so
validation, authorization, audit and the handler are the socket's own.

Three things separate it from the read route:

- **Bearer only.** `HttpActionRouteDeps` has no session store, so a browser's
  cookie cannot authenticate it; serve sends no CORS headers, so a page's
  preflight fails too. The workspace hub and local dashboard do not forward it.
- **Only listed types and fields.** `HTTP_ACTION_TYPES` lists
  `workflow.run`, `workflow.resume`, `workflow.history.get`,
  `workflow.approvals`, `workflow.approve`, `workflow.reject` and
  `workflow.signal`. Each has a strict payload (`http_action_request.ts`), so
  `decidedBy`, `lockHolderTokens` and the `skip*` fields are refused rather
  than ignored. The parser builds the frame, so its request id, `suspendedOnly`,
  `exactRun`, `strictGate`, `acceptsPending` and `acceptsReceipt` are serve's.
- **One reply with a real status.** `http_action_reply.ts` pins each outcome to
  a code and status. Refusals carry fixed text and no details, except that a signal refusal keeps the signal route's status, code and receipt, and a resume of a run still waiting at an approval gate (`awaiting_approval`) names that gate's `job` and `step`, which `run` on the workflow already shows; the audit log
  keeps the detail. The route logs every refusal it answers (type, status, code,
  request id and principal, never the message), at debug for codes a caller
  retries.

| Status | Code |
|---|---|
| 400 | `invalid_request` |
| 405 | `method_not_allowed` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found`, `type_not_allowed` |
| 409 | `already_decided`, `gate_reopened`, `gate_closed`, `gate_not_open`, `ambiguous_gate`, `busy`, `idempotency_conflict`, `run_not_suspended`, `run_not_resumable`, `awaiting_approval` |
| 413, 415 | `payload_too_large`, `unsupported_media_type` |
| 429 | `rate_limited`, `too_many_runs` |
| 500 | `action_failed`, `outcome_unknown`, `run_not_started` |
| 503 | `still_working`, `not_leader`, `leader_upgrade_required`, `outcome_unknown`, `audit_unavailable`, `access_unavailable`, `shutting_down`, `runs_unavailable` |

A caller with no grant learns nothing about a run: status and signal answer a
refusal as `not_found` with the same body as a missing run, and approve, reject,
start and resume decide on the workflow before reading any run, so a run named
in the request makes no difference. A restricted-command refusal reads as
`not_found` on status and signal for the same reason. Status takes a full run id
only and reads that one run: a miss never scans history or falls back to a
workflow, and no outputs are read.

A decision refused by a grant conditional on the run gets `forbidden` whatever the
gate's state: the route reads a stored gate only to choose a refusal code, and
decides the condition on that record first. The caller can still tell a missing
run from a refused one, since no record exists to decide on. The WebSocket keeps
its existing text. `run_active` is not final: a decision on a gate of a run that is
walking again gets a retryable `busy`.

A decision on a run another operation holds gets `busy` unless the stored gate
already answers as a retry would, whatever the holder does
(`gateStateSettled` in `src/domain/workflows/gate_state.ts`): `already_decided`,
`ambiguous_gate`, a nested wait's `gate_not_open` and an expired gate's
`gate_closed` always, and `not_found` or `gate_closed` once the run is no longer
walking, since a walking run can still add a step or open one. An open gate, a
walking run and a step not reached yet stay `busy`.

**Starting and resuming** answer 202 at the run's own `started` event, which comes
after the record is saved, so status can read it at once. Input validation and
evaluation come first, so there is no fixed time to that reply. Closing the reply
channel then detaches the listener as `workflow run --detach` does: the run has
its own controller, so nothing follows the caller. The audit event is written at
that point, where an attached WebSocket client's comes at the run's end. A request
waits at most 30 seconds, then gets a retryable `still_working` while its work
carries on. Decisions and signals never observe a disconnect, so a saved decision
always reaches its auto-resume; the two reads stop.

**A repeated start** needs `idempotencyKey`, scoped to the person, client and
workflow. A hash of those and a salted fingerprint of the supplied inputs and
runtime tags sit on
the run's record (`RunStartKey`), and the lookup hash in the run index. A retry
gets the first run's id with `replayed: true`, audited as a replayed start, after
authorization runs again; other inputs or tags get `idempotency_conflict`. A process-local
claim covers the moment before the record can be read. A run that fails before
`started` clears its key, so a retry starts afresh. A crash, or a failed save of
that failure, can leave the key on a run that never began: a retry then reads
that run, whose status shows what happened. This holds on one node or a
team's leader. On several instances sharing a remote datastore a retry reaching
another instance starts a second run, and a start not yet committed when leadership
moves has the same gap, and so does an older binary rewriting the run index, which drops
the lookup. The inputs fingerprint is salted and slow, which raises the price of guessing a
low-entropy input from a run's record without ruling it out.

**A repeated decision** records nothing: the `waiting_approval` check on the re-read
under the run's reservation is what allows a write (`approve.ts`, `reject.ts`), and
followers forward decisions, so all of them meet on the leader. `details.gateState`
says why a decision was refused (`gate_state.ts`); it is read only after the grant
decision, and refusal codes on the socket and CLI do not change. Two more checks
protect a decision. `strictGate` refuses a step name more than one job uses unless
`jobName` picks one, since step names are unique only within a job. `suspendedAt`
names one attempt of a gate, so a decision for an attempt that a `resume --from` has
since re-opened is refused with `gate_reopened`. The route requires `suspendedAt`.
On the socket and CLI it is optional, so older clients keep working and a caller
sending none decides whatever waits. The dashboard sends it from the row on screen,
the CLI takes `--suspended-at` and first checks for the `gate-attempt` capability,
since an older serve would drop the field. The check asks the leader: a follower
forwards a `server.version` that sets `leader`, and answers its own otherwise. With
no job named, the time picks the gate of a step name that several jobs use.

**A repeated resume** is limited to a suspended run (`suspendedOnly`), so a retry
cannot re-run a failed run's steps. An approved run needs `--auto-resume` (and
`autoResume: true` when the workflow has inputs) or a `workflow.resume` to continue;
the approve reply's `autoResumed` says which.

**On a follower** the route authenticates, then forwards a write with the bytes it
read, using the caller's own credentials, so the leader records the same principal
and client. A forwarded success waits for this node's copy, for at most 2 seconds on a
start. A status miss asks the leader once, covering a start through another node; a
stale follower refuses other reads with a retryable 503. An older leader's plain-text
404 becomes `leader_upgrade_required`. A serve too old for the route answers plain-text
`Not found`; `server.version` advertises `http-actions` on one that has it.

**Rate limits.** A person's allowance is spent only after authentication, per node and
shared with their other traffic, so bad tokens cannot use it up. A request with no
credential costs no lookup and is not counted. Failed credentials count per token name
and address, so someone who knows a token's name locks out only themselves, and toward
the address's burst limit; unlike the signal route, successful requests are not counted
per address, since one app sends many people's calls from one address.

`workflow.search` and `workflow.run.search` take `offset` and `limit` and return
`total` beside `data`. Paging is applied after the per-workflow authorization
filter, so
`total` counts only what the principal may read. `workflow.run.search` defaults
to limit 500; `workflow.search` has none, because the CLI's interactive picker
needs the full list. `workflow.search` filters by `query` before the
authorization filter and paging (case-insensitive on name, id and description,
`filterWorkflowSearchItems`), so `total` counts matches; the CLI's picker asks
with no query and filters as the user types. `workflow.run.search` also filters, before paging, by
`until` (exclusive), `workflows` (exact names) and `triggerSource`; `since` and
`until` take a duration back from now or an ISO time. `statuses` and
`triggerSources` take several values and keep runs matching any of them
(ignoring case; an empty list filters nothing); beside `status` or
`triggerSource`, both filters must hold.

`model.usage.summary` counts method runs instead of listing them, over the same
`since` and `until` as `model.output.search` (a duration back from now or an ISO
time): totals, and one row per definition id and type with its executions, failed
count, last start, methods most recent first and newest outputs (`recentLimit`,
default 20, clamped to 0..100). It reads the same outputs as the search and has
no cap. Outputs are tallied per model and method, then each of those is
authorized once by the search's rule, so a methods-scoped or tag-conditioned
grant shapes the counts, and an unreadable method never reaches them. Workflow
links in the newest outputs are redacted as the search redacts them. Outputs of
an id with no definition under any type count in the totals but get no row, so
history holding many deleted definitions does not grow the reply; outputs recorded
under a type the definition no longer has keep a row.

`execution.search` lists workflow runs and **direct runs** together: behavior
runs started on the behavior itself (`triggeredBy: manual`), not as a workflow
step or from another behavior's method. `kinds` (`workflow`, `behavior`) narrows
it to one. It takes `since` and `until` as above, `query` (contained in the
name, id or status, or a behavior's type or method, ignoring case), `statuses`,
`offset` and `limit` (0 to 100, default 25), and answers one page newest first
with `total` and, over the whole window whatever `statuses` asks for, `totals`
by status and with `timeline` hourly UTC buckets. `workflows` and
`triggerSources` name what only a workflow run has, so either leaves behavior
runs out. Each kind is authorized as its own listing is, before anything is
counted, so read on either kind is enough to ask. A behavior run carries no
error text, and apps and MCP cannot send the request.

Direct runs come from memory: see the direct run index in
[output summary index](../enablers/output-summary-index.md). They are first
read newest first, so a recent window is whole long before all history is. While
the asked window is not, the reply says `behaviorRuns: loading` and its counts
are low; `refreshing` means the window is whole but a change may be missing. A direct run is recorded only
when it ends; the health snapshot's `method-run` rows are the live ones, under
the same run id. Lifecycle timer and trigger firings are recorded as `manual`,
so they are listed too.

`workflow.run.summary` counts runs instead of listing them: totals, per-workflow
counts with each workflow's newest runs (`recentLimit`, default 20, clamped to
0..100) and, with `timeline`, hourly UTC buckets. It takes the same `since`,
`until`, `workflows`, `triggerSource` and `triggerSources` filters. The counts
are taken after the per-workflow read filter
(`src/libswamp/workflows/run_search.ts` gets it as `isReadable`, asked once per
recorded workflow id and name), so an unreadable workflow never reaches totals
or the timeline.

Both list workflows through their kept listings and read each workflow's run
index snapshot, which serve keeps in memory and checks with two stats on each
read. The filters, the read filter, `offset`
and `limit` are applied while selecting from the snapshots, and search items
are built for the page only, so a request costs the runs it matches rather than
the whole run history. Once serve is listening, it reads every workflow's
snapshot in the background, so the dashboard's first requests find the cache
warm (swamp-club#3443; see
[workflows](workflows.md#run-index-and-run-search)). `failed` includes interrupted runs and `running` pending ones; a
status in no bucket counts in `runs` only.

### Data changes

`data.subscribe` pushes the data changes a caller may read: each as the
behavior's name and type, the item's name and version, and whether it was
saved, deleted or renamed, never its content (`src/serve/data_change_feed.ts`).
It is a view of the v3 commit feed, run by the same loop as `commits.subscribe`
(`followCommitFeed`), so it shares its cursor, heartbeat, lag, compaction and
stale-follower endings. Every change is checked as `data.query` checks its
item's behavior, and control-plane data never shows. Any instance answers from
its own copy of the log, so a change made through any node reaches a
subscriber on every node, and a subscriber that loses its connection resumes
from its cursor on whichever node it reaches next. A serve without a v3 log
answers `data_feed_unavailable`, and the caller polls.

## Identity and access

Serve has three auth modes (`src/domain/access/serve_auth_config.ts`). The
mode in force is reported as `authMode` on the `--json` listening line
(`src/serve/listening_line.ts`), which a serve host reads to refuse a child in
`none` ([serve workspaces](../surfaces/serve-workspaces.md)):

- `none`: no principal; every request is anonymous. Deprecated and loopback
  only. `--restricted-*` options are ignored with a warning. Its `/api/v1/`
  and `/internal/` APIs reject a browser Origin outside the loopback or
  configured trusted-host authorities, and check Host on every request to
  prevent DNS rebinding.
  A no-auth server behind a reverse proxy lists its public authority in
  `--trusted-hosts`. Native clients without an Origin remain supported. Signal
  and cancel HTTP requests must declare `Content-Type: application/json`; this
  makes them non-simple browser requests, so a cross-origin browser must pass
  the same origin check before sending one.
- `token`: clients present `<name>.<secret>`. `--admins` is required, and each
  entry must parse as `user:<id>`, `group:<name>` or `idp-group:<name>`. An
  `idp-group:` admin is accepted with a warning from serve and
  `serve check-config`: token-mode tokens carry IdP groups only on a hosted
  workspace whose root signs users in with OAuth, so serve stays silent where it
  offers the sign-in exchange and check-config, which cannot see a root address,
  always warns.
- `oauth`: clients log in through the swamp-club device grant. Requires
  `--admins` and at least one of `--allowed-collectives` / `--allowed-users`
  (otherwise "any swamp-club user can connect"). At startup a username the
  provider does not know is skipped with an ERROR log rather than stopping
  serve. `swamp serve check-config` finds such names before a deploy, and
  reports `restricted-commands` entries that are not server commands and
  `restricted-model-types` entries that name no type; it does not load the
  behavior registry, so it checks a bare type (no leading `@`) against the
  built-in types only and warns about any other, including a bare extension
  type, which should be written with its `@`. serve checks bare types against
  every registered type at startup. It also reads the grant files serve reads
  (`grants/`, `--grants-file`, `--grants-dir`) through the loader startup
  uses: a file startup would refuse fails the check (in OAuth mode it looks
  every grant-file `username:` up afresh; outside it a `username:` subject
  fails), while a grant type spelling that
  matches no type as written, or an external source absent where the check
  runs, is a warning. Stored grants are in the datastore, which it never
  reads; serve reports their spellings at startup. See
  "Username resolution" in
  [remote execution](../enablers/remote-execution.md).

Grant, group, token, worker and lease records are stored as behavior data but
owned by the `access` kind: every request that reaches one needs `admin` on
`access:swamp/<type>`, and a `data:*` or `model:*` grant never does. See
"Control-plane records" in
[access control](../enablers/access-control.md#control-plane-records).

**Operator gate.** In `token` and `oauth` mode the serve process must itself be
logged in to swamp-club with the `serve:*` scope (`requireAuthenticated` /
`requireScope` in `src/cli/commands/serve.ts`). `swamp serve daemon enable`
applies the same gate, keyed on the auth mode the daemon will resolve
(including one set in `serve.yaml`). OAuth mode also reads the collective
API key to register the instance with the provider and resolve admin
usernames. Every process registers under its own `instanceId` and names it in
the heartbeat it sends every 20 minutes; a collective key registers under its
own collective (see **Club heartbeat** below); a heartbeat answered 404
registers again, once per beat
(`src/serve/club_heartbeat_service.ts`). Registration and heartbeat carry the
integrations the serve hosts as `integrations: [{ id, state, createdAt,
revokedAt? }]`: the whole list each time, `[]` for none, and left out until
the integration directory has read every record. A change to that list sends
one extra heartbeat at once, so a revoke reaches swamp-club before the next
timed beat (`src/serve/club_integration_report.ts`). This is the functional
channel,
sent whatever the telemetry opt-outs say, so it carries no names, ceilings or
members. A serve that does not register (no OAuth, no client id, no key, or a
personal key with no allowed collective) logs why and reports nothing. The key
comes from
`--club-api-key-file`, then `SWAMP_API_KEY_FILE`, then `SWAMP_API_KEY`
(`src/infrastructure/persistence/api_key_source.ts`). Setting both env vars is
an error. The flag is read from argv before Cliffy parses, so the operator
gate, telemetry and extension pulls use the same key as the OAuth calls.

**Tokens.** A token is split on the first `.`; the name resolves a
`swamp/server-token` lifecycle resource and its vault secret. Serve applies the
same pure lifecycle and timing-safe credential check as explicit `redeem`, but
ingress auth is read-only: no `lastUsedAt` write and no behavior run
(`src/serve/token_auth.ts`). Explicit `redeem` stays a behavior action and still
updates usage.

A name can have more than one definition, which older versions could leave
behind, and the one a name lookup returns may have no record. So the token
commands do not take the first definition as the answer
(`chooseServerTokenHolder`, `src/domain/access/server_token_holders.ts`, fed by
`src/libswamp/access/token_holders.ts`). Each record is `current` when login
with its name reaches it, `shadowed` when login reaches another definition, or
`orphaned` when its definition is gone. A name means its one live record; two
live records are refused with their ids; with none live it means the current
one. A definition id always means that definition, and the run is addressed by
id. The current record is read from the data repository, not the catalog, so a
stale catalog cannot make a working token irrevocable.

- `revoke` ends every session of the name when it revoked the current record,
  and only the sessions of that mint when it revoked a shadowed one.
- `rotate` refuses a shadowed token: the secret is stored under the name, so it
  would replace the one the current token uses.
- `mint` refuses while a shadowed record of the name is live. Running the `mint`
  method directly skips this check.
- `reveal` reads the current record.
- `list` shows `resolution` and `definitionId`, for the repository's own
  namespace only.

Secrets live in the encrypted control-plane vault (`ControlPlaneVaultProvider`,
`src/domain/vaults/control_plane_vault_provider.ts`), not the user's vault, so
they replicate with the control-plane store and can be deleted immediately. At
boot, right after that vault registers, `checkTokenHealth` reports secrets that
no longer decrypt, and `sweepTokenConsistency` reports token records missing
their secret and secrets or data with no definition. Neither deletes anything
(`src/serve/boot_reconciliation.ts`). The CLI token commands (`access token
mint`, `rotate` and `reveal`, and `worker token create`) register the same vault
through `initializeControlPlaneVault`
(`src/domain/vaults/control_plane_vault_init.ts`). Like serve, they stop with
the initialization error if it fails; they never fall back to a user vault.

A token's record and its secret sit in two stores with no shared transaction:
the secret is written straight to the control-plane store, the record to the
local cache and pushed later. Two things keep one mint's record from being used
with another mint's secret (swamp-club#2482):

- **The name lock.** Mint, rotate, revoke and the secret migration each hold a
  datastore lock keyed by token name (`createServerTokenLock`,
  `src/infrastructure/persistence/server_token_lock.ts`) across their pull,
  their writes and their push. It is keyed by name, not behavior id, so it
  covers a first mint, which has no definition yet. A writer takes it before any
  per-behavior lock. In serve it is taken at the dispatch site, around the sync
  gate (`withServerTokenWriteLock`, `src/serve/handlers/access_handlers.ts`), so
  a replica never waits on it while holding the gate, and only for a caller the
  handler will authorize. A caller may name the token by definition id; the lock
  is taken on the name it resolves to (`serverTokenLockName`). A lock that times
  out is the client error `lock_timeout`, retryable like serve's other lock
  timeouts, with a message naming the token; one that cannot be taken at all is
  `access_token_lock_failed`. The secret migration re-reads each record under
  the lock and skips one that changed since it was listed, so it cannot restore
  a rotated token's old secret.
- **The secret fingerprint.** The record stores `secretFingerprint`, the
  SHA-256 of the secret it was minted with. Authentication, `redeem` and
  `access token reveal` check the vault secret against it
  (`verifyServerTokenSecret`). A mismatch fails closed, with the rejection
  reason `mispaired-secret` in the log, and `rotate` repairs it by writing a
  new pair. Records minted before the field existed carry no fingerprint and
  skip the check until they are rotated or re-minted; no migration adds one,
  since hashing the current secret would bless a pairing that may already be
  wrong.
  The boot consistency sweep reports a token whose record and secret do not
  pair as `mispaired-secret`, comparing only a record that names the
  `_token-secrets` copy. Session revalidation reads the vault only for a token
  whose record names another mint than an open session. A record that pairs
  with the vault secret is a rotation, and the session closes as `rotated`,
  whatever the mint times say, so a rotation made on a host whose clock is
  behind still closes old sessions. A record that does not pair is a stale copy
  (a rotation writes the secret before the record). A session whose mint is
  newer than that copy stays open, with a warning naming the token, for at most
  ten minutes (`STALE_COPY_KEEP_MS`), and then closes as `rotated`; an older
  session closes at once. A record with no fingerprint, or a secret that cannot
  be read, closes the session as before.
- **A writer that lost the lock.** The name lock can be lost by a writer frozen
  past its lifetime while another rotates. `mint` and `rotate` therefore read
  the secret back after writing it, and stop with
  `ServerTokenConcurrentChangeError`, before writing the record, when the vault
  answers with another writer's secret. A read that fails judges nothing and the
  record is written, since stopping then would strand the secret just written.
  A token whose pair already disagrees still rotates: rotation is its repair.
- **A cache left with another mint's record.** Two writers can still publish
  the same version of `token-main`, and the cache that published first never
  downloads the other's, so its record disagrees with the secret every other
  serve agrees on. On an extension datastore, authentication that finds the
  record and the vault secret from different mints, and the boot consistency
  sweep, fetch the datastore's latest record (`serverTokenRecordRefreshOver`)
  and take it in place of the cache's copy, byte for byte, only when it pairs
  with the secret; authentication then retries once. The fetch and the pairing
  check take no sync gate; only an adoption takes the exclusive gate, and reads
  the marker again under it so a pull that landed meanwhile is never undone.
  Concurrent refreshes for one token and secret share one fetch, and a refusal
  is reused for `REFRESH_RETRY_MS` (30 s), so a client retrying against a token
  whose datastore record does not pair either makes no further fetches. A v3
  datastore has one writer and never needs it.
- **Reveal through serve.** `access.token.reveal` runs the same reveal as the
  local command on serve, for a caller with `admin` on `access:*`. A follower
  forwards it to the leader, which has applied every mint and rotate, and it is
  audited as a secrets action (it is in the `secret-access` report). The
  plaintext is registered with the log redactor until the reply is sent. It
  refuses a login token (`oauthIdentity` set, or an `oauth-` name of eight hex
  characters from before the marker) with `token_not_revealable`: an admin may
  revoke a member's login, never hold it. The local reveal is unchanged.

The token GC takes the name lock too, around each token it collects (see
below). One writer does not. The OAuth login mint names each token
`oauth-<random>`, so it only shares a name with another mint by chance; it
records the fingerprint, so a collision fails closed. A binary from before the
lock takes neither precaution, and drops the fingerprint from a record it
rewrites.

Serve garbage-collects server tokens in every auth mode
(`ServerTokenGcService`, `src/serve/server_token_gc_service.ts`, wired by
`src/serve/server_token_gc_deps.ts`). The first sweep runs just after boot,
after token secret migration in OAuth mode (the only mode that migrates), then
one runs every `--token-gc-interval`. A sweep deletes revoked tokens at once,
and expired tokens once `--token-gc-grace-period` has passed since `expiresAt`,
so both drop out of `access token list`.

A sweep stops after `MAX_TOKENS_PER_SWEEP` (100) tokens that it collected or
failed to collect; a token skipped on re-read does not count. Each collection
holds the sync gate for a push, so without the cap the first sweep after an
upgrade, which finds every revoked or expired token ever minted, would hold
the gate for a long time. A larger backlog drains over later sweeps. Tokens
that failed in the last sweep are tried after the others, so a block of tokens
that keep failing cannot use up the cap (swamp-club#2535).

Each token is collected as one unit holding the token's name lock and, inside
it, the sync gate exclusively. The lock is taken first, as the token handlers
take it, so the GC never waits on it while holding the gate; a lock it cannot
take fails the collection, and the token is retried next sweep. Inside the
unit the GC first pulls, when serve has a remote datastore, as the token
handlers do before they write; a failed pull fails the collection. It then
re-reads the token's `token-main` and skips the token if it is gone or no
longer eligible. Then:

1. It deletes the secret. A failure keeps the token for the next sweep, so a
   stale copy of the records, such as an HA peer's local cache, can never
   authenticate.
2. It deletes the OAuth access token, best effort.
3. It deletes the definition, data and outputs through `modelDelete`, and
   pushes the deletes. The workflow reference check is skipped, since it
   matches by name and a server-token definition is never a step's behavior.

The secret key is always `server-token-<name>`, never the key the persisted
record names, so a tampered record cannot make serve delete an unrelated
secret.

That key is shared by every definition that has carried the name. So when a
record outlives its definition, and the name now belongs to another definition
or to none, the GC deletes only that record's data and leaves the secret.

The GC looks up the definition that owns the name through the shared
definition repository, the one authentication reads through, so the two
always agree. It searches `models/` first, then `.swamp/auto-definitions/`, so
a server-token definition the boot migration left in `models/` is collected
rather than treated as an orphan.

For a token minted before swamp-club#1511, the GC also deletes the canonical
key from the vault the record names, but only when that vault supports deletes
and its listing holds the key. Anyone who can write the datastore can change
the recorded vault, so a vault that does not hold the key is never touched.
When the listing fails, the GC leaves that vault alone, logs the vault and key
so an operator can remove it, and still collects the token: with its records
and `_token-secrets` copy gone, the leftover secret cannot authenticate, and a
vault whose credentials allow deletes but not listing would otherwise keep the
token forever. A failed delete still keeps the token for the next sweep. Each
such vault is listed at most once per sweep; a failed listing is not cached. The
`_token-secrets` deletes do not match error messages: the control-plane
store's delete of a missing key is a no-op, so any error is a real failure.

Every replica sweeps on its own, and a token another replica already deleted
is skipped.

The re-read protects against token writes because the GC holds the same name
lock as the writers. Mint, rotate and revoke, in serve and in the CLI, hold it
across their writes, so a write lands either before the re-read or after the
unit, with or without a remote datastore (swamp-club#2534). Serve only creates
the sync gate with a remote datastore, so the lock, not the gate, is what
serialises them. The OAuth login mint holds the gate but not the lock; its
random names make a clash with a collected token a chance collision. With a
datastore declaring `pathScopedPush` it holds the gate shared, ahead of queued
waiters, and pushes only its token's paths (see the sync gate in
`design/enablers/datastores.md`).

A device code is redeemed at most once per serve and sign-in route
(`device_token_redemptions.ts`): a poll that arrives while a redemption runs
joins it, and one within 30 seconds of a grant gets the same token, keyed by
the route and a hash of the code, so a grant is never replayed to another
route. Each request that shares a grant or a refusal is audited from its own
address; an expired or denied device code is audited once.

Across replicas the lock is the datastore's distributed lock, so it orders
the GC after another replica's re-mint or rotation of the same name, and the
pull before the re-read brings that write into the local copy the GC reads.

The lock and the pull have a cost. With a remote datastore each collection
takes a distributed lock and pulls, on top of its push, and holds the gate for
the pull. A token whose lock another writer holds can make a sweep wait up to
the lock timeout (`SWAMP_LOCK_TIMEOUT_MS`, 60 s by default), without holding
the gate. `MAX_TOKENS_PER_SWEEP` caps the collections that succeed or fail,
and a lock timeout is a failure. A token skipped on re-read still costs a lock
and a pull but does not count toward the cap, so skips are bounded only by the
number of tokens the sweep listed as eligible.

**Server token secrets.** Serves before swamp-club#1511 stored each server
token's secret, and an OAuth login's `oauth-access-token-<name>`, in a user
vault (the default, else the first) and named that vault on the token record.
On an OAuth-mode start, and from `access token mint` and `rotate`, each such
token is migrated under its name lock (`src/serve/token_secret_migration.ts`):
its secret is read, its vault is listed, and an access token the listing holds
is read too. Both are written to `_token-secrets`, the record is repointed, and
the user-vault copies are deleted when the vault supports deletes. A secret
that cannot be read skips the token. A listing that fails, or a listed access
token that fails to copy, fails the token before the record is repointed, and
the next run retries. Only a key the listing lacks counts as absent: repointing
a token whose access token stayed behind would hide it from the collective
refresh, which reads only `_token-secrets` for such a record, so the token
would never be refreshed or revoked on a userinfo 401 (swamp-club#3136).

Earlier builds repointed in that case. So once per repo, serve lists the
default user vault and copies the access token of each active record that
names `_token-secrets` but lacks it there, under the token's name lock.
`_token-secrets` is listed too, so a key there that fails to read is not
overwritten. Token names come from the records, not from the vault's keys.
When the listing succeeds and every key moves, serve records
`oauth-access-tokens-recovered` in `_token-secrets` and never lists the vault
for this again; otherwise the next start retries. A start with no such record
records the marker without listing. The recovery trusts the user vault's value
as the migration does, searches only the default user vault (else the first
user vault), and does not repair a token an older binary sharing the datastore
half-migrates after the marker exists.

**OAuth bootstrap secrets.** Older serves stored `oauth-client-id`,
`oauth-client-secret`, `oauth-bootstrap-access-token` and
`oauth-resolved-admins` in the default user vault. On start, serve lists that
vault once, moves any of the four that `_token-secrets` lacks, and deletes them
from the user vault when it supports deletes. With `--keep-oauth-client-in-vault`
(off by default) it leaves `oauth-client-id` and `oauth-client-secret` there, so
a vault seeded with them, such as AWS Secrets Manager, serves an instance
recreated with an empty datastore; the cost is that anything able to read that
vault can read the client secret. The documented route for that case is
`--oauth-client-id` with a supplied secret. Rotating `oauth-client-secret` in
the user vault has no effect while the datastore persists: `_token-secrets`
keeps the copy it took first, the migration only copies keys it lacks, and once
the marker is written the user vault is never read again, so OAuth fails at
token exchange once the old secret stops working; that route is also how to
rotate. A start with a supplied secret skips
this migration and credential resolution's user-vault fallback: it does not
list, read, move or delete these keys in the user vault and writes no marker,
because names like these in a vault shared across instances may be another
instance's, and with no marker to close the fallback, write access to that vault
would choose admins on every start. It resolves admins afresh instead, which
needs a collective key or a device grant if `_token-secrets` has no cached map.
The first start without a supplied secret still moves only the keys
`_token-secrets` lacks. An `oauth-resolved-admins` cached by a supplied start
stays in use, so a flat copy stays in the user vault: serve cannot tell whose it
is, so it does not delete it. This instance does not read it again, but an
instance with no supplied secret on an empty datastore can adopt it, so an
operator sharing that vault deletes it by hand. `--keep-oauth-client-in-vault`
has no effect on a start with a supplied secret. When the listing succeeds and
every key moves, serve records `oauth-secrets-migrated` in `_token-secrets`, and
the migration never touches the user vault again. A key that is legitimately
absent, such as the bootstrap access token after an API-key registration,
therefore costs the migration nothing after the first start. Credential
resolution, which runs before the migration, falls back to the user vault for a
key `_token-secrets` lacks only while the marker is unset; once it exists, such
a key is absent and the user vault is not read (swamp-club#3127). Resolution
asks for the bootstrap access token only while `oauth-resolved-admins` is unset.
A user vault that
cannot be listed, or a key that fails to move, leaves the marker unset and the
next start retries. Once the marker exists, an `oauth-*` item added to the user
vault is neither moved nor deleted (swamp-club#2471).

**Token secrets key.** By default the AES-256-GCM key that encrypts
`_token-secrets` is generated on first use and stored beside the ciphertext, at
`token-secrets/encryption-key` in the same control-plane store. With a remote
control plane that means read access to the datastore decrypts every token
secret: the encryption adds nothing beyond the bucket's own access control.
Operators opt in to a key held elsewhere with a `serve.yaml` block:

```yaml
token-secrets:
  vault: prod-secrets # any user vault except _token-secrets
  key: swamp-token-secrets-key
```

The operator generates the key (32 bytes, hex or base64, e.g.
`openssl rand -base64 32`) and stores it in that vault. Swamp never generates
it or writes it to the datastore; keys with the same value in every byte are
rejected. The rules (`src/domain/vaults/token_secrets_key.ts`,
`ControlPlaneVaultProvider`):

- The key comes only from local `serve.yaml`: serve's `--config` file, and
  `.swamp/serve.yaml` for the local token commands. It is read once at startup;
  changing it needs a restart. `swamp serve check-config` reads it and reports
  whether it is usable, without printing it; it does not compare it with the
  fingerprint of a control plane already moved to an external key, which serve
  checks at startup.
- The vault must keep its storage outside the datastore. `local_encryption`
  keeps its key in the always-local `.swamp/secrets/`, so it works on one host;
  in HA every instance, and every host that runs `access token` commands
  locally, needs the same key, which fits a shared external vault.
- Serve refuses to start (and the token commands fail) if the vault or secret is
  missing, the value is not a usable key, or it is not the key the control plane
  was moved to.
- The first opted-in serve start re-encrypts every entry under
  `token-secrets/values/` with the external key. Only then does it overwrite
  `encryption-key` with a marker: the vault reference and an HMAC fingerprint of
  the key, which decrypts nothing. A crash before that leaves the old key in
  place, and the next start resumes. Entries neither key decrypts are left as
  they are and logged by name. The token commands never migrate (the provider's
  `migrate: false`): they refuse until serve has, because migrating from a CLI
  process would change the key under running instances that still hold the old
  one.
- Serve migrates whenever it finds a co-located key, so restoring a backup of
  `_control/token-secrets/` from before the move makes the next start migrate
  again from that backup. The same applies to anyone with datastore write
  access, who could plant a key and ciphertext of their choosing: the external
  key protects against datastore read access, not write access.
- The marker is not a valid AES key, so a swamp release without this support
  refuses to start rather than generating a new co-located key. A process with
  no `token-secrets` block also refuses, naming the vault and key recorded in
  the marker, but never reads the key from that reference: the marker is
  datastore content and must not choose the key source. There is no way back to
  a co-located key.
- Restart every instance with the block together. An instance still on the old
  key while another migrates can write a secret neither key opens. Opted-in
  instances may migrate at the same time: each re-reads an entry just before
  writing it back and skips it if a peer changed or deleted it since (a
  rotation after the peer finished, say). The store has no compare-and-swap,
  so a change inside that one round-trip can still be overwritten.
- The token commands read `.swamp/serve.yaml` only for this block. A file that
  cannot be read or parsed is skipped with a warning, so the default path keeps
  working; a control plane already moved to an external key still refuses.
- Moving to the external key cannot reach copies made before the move: datastore
  backups, noncurrent object versions on a versioned bucket, and root-level
  `_control/token-secrets/` left by the namespace migration (see High
  availability) still hold the old key. Serve logs a warning for the first two
  after migrating, and an error on every namespaced start while a co-located key
  remains at the root. Rotate tokens minted before the move and delete those
  copies.

**Grants.** Each request is authorized against an in-memory `PolicySnapshot`
built from grant and group data (`src/domain/access/policy_snapshot_loader.ts`).
An `AccessDataPoller` reloads the snapshot when another process changed
`data/swamp/grant` or `data/swamp/group`, checking every
`--datastore-poll-interval` (default 30 s)
(`src/serve/access_data_poller.ts`). With a remote datastore it pulls them; on
a v2 filesystem datastore it fingerprints the shared directories and ignores
the instance's own writes (swamp-club#3371). In OAuth mode, a `CollectiveRefreshService`
re-fetches each logged-in user's collectives from the provider every
`--group-refresh-interval` (`src/serve/collective_refresh_service.ts`), and the
next session revalidation pass closes connections whose admission lapsed. It applies a userinfo answer only
when its subject matches the token's principal, and otherwise keeps the token's
snapshot and logs a warning, so whoever can write a stored access token cannot
choose whose collectives a token gets. A token is refreshed only when an
OAuth login stored an access token for it. The lookup reads `_token-secrets`,
and reads a user vault only for a token whose record still names one, so a
manually minted or worker server token costs no user-vault read
(`src/serve/oauth_access_token_lookup.ts`). A manually minted token is never
refreshed itself. It borrows its member's memberships from their sign-ins
instead (see "Minted tokens borrow memberships" in
[enablers/access-control.md](../enablers/access-control.md)), and the refresh
updates only the sessions of the login it read. The token secret migration keeps
a record naming `_token-secrets` only once its access token is there (see
**Server token secrets** above). See
[enablers/access-control.md](../enablers/access-control.md) for principals,
grants, subjects and the `can-i` request.

## Named profiles

A profile names a server and the settings that go with it, so a user with
several servers picks one instead of exporting a set of variables. Profiles
live in `profiles.yaml` in the swamp config directory and are chosen with
`--profile` or `SWAMP_PROFILE`. The file holds paths to secrets, never secrets;
stored sign-ins stay in `servers.json`, keyed by address.

Profiles may share settings through YAML aliases and merge keys. Swamp reads such
a file and never edits it: `profile set` and `profile rm` refuse, since a change
to shared settings would move every profile that shares them.

An edit is written only when the file then reads back as what was checked, with
every other profile unchanged. `profile set` stores a relative path in full,
from the folder it ran in, and keeps a leading `~` as typed. A relative path
typed into the file by hand starts at the config directory.

```yaml
profiles:
  staging:
    description: Shared staging server
    server: wss://staging.example.com:9090
    logLevel: debug
  prod:
    server: wss://prod.example.com:9090
    tokenFile: ~/.secrets/swamp-prod
    caCert: ~/certs/example.pem
    extraHeadersFile: ~/.secrets/tunnel-headers
    timeoutMs: 60000
    telemetry: disabled
    telemetryEndpoint: https://telemetry.example.com
    explicitOnly: true
```

### Order of precedence

Every setting takes the first value found in this order:

| Rank | Source                                                                     |
| ---- | -------------------------------------------------------------------------- |
| 1    | the command's own flag (`--server`, `--token`, `--ca-cert`, `--log-level`) |
| 2    | the profile named by `--profile`                                           |
| 3    | the setting's own `SWAMP_*` variable                                       |
| 4    | the profile named by `SWAMP_PROFILE`                                       |
| 5    | `.swamp.yaml`                                                              |
| 6    | the default; for a token, the stored sign-in                               |

For the address, rank 3 is `SWAMP_SERVE_URL`, then `SWAMP_SERVER_URL`.

Four rules hold whatever the order gives:

- **`--profile` sets the credential variables aside.** `SWAMP_SERVER_TOKEN`,
  `SWAMP_SERVER_TOKEN_FILE` and `SWAMP_SERVE_EXTRA_HEADERS` are not sent to that
  profile's server, even when the profile has no credential of its own, so a
  token left in the shell for staging never reaches production. A withheld
  variable is reported when nothing takes its place. `SWAMP_PROFILE` leaves them
  in force, which lets CI pair it with a token variable. The AWS CLI treats
  `--profile` and `AWS_PROFILE` the same way. It differs for other settings,
  where its variables outrank `--profile`; here that would let a leftover
  `SWAMP_SERVE_URL` redirect `--profile prod`.
- **Connection settings are for the profile's own server.** The token file
  applies to the exact address. The headers, CA certificate and timeout apply to
  its origin, since a workspace under a host shares the host's proxy. When
  another source names another server, none of them is used.
- **A profile picks where commands run, never where a datastore writes.** In a
  format 3 checkout the upstream comes from `SWAMP_SERVE_URL`,
  `SWAMP_SERVER_URL` or `.swamp.yaml` alone, because nothing checks that a
  server holds the checkout's data. When a profile names another server, data
  commands run on it as `--server` runs them (`profileRoutesPastUpstream`).
- **Any telemetry opt-out wins.** `telemetry: disabled` turns it off;
  `enabled` never undoes another opt-out.

`explicitOnly: true` refuses the profile when `SWAMP_PROFILE` chooses it, so a
forgotten export never sends a command to its server. Only `--profile` then
reaches it, in scripts and with `--json` too.

There is no default profile: with no server swamp runs locally, so one would
send every local repo's commands to a server. An unknown or invalid profile is
an error before telemetry starts and before the command runs, except for help,
`version`, `completions`, `swamp profile` and `swamp update`; those and hook
commands go on without it and record no telemetry. `--profile` with no name
after it is an error too, and never falls back to `SWAMP_PROFILE`.

`src/infrastructure/profile/serve_settings.ts` holds the order, and each lookup
takes the address it is for. `integration/profile_env_rules_test.ts` fails when
another file reads one of the variables. `swamp profile current` shows each
setting in effect and its source. In a format 3 checkout its `datastoreServer`
row names the server the datastore writes through, which a profile never sets.

The local dashboard, a serve host and an attached serve drop `SWAMP_PROFILE`
from the processes they start and pass its telemetry opt-out on as
`SWAMP_NO_TELEMETRY`. A command chosen with `--profile` tells its children
nothing of it. `swamp worker connect` takes no connection setting from a
profile.

## Running primitives through serve

With `--server`, the CLI opens a WebSocket, sends one request and consumes the
event stream (`src/cli/remote_run.ts`). A profile takes its place in both
orders below as [Named profiles](#named-profiles) says. URL: the flag, then
`SWAMP_SERVE_URL`, then `SWAMP_SERVER_URL`. Token: `--token` or `--token-file`,
then `SWAMP_SERVER_TOKEN_FILE`, then `SWAMP_SERVER_TOKEN`, each environment
token only for an address `--server` or the environment names
(`SWAMP_SERVER_URL`, when set, pairs `SWAMP_SERVER_TOKEN` with its server
alone), then `~/.config/swamp/servers.json` (written by `swamp auth
server-login`), then, for a hosted workspace, a token obtained through its host
(see [serve-workspaces § Sign-in](../surfaces/serve-workspaces.md#sign-in)). The
server builds deps from the shared `RepositoryContext`, drives the same libswamp
generator as the local command (`src/serve/deps.ts`), and serialises each event
back over the socket (`src/serve/serializer.ts`).

Serve hands its vault to no child process a method starts; see
[vaults § Secret Handoff Beyond the Method](./vaults.md#secret-handoff-beyond-the-method).

**Every run is detached.** `workflow.run` and `model.method.run` register the
run in the `ActiveRunRegistry` with its own `AbortController` and a 10 000-event
`RunEventBuffer` (`src/serve/handlers/*`, `DEFAULT_BUFFER_CAPACITY`). The
requesting socket is only a subscriber; the run continues if it drops.

`swamp workflow run --server <url> --detach` uses that on purpose
(swamp-club#1090). The client reads the stream up to the run's own `started`
event, prints the run id, and closes its socket without sending `cancel`
(`runWorkflowOverServer` with `detach`, `src/cli/remote_run.ts`). The execution
service saves the run record before it yields `started`, so the id names a
recorded run by the time the command returns. A request refused before that
(unknown workflow, invalid inputs, no `run` grant, over `--max-concurrent-runs`,
shutting down) fails the command as it does without `--detach`.

What a detached caller does not get:

- A result. The exit code says the run started, not how it ended. Follow it
  with `swamp workflow history get <run-id>` or `run.attach`.
- Backpressure beyond the run limits. Each accepted run holds a slot in the
  `ActiveRunRegistry` until it ends, so a caller that submits faster than runs
  finish is refused with `Too many concurrent runs` and must handle it.
- A guarantee across a crash. A detached run is an API run: it is not a pending
  run and is not replayed. If its instance dies, reconciliation marks it
  `interrupted` like any other (see [High availability](#high-availability)).
- `--timeout` or `--junit`, which the command refuses: the deadline would be
  enforced by a client that has already left, and there is no result to
  report. `--max-run-duration` limits the run on the server.

The request's audit `response` event is written when the client leaves, as it
is for any subscriber that drops, so it records that the run was accepted, not
how it ended.

A client resumes with `run.attach { runId, afterSeq }`; the buffer replays
events with `seq > afterSeq`, then streams live ones
(`src/serve/run_event_buffer.ts`). `run.attach` needs a `run` grant on the run's
resource and, for a run the caller neither started nor resumed, `read` on the
workflow or, for a method run, `admin`.

A run stays attachable for 120 s after it ends (`ENDED_RUN_RETENTION_MS`), so a
client whose connection dropped near the end still gets the result.
`ActiveRunRegistry` keeps these runs apart from the live ones: they are not
counted, listed, cancelled or drained. Past 20,000 buffered events in all, the
oldest leaves first. A parked run is not kept, as the next process continues it.

The CLI retries an attach with backoff for up to 120 s after a drop. The budget
starts again once a reattached connection brings an event or answers a ping, so
a quiet run survives drops that are far apart. An attach answered `not_found`
ends the command, which points at `swamp run history`.

A path can also die without closing the socket, and a WebSocket's own pings are
hidden from script, so serve's idle timeout tells its clients nothing. Every
long-lived client therefore checks its own connection (`watchConnection`): after
15 s without a frame it sends `connection.ping`, and if nothing arrives in time
it treats the connection as closed. Any frame counts, so an older serve's
refusal of the ping does too.

| Client | Waits for an answer | Then |
| --- | --- | --- |
| A run through `--server` | 30 s | Reattaches; before it knows the run id, fails and says the run may have started |
| `audit log --follow` | 30 s | Fails |
| A checkout's commit feed | 30 s | Subscribes again |
| Dashboard, and each app's socket | 60 s | Reconnects with backoff |
| Dashboard's live audit feed | 60 s | Shows as disconnected |
| `packages/client` | 60 s, `answerWithinMs` | Rejects what is pending with `connection_closed`; the next request reconnects |

A frame counts only once all of it has arrived, and the answer waits behind a
large reply, so the browser and package limits are longer. The dashboard's health
stream sends no ping: it is retried after 45 s, or three intervals, without data.
Serve answers a ping before it audits, counts or forwards anything, and a
follower answers for itself. `packages/client` publishes on its own, so it holds
a copy of the helper; `integration/connection_liveness_test.ts` runs the same
cases against both.

For a non-local run, serve checks `active-runs/*` in the control-plane store:

- Live owner: `run.elsewhere { instanceId }`. The CLI retries every 1.5 s within
  the same 120 s, without redirecting, so a load balancer must route it to the
  right instance or the run must finish.
- Stale owner: `run.interrupted { reason: "instance_dead" }`.

All of this is in `handleRunAttach`
(`src/serve/connection.ts`). The registry also enforces `--max-concurrent-runs`
(default 100), `--max-runs-per-principal` and `--max-run-duration`.

**Signal.** A signal for a `wait_for_signal` step arrives as the WebSocket
request `workflow.signal { waitId, payload }` or as
`POST /api/v1/signal/{waitId}` with the JSON body `{ "payload": { ... } }`
(swamp-club#3094). Both call `deliverSignalForCaller`
(`src/serve/signal_delivery.ts`), which runs the one acceptance use case,
`workflowSignal`; `integration/signal_wait_records_rules_test.ts` holds both
transports to that. What it does, in order:

- The wait ID must be a UUID (the request schema and the route pattern accept
  nothing else), and a payload over 16 KiB is refused, before any record is
  read.
- The wait's registration says which workflow and run it belongs to. The caller
  needs `signal` on that workflow, resolved as a run's workflow is
  (`CanonicalResources.workflowOwners`). The registration is trusted for this:
  it is a plaintext record in a store other writers can reach, and a writer who
  can alter it can also create the wait's outcome directly, so authorizing on
  it gives away nothing more. One inconsistency is caught along the way. When
  this instance finds the run record, the workflow name recorded on the run
  must equal the registration's, and a signal for a registration whose name was
  changed is refused and logged. A registration whose workflow ID was changed
  is not caught: runs are stored per workflow, so the run is looked for under
  the altered ID, is not found, and there is nothing to compare.
- **An unknown wait ID and a wait the caller may not signal get the same
  answer**: `not_found` over WebSocket, 404 over HTTP, with one fixed message.
  The denial is audited with the workflow's name; the reply never carries it.
  Nothing is stored for a refused caller.
- Serve never scans run records for a wait with no readable registration, as
  the local command does: one request would otherwise read every run. Such a
  wait (a run suspended by the swamp-club#3068 build, or a damaged
  registration) is answered `not_found` until a waits listing registers it.
- The receipt's `submittedBy` is the authenticated principal, never a request
  field. With auth mode `none` there is no principal and the serve process's
  user is recorded, as for a local signal. The submitter is an audit actor; it
  is never the identity a later step runs as.
- The reply carries the wait ID and the receipt. The workflow, run, job and
  step, `awaitingResume`, `runRecordAvailable`, `nestedRuns` (when set) and
  the resume command are added only for a caller who may also `read` the
  workflow. The same split applies to
  refusals: a reader gets the use case's message and, for an already settled
  wait, the earlier receipt; a caller with `signal` alone gets a fixed sentence
  per refusal. So a signal-only caller that retries after a lost reply learns
  the wait is settled but not by which signal; a retry is idempotent only
  under an idempotency key (below). Not found names the address as sent
  (`Signal wait not found: <wait id>`, or `key "<key>" of workflow
  "<workflow>"`), with `refusal: unknown`, whether the wait is absent or not
  the caller's to signal. A reader's refused payload names the wait. Refusals
  name a wait ID as the caller typed it; it is authorized and delivered by its
  normalized form. The CLI shows these as the local command does: without the
  server's code, and with the local code (`validation_failed`, `not_found`).
- A delivery emits the audit event `workflow.signal.delivered` with the wait
  ID, the receipt ID and the run ID. The payload is never logged or audited. For a signal by key and scope each
  of the events below ends its detail with `scope=` and the scope as a JSON
  string, since a scope may hold spaces and equals signs.

| Outcome | WebSocket error | HTTP status |
| --- | --- | --- |
| delivered | — (`workflow.signal` reply) | 200 |
| by key: held as the key's pending signal (the reply carries the receipt and `heldUntil`, and no wait or run) | — (`workflow.signal` reply, `status: pending`) | 202 |
| by key, on a step with `acceptEarly`, for a caller with `signal` and not `read`: received, delivered or held alike (the reply carries the receipt alone) | — (`workflow.signal` reply, `accepted`) | 202, `status: accepted` |
| by key, the same caller, from a WebSocket client that does not set `acceptsReceipt` (nothing is delivered or stored) | `workflow_signal_refused`, `refusal: upgrade_required` | — |
| by key on a `trigger.signal` key: no run of the item to wake, so a run was started (the reply carries the receipt, the run ID, the workflow, key and scope) | — (`workflow.signal` reply, `started`) | 202, `status: started` |
| by key on a `trigger.signal` key: the item's run is busy, so the signal is held for it (`pending.heldForRun: true`) | — (`workflow.signal` reply, `status: pending`) | 202 |
| by key on a `trigger.signal` key: a deny on `service:signal-trigger` refuses the start | `workflow_signal_refused`, `refusal: start_denied` | 403 |
| by key on a `trigger.signal` key: too many signal-started runs (nothing is stored) | `workflow_signal_refused`, `refusal: busy` | 503 |
| by key on a `trigger.signal` key, from a WebSocket client that sets neither `acceptsStarted` nor `acceptsReceipt` (nothing is delivered or stored) | `workflow_signal_refused`, `refusal: upgrade_required` | — |
| a retry under the idempotency key of a signal already received (the reply is that signal's, with `duplicate: true`; nothing is delivered or stored) | — (`workflow.signal` reply) | 200, or 202 while that signal is held |
| unknown wait, unknown workflow or undeclared key, or not allowed | `not_found` | 404 |
| by key: an earlier signal is pending for the key (the earlier receipt and `pending.heldUntil` for a caller who may read the workflow) | `workflow_signal_refused`, `refusal: already_pending` | 409 |
| by key: the key is declared and no open wait holds it (`lastWait` says how its last wait was settled) | `workflow_signal_refused`, `refusal: no_open_wait` | 409 |
| by key: the step sets `scope` and the request names none, or the reverse | `workflow_signal_refused`, `refusal: scope_mismatch` | 400 |
| by key and scope: too many scopes no wait has claimed hold a signal for the key | `workflow_signal_refused`, `refusal: too_many_pending` | 409 |
| payload refused (errors listed) | `workflow_signal_refused`, `refusal: invalid_payload` | 422 |
| already settled | `workflow_signal_refused`, `refusal: already_settled` | 409 |
| expired, or closed before a signal | `workflow_signal_refused`, `refusal: expired` / `closed` | 410 |
| datastore cannot hold wait records | `workflow_signal_refused`, `refusal: unsupported` | 501 |
| stored record unreadable, or an internal failure | `workflow_signal_refused` / `workflow_signal_failed` | 500 |

**By workflow and key** (swamp-club#3211). A signal can name a workflow and a
key one of its `wait_for_signal` steps declares, in place of the wait ID: the
WebSocket request `workflow.signal { workflow, key, payload }`, or
`POST /api/v1/signal` with the JSON body
`{ "workflow": "...", "key": "...", "payload": { ... } }`. The workflow travels
in the body, never the path, because a workflow name may hold `@` and `/`. It
is for a caller that was never told a wait ID: a credential granted only
`signal` cannot list waits, and a fixed key lets it signal anyway. Both forms
reach `deliverSignalForCaller`, and so the same use case, receipt, audit event
and continuation as a signal by ID.

**A wait ID, when a request carries one, is the address.** A `workflow.signal`
request with a `waitId` is authorized and delivered by that ID, and a
`workflow` or `key` beside it is dropped like any unknown field, as a server
from before the key form drops them; so a client that sends extra context with
a wait ID keeps working. Only a request with no `waitId` is read as a key
address, and a `waitId` that is not a UUID is malformed whatever is beside it.
Over HTTP the path says which form a request is: `/api/v1/signal/{waitId}`
ignores a `workflow` or `key` in the body, and `/api/v1/signal`, which has no
earlier contract to keep, answers 400 to a body that carries a `waitId`.

A key whose step sets `scope` is named together with one: `scope` beside `key`
in both bodies, in the `workflow.signal` HTTP action and in the MCP tool
`workflow_signal` ("Scopes" in [workflows](workflows.md)). A scope out of form
is a malformed request, 400, refused before any lookup and without repeating it.
A server that reads the field advertises the `signal-scope` capability; an older
one ignores the field and could signal another item's run, so
`workflow signal --scope --server` checks for it on the leader first. A grant of
`signal` on a workflow covers every scope of its keys.

What differs by key, in order:

- The workflow is at most 256 characters and the key at most 64
  (`SIGNAL_WORKFLOW_MAX_LENGTH`, `SIGNAL_KEY_MAX_LENGTH`); the payload cap is
  checked as by ID.
- **Authorization comes first, on the workflow the request names.** It is
  resolved as every request that names a workflow is (`resolveWorkflowTarget`:
  by name, then by ID) and the caller needs `signal` on what it resolves to, so
  a deny by name reaches a request by ID and a rule on tags sees the tags
  (access-control.md, "Requests by id match the resource's name"). A string
  that matches nothing is authorized as sent. Reading the workflow's definition
  is the only lookup before the decision: no claim, registration or key
  declaration is read for a caller who is refused.
- **The caller also needs `signal` on every workflow that shares the named
  one's ID.** Key claims are kept per workflow ID and IDs are not unique (a
  copied file keeps its ID). A caller allowed on a copy and not on the original
  would otherwise learn, from `no_open_wait` against `not_found`, whether the
  original has a wait open under the key. This costs one listing of the
  workflow files, made only for a caller who may signal the workflow they
  named. It asks the repository for the workflows with that ID
  (`WorkflowRepository.findAllById`): the YAML repository reads every file
  but parses only those whose text holds the ID or a backslash, since without
  an escape sequence a scalar equal to the ID has the ID in the text.
  Extension workflows are still all parsed. Finding the named workflow parses
  only its own file, an extension workflow's included, once listings are
  kept: the first lookup parses every file, and a file changed within the last
  two seconds is parsed on each lookup. The cost still grows with the number
  of workflow files, by a read or a stat each. The reverse holds too: a caller allowed on the original and denied on
  a copy that shares its ID is refused by key, and signals by wait ID.
- **A caller who may not signal the workflow, an unknown workflow, a key the
  workflow does not declare and a string that is not in the form of a key get
  the same answer**: the `not_found` an unknown wait ID gets, with the same
  fixed message. The denial is audited with the workflow's canonical name, or
  the string as sent when nothing matched; the reply never carries it.
- The use case is then handed exactly the authorized workflow: it is found by
  its ID and accepted only under the authorized name, so a workflow named with
  that ID, or a copy that shares it, is not reached instead.
- **The wait the key resolved to is authorized again, as a wait named by ID
  is**: the caller needs `signal` on every workflow its registration belongs
  to. This is what covers a workflow renamed since the wait was opened, whose
  wait is still authorized under the name the run recorded. A refusal here is
  `not_found` too.
- A declared key that no open wait holds, on a step that sets `acceptEarly`,
  holds the signal as the key's pending signal (swamp-club#3212, "Early
  signals" in [workflows](workflows.md)). It is stored only after the caller
  was authorized for `signal` on the workflow, under the workflow ID that was
  authorized, and it records the authorized workflow name: only a wait whose
  run recorded that name takes it, which keeps the second authorization of a
  signal by key (a workflow renamed since the wait's run started) for a
  signal that arrived before the wait did. The reply is `pending`; no run is continued, since none took the
  signal yet. It is audited as `workflow.signal.pending` with the receipt ID,
  the key and until when it is held, never the payload. A second signal while
  one is held is refused `already_pending` with `pending.heldUntil`, and the
  earlier receipt for a caller who may read the workflow. Over the WebSocket
  a signal is held only for a request that sets `acceptsPending`: a client
  from before the pending reply reads `data` of every reply, so it is refused
  `no_open_wait` as it was before, and nothing is stored. The HTTP route
  always holds.
- **On a key whose step sets `acceptEarly`, a caller with `signal` and not
  `read` is not told whether a run is waiting** (swamp-club#3213). A device
  that reports an event should not learn from the answer whether a run is
  under way. Whether the rule applies is decided once per request, after the
  caller is authorized and before any wait record is read, from the definition
  of the authorized workflow (`declaredEarlyWait`) and whether the caller may
  read the workflow they named. The use case is handed that same definition,
  so the reply's shape and what is done with the signal never come from two
  readings of it. For such a request:
  - A signal a wait took and a signal that is held get one reply: `accepted`,
    202 over HTTP with `status: accepted`, carrying the receipt (`id`,
    `receivedAt`, `submittedBy`, and the idempotency key if one was sent) and
    `duplicate` for a retry under an idempotency key. It names no wait, key,
    workflow or run, and carries no `heldUntil` and no `lastWait`. When a wait
    took the signal the server still continues its run, as after any signal.
  - The signal is held whatever `acceptsPending` says: `no_open_wait` would say
    that no run is waiting.
  - `already_pending` carries no `pending`, so not until when the earlier
    signal is held. The refusal itself says a signal is held and so that no
    wait is open; refusing a second early signal cannot hide that. A refused
    payload reads `Payload refused:` with the errors, in place of the
    sentences that say whether a wait stays open or nothing was stored.
  - Over the WebSocket the reply is the `accepted` member of the
    `workflow.signal` reply, and is sent only to a request that sets
    `acceptsReceipt`. A client that does not is refused `upgrade_required`
    before any wait record is read, with one fixed message, and nothing is
    delivered or stored: a client from before this reply reads `data` or
    `pending`, and either would have to say which it was. The HTTP route
    always answers `accepted`.
  - A sender loses `lastWait`, which told a retry after a lost reply that the
    first signal landed. An idempotency key is what makes a retry safe here.

  A caller who may read the workflow is answered as before: `delivered` with
  the wait and the run, or `pending` with `heldUntil`. So is every signal by
  wait ID, and a key whose step sets no `acceptEarly`, where `no_open_wait`
  already says no wait is open. What is left: over HTTP the run of a wait
  that took the signal is launched before the reply is sent, so the time a
  reply takes can still hint that a run was waiting; and a sender whose
  signal races another's for one open wait can get `already_settled`.
- **A wait that takes a pending signal is audited** as
  `workflow.signal.taken`, with the receipt ID, the key, the wait, the run
  and the workflow ID, and never the payload (swamp-club#3213). Every take
  goes through `takePendingSignal`, which tells the listener serve sets on
  its wait store (`auditTakenSignals`), so the step that opens its wait, a
  signaller that finds the key claimed and the continuation sweep are all
  recorded. No request made the take, so it is a system event. It is recorded
  at least once: two instances that take one signal at the same moment both
  record it, under one receipt ID. A take made by a local command on the same
  datastore is not audited, as a local signal is not. A signaller's own
  request that made the take also marks its `workflow.signal.delivered` event
  `taken=true`.
- A request may carry an idempotency key: `idempotencyKey` over the WebSocket,
  the `Idempotency-Key` header over HTTP (400 for one not in the form
  `isIdempotencyKey` accepts). One that matches a signal the same principal
  already sent for the wait or its key is answered with that signal's receipt
  and `duplicate: true`, and nothing is delivered or stored; a key another
  principal used is not a match, so no caller is shown a receipt that is not
  their own; the audit detail carries `duplicate=true`. See "Idempotency keys" in
  [workflows](workflows.md) for where it is looked for and for how long.
- A declared key that no open wait holds is otherwise refused `no_open_wait`. Only a
  caller who may signal the workflow gets this far, and such a caller already
  learns whether a wait is open from whether a delivery succeeds. A caller who
  may also read the workflow gets the use case's message; one with `signal`
  alone gets a fixed sentence.
- **`no_open_wait` says what happened to the key's last wait**, in `lastWait`
  (the error's details over WebSocket, the body over HTTP):
  `{ waitId, settledAs, settledAt }`, with `settledAs` one of `accepted`,
  `timed_out` or `cancelled`, and the earlier `receipt` for a caller who may
  read the workflow. A `timed_out` one also carries its `deadline`, which is
  the time the message names: `settledAt` is when a signal, the sweep or a
  resume noticed the timeout, and can be much later. A sender that retries
  after a lost reply gets `no_open_wait`, not the `already_settled` a retry by
  ID gets, because the key
  is free once its wait is settled; so does a sender that is early for the next
  run. `lastWait` tells them apart: `accepted` with a `settledAt` after the
  first attempt means the signal landed. The server cannot tell them apart
  and does not try: the same answer also reaches a sender whose wait another
  principal's signal settled. It is present while that wait's claim
  is still the key's highest record (until a later wait claims the key or the
  run's records are removed), and only when the caller may signal that wait.
  The message says how the last wait was settled and at what time, without
  the receipt for a caller who may not read the workflow, and draws no
  conclusion for the sender. `swamp workflow signal --json` carries `refusal`
  and `lastWait` in its error, locally and with `--server`.
  A reader's message names `swamp workflow waits --server <server>`: the
  server does not know the address a client reached it by.
  Several senders racing for one open wait can still get `already_settled`
  instead: each resolved the key while the wait was open. Both are 409, and
  neither makes a retry idempotent; a sender that needs that sends an
  idempotency key, or sends one signal and reads `lastWait` before sending
  again.
  On a step with `acceptEarly` a retry by key with no idempotency key is not
  refused: it is held as a second signal for the next run (202). The pending reply carries the same
  `lastWait`, with the earlier `receipt` only for a caller who may read the
  workflow, so the sender can still tell that the first signal landed.
- The key is resolved from claim records only (`findKeyHolder`). Run records
  are not scanned, as they are not for a wait ID.
- The reply is the by-ID reply: the wait ID and the receipt, and for a caller
  who may read the workflow the key, workflow, run, job, step, `awaitingResume`
  and the resume command. The audit event `workflow.signal.delivered` carries
  `key=<key>` for a wait that holds one, taken from the wait's registration.
- The request's own audit events (`workflow.signal`, request and response) are
  recorded under the workflow's canonical name as soon as it resolves, so they
  name the same resource as a denial does when the workflow was named by its
  ID. A string that matches nothing is audited as sent.

A server from before swamp-club#3211 answers the WebSocket key form
`invalid_request`, which the CLI reports as a server that needs an upgrade. It
has no `POST /api/v1/signal` route and answers that path with a plain 404,
which an HTTP client can tell from `not_found` only by the missing JSON body.

The HTTP routes pass the two gates every WebSocket request passes before
dispatch: with audit in fail-secure mode and the log unable to record durably
it answers 503, and when `workflow.signal` is named in `--restricted-commands`
it answers 403 to a caller who is not an admin. Both are decided before the
wait is looked up, so they say nothing about a wait. The HTTP route also
answers 401 (no token, or one that does not authenticate),
429 (rate limited), 400 (the body is not a JSON object with a `payload` field, or, by key, does not name a workflow and a key within their bounds, carries a malformed `scope` or also carries a `waitId`)
and 413 (the body is over `MAX_SIGNAL_BODY_BYTES`, six times the payload limit
plus 1 KiB). That cap only bounds the read: a client may escape non-ASCII
characters or indent its JSON, so a body is allowed to be several times its
payload, and a payload over 16 KiB is refused 422 whatever the body's size. The
token is checked before the body is read. With auth mode `none` the route takes a signal from
anyone who can reach the listener, as the cancel routes take a cancel; that mode
is only permitted on loopback.

**A signal that starts a run.** On a workflow that declares `trigger.signal`, a
signal by key that finds no run of its item to wake starts one ("Signal
Trigger" in [workflows](workflows.md); built as S2 of
[signals](../enablers/signals.md)). The caller needs `signal` on the workflow,
not `run`. What serve does, in order:

- The payload is mapped onto the workflow's inputs through
  `trigger.signal.inputs` and checked against its inputs schema. A payload that
  fails is `invalid_payload` and nothing is stored. The error never quotes the
  mapping.
- The item (the scope value, or the workflow when the trigger has no scope) is
  claimed in the control plane under `signal-starts/`, so two signals for one
  item at once, on one instance or two sharing a datastore, start one run. A
  retry under the idempotency key of a signal that started a run is answered
  with that run, `duplicate: true`.
- The run is decided, with its vaults and steps, for the service principal
  `service:signal-trigger` (`src/serve/signal_start.ts`) and attributed to the
  sender. It is found by the authorized workflow's ID and accepted only under
  the authorized name, so a workflow renamed meanwhile is not started, and its
  item is released. A deny on that principal refuses the start `start_denied`,
  which no retry clears.
- At most `--max-concurrent-signal-runs` (default 20) signal-started runs execute
  at once on an instance, and at most 1000 items of one workflow are held by
  runs that have not ended. Past either the signal is `busy`, and nothing is
  stored.
- The reply is `started`, with the run ID, for a caller who may read the
  workflow; any other caller gets the receipt alone (`accepted`). A WebSocket
  client is told `started` only if it sets `acceptsStarted`; one that sets
  neither that nor `acceptsReceipt` is refused `upgrade_required` for any signal
  on a trigger key. A server that starts runs advertises the `signal-start`
  capability.
- While the item's run is busy, the signal is held for that run and taken at the
  run's next wait on the key. It must still map onto the inputs, since it starts
  the item's next run if that run ends without taking it. An item holds one such
  signal; another is `already_pending`.
- When the run ends, its item is released and a held signal it never took starts
  the next run. The continuation sweep repeats this for a run that ended where
  nothing released it, for a start with no run record an hour after its claim,
  and for an interrupted run serve will not continue without an operator.
- A run whose serve ended before recording it is started again by the next sweep
  that can tell, under the same run ID. "A run its serve lost" in
  [signals](../enablers/signals.md) has the rules and the cases that wait the
  hour.
- A launch that fails before its run is recorded, while serve stays up, releases
  its item as not started. A retry under the idempotency key starts a run, and
  otherwise the next sweep starts the lost one again.
- The sweep also removes the records of an item that ended more than 7 days ago.
  A retry under an idempotency key sent after that starts a new run ("Removing
  old items" in [signals](../enablers/signals.md#removing-old-items)).

Audit: `workflow.signal.started` carries the receipt, the key and the run. A
start the deny refuses is an access denial of `run` for
`service:signal-trigger`. `workflow.signal.start_released` records an
interrupted run that gave up its item, or a run that was never recorded:
`reason=owner_gone` when its serve is gone, `reason=launch_failed` when its
launch failed. `workflow.signal.start_restarted` records that run started
again, and `workflow.signal.start_dropped` one given up on, with the reason.
`workflow.signal.hold_dropped` records a held signal dropped without starting a
run (the trigger changed, or a deny refused its run), with its sender and
receipt. No event carries the payload.

A signal to a wait writes one control-plane record and nothing else: no run is saved, no
run claim or registry reservation is taken, nothing is pushed, and the request
is not sync-gated. The run continues only when someone resumes it; serve does
not resume a signalled run by itself (swamp-club#3108).

**A delivered signal is not a promise that the run will use it.** "Delivered"
means the wait's outcome is the caller's signal. If the run is cancelled at
about the same moment, the signal can win the wait's outcome and the cancel
still ends the run: the caller holds a receipt, the outcome record says
accepted, and no resume will apply it. A caller that must know what the run
did has to read the run, which needs `read`.

**Rate limits.** The route shares serve's two limits with WebSocket logins and
the cancel routes (`src/serve/rate_limiter.ts`): 50 requests per source address
per minute, counting successful deliveries but not a request with no token, and 5 failed attempts per token
name per minute, checked before the token is authenticated, counted only when
it fails and cleared when it authenticates, with at most 200 attempts per token
name authenticating at once. Concurrent signals on one valid token are not refused by
the token limit; a caller that sends more than 50 a minute from one address,
such as one answering every wait of a large `forEach`, is answered 429 by the
address limit and should retry. Behind a proxy without
`--trust-proxy` every caller shares one source address.

`workflow.waits` lists open waits to a caller with `read`, filtered to the
workflows they may read. With the optional payload `{ includeSignalled: true }`
the reply also carries `signalled`, the waits a signal has settled whose run has
not been resumed, each with its receipt, under the same filter; without it the
reply is as before, so a client that predates the option sees no change. With
`{ includePending: true }` it also carries `pending`, the signals held for a key
no wait has taken (swamp-club#3214), each with its workflow, key, receipt ID,
received time, `heldUntil` and sender and never the payload. It is filtered on
`read` of the signal's workflow, resolved from the workflow id and the name
the sender was authorized under, so of two workflows that share an id a signal
is listed only to a reader of the one it was held for; one sent through the
local command, which records no name, is listed only when one workflow
declares its id. `pending` is sent only when asked for. An open wait with a key
carries `signalByKeyCommand` beside `nextCommand`, which still signals it by
wait ID. A caller with no `read` grant on any workflow, such as one granted
`signal` alone, is refused as unauthorized. It is the same use case as
`swamp workflow waits` and, like it, not read-only: see "Listing" under Wait
for Signal in [workflows](workflows.md).

**Signal waits in a run stream.** `signal_wait_requested` is never sent to a
client (`LOCAL_ONLY_EVENT_KINDS`, `src/serve/serializer.ts`): a released client
dispatches each event by kind and fails on one it does not know. A client learns
of a wait from fields of the `suspended` event, which it already handles and
whose unknown fields it ignores: `wait` for the run's own wait, and
`nestedSignalWaits` for the open waits of nested runs (swamp-club#3110). Both
carry the wait's `key` when its step declares one (swamp-club#3214). New
information for clients goes in such a field, never in a new event kind;
`src/serve/serializer_test.ts` pins which kinds are sent. `redactStreamEvent`
(`src/serve/handlers/nested_run_redaction.ts`) keeps a `nestedSignalWaits`
entry only for a caller who may read the workflow the wait belongs to, which
can be a grandchild's and differ from the nested run the step waits on. Every
path that sends run events applies it: a run, a buffered run, a resume, a
buffered resume, and `run.attach`. A `step_failed` for a step refused
`wait_key_held` carries `waitKeyHolder`, the workflow, key, run, step and wait
ID of the wait that holds the key, and `redactStreamEvent` drops it for a
caller who may not read the holder's workflow (`canRead(waitKeyHolder)`),
which can differ from the run's. For a run on a server the CLI prints the
signal command, and for a keyed wait the command by key beside it, with the
`--server` it was given.

`swamp workflow signal` and `swamp workflow waits` take `--server`, and
`swamp workflow waits --pending --server` asks for `includePending`; a server
that predates it replies without `pending`, and the command warns that the
server needs an upgrade. A signal
through a server names a wait ID, or `--workflow` with `--key`
(swamp-club#3211). An address the server would refuse as malformed (a wait ID
that is not a UUID, a key not in the form of one) is answered by the command as
a wait that is not found, so it is never mistaken for an old server. Against a
server that predates these requests, or the key form, they report that the
server needs an upgrade (`requestNewerServerResponse`,
`src/cli/remote_run.ts`).

**Cancel.** There are two paths:

- HTTP cancel routes call `cancelExecution`. Bulk and `method-run` need admin;
  a `workflow-run` cancel needs admin or `run` on the run's workflow
  ("Who can cancel a run" in
  [access control](../enablers/access-control.md)). For a non-admin,
  `decideRunCancel` (`src/serve/run_cancel_authorization.ts`) decides on the
  workflow each holder records, in `cancelExecution`'s own order, before anything
  is aborted, and answers refused the same as missing. It aborts the run's
  controller and waits up to `CANCEL_GRACE_MS = 5_000` for completion. It
  returns `cancelled` if the run left the registry in time, otherwise
  `cancellation_requested` (`src/cli/commands/serve.ts`). A workflow run that
  no registry holds is looked up among the scheduled runs, then the webhook
  runs (`WebhookService.cancelByRunId`); either is aborted without a grace wait
  and answered `cancellation_requested`. The bulk route (`cancelAllExecutions`)
  counts the same holders (swamp-club#3740). A run it cannot find gets 404
  `No cancellable <type> with id <id>`. The single-run route takes an
  optional JSON body `{"reason": "..."}` (at most `MAX_CANCEL_REASON_LENGTH`
  characters, read after auth with an 8 KiB cap), recorded through
  `cancelReasonFor` as `<reason> (cancelled by <principal>)`. A workflow-run
  response carries that `reason`; a method-run response does not, because
  method runs record no cancel reason.
- The WebSocket `cancel` request is keyed by request id. If that id is an
  in-flight request, its controller is aborted. Otherwise `handleCancelRun`
  checks for a `run` grant on the run's resource and calls
  `activeRunRegistry.cancel(requestId)`, with no grace wait and no
  `cancellation_requested` result (`src/serve/connection.ts`). A caller
  without the grant gets no reply, as for an unknown id, so a refusal never
  confirms the run exists or names its resource. The denial is audited, and
  so is a refusal for a missing policy snapshot or principal, which on this
  path also sends no reply.

  So a cancel by the request's own id only stops watching, which the dashboard
  uses when a page closes. A client that means to stop the run names the run.
  Ctrl-C, SIGTERM and `--timeout` do that on a run through `--server`
  (`RunStop`, `src/cli/remote_run.ts`; swamp-club#6560):
  - The client learns the run id from `run.accepted` or `started`, or has it
    from the resume. It keeps the stop across reconnections, and reconnects to
    cancel if the connection is down.
  - Serve ignores a cancel for a run it has not registered yet, so the client
    sends it up to four times over the whole stop.
  - No answer can mean a refusal, a run that ignores its signal or a lost run.
    After 10 s the client says the run may still be going and closes the
    connection. It says cancelled only when serve did. A serve from before every
    run was detached never answers, and stops the run at that close.
  - Closing the terminal (SIGHUP) ends the client like a lost connection, and
    the run goes on.
- The WebSocket `workflow.cancel` request cancels a run by id: one this
  instance is driving through the registry, an attached, scheduled or webhook
  run (aborted and answered `cancellation_requested`), otherwise a persisted
  suspended run (`handleWorkflowCancel` in
  `src/serve/handlers/workflow_handlers.ts`).
  For a persisted run, `cancelSuspendedRunAndPush`
  (`src/serve/suspended_run_cancel.ts`) first locates the run and checks a
  `run` grant on the workflow it belongs to, holding neither the sync gate
  nor the run id's reservation. A run id that is not a UUID is not found
  before any repository read. Otherwise the run is found by its own run file
  (`findGlobalById`), with no scan of other runs, and a `workflowIdOrName` is
  only checked against the workflow of the run found, never looked up on its
  own (swamp-club#2729). A missing, mismatched or refused run gets the
  same `No cancellable run with id <id>` reply, and never holds the gate or
  blocks another operation on the run. Only an allowed cancel takes the gate
  and the reservation, then re-reads, saves and pushes the run.
- The WebSocket `workflow.recover` request assesses or resets an interrupted
  run (`handleWorkflowRecover`; see Recovery in
  `design/primitives/workflows.md`). It never resumes the run. A follower
  forwards it to the leader, and it is not offered over the HTTP action route,
  MCP or the app broker.
- A cancel or reject of a run that waited on nested runs cancels those runs
  in the same gated unit of work, so one push carries the parent and its
  children (`serveNestedCascade` in `src/serve/nested_run_cascade.ts`; see
  "Gates inside a nested workflow" in
  [workflows](./workflows.md)). The cascade runs under the caller's grant on
  the parent's workflow, as the cancel of a running nested step does; no
  grant on the child's workflow is asked. Each child is reserved in the
  registry while it is cancelled. A child this instance is running is asked
  to abort and is not waited for: its final push needs the sync gate the
  handler holds, and an awaited one would stall until the gate's wait times
  out. A record this instance lacks is fetched with `hydrateFile` directly,
  since the gate is not reentrant. Each cascaded cancel emits a
  `workflow.nested_run_cancelled` (or `workflow.nested_run_stop_requested`)
  audit event naming the parent run and the reason. A run this instance was
  driving when it was aborted settles itself; the cancel then runs the
  cascade for it in a gated unit of its own (`cascadeEndedRunAndPush`).
  Serve's bulk cancel and its supersede do not cascade: the children are
  cancelled when next touched.

Serve's `CANCEL_GRACE_MS` is not the 30 s constant of the same name in
`src/domain/remote/rpc_channel.ts`, which bounds RPC cancel confirmation.

**Cron.** With scheduling enabled, `ScheduledExecutionService`
(`src/libswamp/workflows/scheduled_execution.ts`) registers every workflow with
a `schedule` and applies `triggers.*` overrides from `serve.yaml`. Each fire
calls its injected `executeWorkflow`, which serve wires to
`executeWorkflowWithLocks` with `triggerSource: "schedule"`
(`src/cli/commands/serve.ts`). A fire is skipped with a `schedule_skipped` event
while the workflow's previous run is still in progress. Each run acts as the
built-in `service:scheduler` principal, recorded as its `initiatedBy`, and is
authorized when it starts executing (a refusal emits `schedule_denied` and the
run never starts); see
[access-control](../enablers/access-control.md#service-principals). Starts and
skips are audited as `workflow.schedule.fire` and `workflow.schedule.skipped`
([serve-audit](../enablers/serve-audit.md#trigger-events)).

**Schedule pauses.** `swamp workflow schedule pause|resume|list`
(`workflow.schedule.*` over WebSocket) pause a workflow's cron fires without
editing its definition or `serve.yaml` (swamp-club#3522). A pause is a
`SchedulePause` record (`src/domain/workflows/schedule_pause.ts`) in the
control-plane store, at `schedule-pauses/<workflow id>`
(`ControlPlaneSchedulePauseRepository`), so every instance sharing that store
sees it, and it survives `workflow edit` (a rename keeps the id),
`serve reload` and restarts. It records the reason (at most 500 characters, no
control characters), who paused it, when, and an optional `until`: a duration
or an ISO-8601 time with `Z` or an offset (a zone-less time would be read in
whichever process parses it, the server's with `--server`), up to year 9999.

Before each fire, and again before any queued cron run starts (a fire that
waited for a slot or one replayed after a restart), the service reads the
workflow's pause, so a fire queued before the pause does not run; while it is
in force the fire is skipped with a
`schedule_skipped` event carrying `paused`, logged as
`Skipped scheduled workflow "<name>": paused ("<reason>")`. Manual and webhook
runs never read it. `until` is enforced at the fire: a lapsed pause is ignored
and replaced by the next pause or removed by resume, so no timer can be lost
across a restart. A record that does not parse, or cannot be read, counts as
an open-ended pause: `list` shows it and `resume` removes it. Each pause read
is bounded by a 5 s deadline (`SCHEDULE_PAUSE_READ_TIMEOUT_MS`), so a slow
control plane delays a fire by at most that.
When the store cannot be read, the pause last read for that workflow decides;
with none read yet (a cold boot during a datastore outage) the fire runs and a
warning names the workflow, since failing closed would stop every schedule.

Pause and resume authorize `write` on the resolved workflow and store under
its id, the identity authorized; they are audited as `admin` requests. `list`
shows each schedule a caller may `read`, with its pause state and next fire,
plus pauses whose workflow is gone or unscheduled (orphaned; resumed by id,
authorized on the bare id). A pulled extension workflow whose release changes
its id loses its pause, which `list` then shows as orphaned. Without
`--server`, the commands open the repository read-only (serve holds the
writer lease) and write the filesystem store serve uses for a filesystem
datastore, `.swamp/_control`, with no grant check, as local `trigger set`
writes `serve.yaml`; a custom datastore's pauses are set through serve.

Fires that are not skipped join one queue. Up to
`--max-concurrent-scheduled-runs` entries run at once (default 1: one at a
time, in fire order). The service starts the first queued entry whose workflow
is not already in flight, so different workflows run together and a workflow
never overlaps itself. A fired entry is keyed by workflow id and a replayed one
by name; both resolve to the same workflow. A fire that arrives while the same
workflow is still queued (not yet running) is queued too. Two workflows that
touch the same behavior still exclude each other through the per-behavior lock.

Each schedule in the health snapshot and the dashboard reports its queue
state (`queueStatus`): `queued` (fires waiting to start),
`oldestQueuedAt` (the oldest waiting fire's time, so a growing wait is
visible) and `lastQueueDelayMs` (fire-to-start delay of the last run that
started). `schedule_started` carries the same delay as `queueDelayMs`. Queue
state is per schedule, so the per-token health view filters it with its
schedule. `scheduling.timeZone` names the host's IANA zone, which a cron is
evaluated in unless its trigger names a `timezone`; each schedule's `timezone`
is the zone it is read in. The per-token view includes `scheduling.timeZone`
only for a reader who sees at least one schedule. `workflow trigger set
--timezone` is refused by a server that does not list the `schedule-timezone`
capability.

If the control-plane store supports `putIfAbsent`, each fire first races to
create `fire-records/<workflowId>/<fireTime>` (ISO time truncated to the
second, `normalizeFireTime`). The loser records a `dedupSkip` and does nothing.
Fire records older than 4 h are reaped every 10 min. Each fire is also queued as
a pending run (see [High availability](#high-availability)).

**Webhooks.** A
`--webhook <route>:<workflow>:<secret>[:<scheme>[:<header>[:<prefix>]]]` or
`webhooks[]` entry binds a POST route to a workflow. Signatures are verified by
either:

- a built-in scheme: `github`, `jira`, `linear`, `stripe`, `slack` or `generic`
  (header + prefix), with a 300 s replay window for the timestamped ones
  (`src/serve/webhook_verifiers.ts`); or
- a webhook extension type named `@collective/name`, such as `@swamp/telegram`.
  These are resolved (and auto-pulled for trusted collectives) at startup. Their
  `config` (`webhooks[].config`, yaml only) is validated against the type's
  `configSchema`.

**Repeated deliveries.** The `github`, `jira`, `linear` and `generic` schemes
sign no timestamp, so a delivery that was accepted once verifies again if it is
sent again. A route with `reject-repeats: true` (a `webhooks[]` entry or a route
file; the `--webhook` flag has no field for it) refuses a delivery whose signed
body it already accepted in the last 24 hours, for any scheme. Just before
queueing the run, serve writes a claim keyed by the route and the body's SHA-256
under `webhook-deliveries/` in the control plane, with `putIfAbsent`, so every node of a team shares it and two identical deliveries racing start one run. A
repeat is answered 200 with `status: "duplicate"` and the first run's
`X-Swamp-Run-Id`, starts nothing, and is audited as a rejection with reason
`Duplicate delivery`. Nothing is claimed for a delivery refused earlier (401,
413, 503), so a sender's retry of it runs. A claim is released if queueing
throws, or if serve stops taking runs or its queue fills while the claim is
written, which is refused with a 503; a store that cannot write the claim gets
the delivery a 503 too. A claim older than 24 hours counts as absent when it is
read, so the leader's 10-minute reaper, which runs only while some route sets
the option and never overlaps itself, only clears storage. Three races are accepted, each needing identical deliveries timed to the
moment: a store without `putIfAbsent` reads then writes, so two racing repeats
can both run there; two repeats that both find the same expired claim each
delete it and claim again, so both can run; and the reaper can delete a claim a
delivery wrote between its read and its delete. The store has no
compare-and-delete to close the last two (`src/serve/webhook_delivery_claims.ts`).

During a leader handover the old leader queues a delivery for the next leader
and cannot know whether that write lands, so it refuses a repeat of a delivery
already accepted but writes no claim for the one it queues. A delivery that
arrives during a handover is therefore not protected against a later replay.
Claiming it when the next leader runs it would close that window.

The duplicate check runs after a webhook extension's `respond` hook, so a
repeat still runs that hook and gets the `duplicate` reply in place of the
hook's own response.

It is opt-in: on a route with it, GitHub's Redeliver of an accepted delivery and
a sender that posts the same body for different events are refused as repeats.
In a team, upgrade every node before adding the key to a version 2 `serve.yaml`,
which an older node refuses.

**Optional routes.** Serve resolves the `webhooks[]` entries all-or-nothing: one
secret or scheme that fails stops startup, and on a reload leaves every route
as it was. An entry with `optional: true` is parsed on its own instead
(`buildWebhookRouteTable` in `src/serve/webhook_reload.ts`), and a failure
skips only that route. It is logged as `webhook_route_skipped` at startup,
returned as a reload warning (the reload still succeeds), listed under the
admin-only `webhookSkippedRoutes` in health, and named as `skipped=` in a
`webhook.routes.applied` audit event, which startup also writes when it skips
one. A skipped route still reserves its path, so a route file on that path
stays shadowed, and a poll or route-file reapply carries the skipped list
forward without re-reading `serve.yaml`, except that it parses again each entry
skipped on a `WebhookEnvironmentError` and keeps the result retryable until none
is left. The poller asks the applier for such entries (`retryPending`) before
skipping an unchanged directory, so with `webhook-routes-poll` on, a vault
outage at startup or during a reload clears on its own. On a reload, a live
optional route that fails with `WebhookEnvironmentError` keeps its endpoint while its entry is
unchanged, as route files do, but a missing key drops it. A required route
keeps serving on its old secret, because its failed reload changes nothing.
Without the poll, a route skipped on an outage comes back on the next reload or
restart. An entry skipped on an answer (a missing key) is not retried until a
reload. `--webhook` flags have no optional form, and route files refuse the
key.

**Route files.** A route can also come from a reviewed change to the repo: each
`*.yaml` or `*.yml` file at the top level of the webhook routes directory
(`--webhook-routes-dir`, default `webhook-routes/`) holds one mapping with the
`webhooks[]` fields (`src/serve/webhook_route_files.ts`). Code review on the
change is the gate: approving a route file approves its workflow, scheme and
secret reference, and its runs are authorized as `service:webhook` like any
other route. A route file's route must sit under `/hooks/`
(`fileRouteProblem` in `src/serve/webhook_route.ts`): not the bare prefix, with
no empty, `.` or `..` segments, and every segment made of letters, digits and
`-._~` only, so the route is its own canonical pathname. Serve answers no path
of its own under `/hooks/`, so a route file never shadows a serve route. Routes
from `serve.yaml` and `--webhook` have no such restriction. The secret must be
`@vault=<vault>:<key>`; a literal, `@env=` or `@file=` secret is refused.
Unknown keys, a symlink leaving the directory, anything but a regular file, a
file over 64 KiB, a YAML alias that repeats a mapping or list, parsed values
holding more text than the file itself (only aliases produce that; either can
expand to gigabytes when serve compares routes), nesting deeper than 32 levels,
and two files claiming one route (both are refused, each error naming the other
file) are refused too. Each file is judged and parsed on
its own, vault lookup and extension scheme resolution included, so a bad file is
refused alone with an error naming the file and route, and never stops serve or
the other routes. A failure about the environment rather than the file (a
configured vault that cannot answer, vaults that cannot be opened, a webhook type
lookup that throws) raises `WebhookEnvironmentError`
(`src/serve/webhook.ts`); on a reload a file that fails that way keeps its live
endpoint, with the secret resolved when it last loaded, as long as the same file
still holds the same route and an unchanged entry, and the reload reports it as
kept among its errors. A missing key in a reachable vault, a refused read, an
unconfigured vault, an empty value, an uninstalled scheme or an edited file still
refuses it, and at startup there is no live endpoint to keep, so an outage
refuses the file there too.

On a reload or a poll, a route file that loaded before also keeps its last good
route when an edit stops it loading (`keepLastGoodRouteFiles` in
`src/serve/webhook_route_files.ts`): bad YAML, a schema error, a literal secret,
a clash with a new file over its route, or an edited entry that fails to parse
for any reason. The file's last good entry is parsed again on each apply, so the
kept route (reason `last_good`) serves with a freshly resolved secret, or with
its old endpoint while the vault cannot answer, and the error says so.
Revocation still takes a route down: an unchanged file refused by an answer (a
missing key, a refused read, an untrusted or uninstalled scheme) is dropped, a
last good entry the vault or trust list now refuses is not kept, a deleted file
is removed, a file that now loads beats a kept route on the same path, and a
kept route whose scheme fails the trust list in force, or is no longer
installed, is dropped (`webhookSchemeKeepRefusal`); each such error says why
the last good route was not kept. A routes directory refused by placement (inside
extension code, `WebhookRoutesDirPlacementError`) loads no file routes; one that
cannot be read keeps every live file route on a reload or poll. Either is
reported once (`webhook_routes_dir_refused` at startup, a reload error), while
serve starts and operator routes still apply. A `serve.yaml` or `--webhook` route on the same
path wins, and the file route is reported as shadowed.
`buildWebhookRouteTable` (`src/serve/webhook_reload.ts`) builds the table at
startup and on every reload, where refused files come back as reload errors and
shadowed routes as warnings (the reload still succeeds and exits 0); at startup
they log as `webhook_route_file_refused` and `webhook_route_shadowed`, and a
skipped optional route as `webhook_route_skipped`. Route
files are read in flag mode too, where the flag routes stay fixed. Deleting a
file removes its route on the next reload. `swamp serve check-config` fails on a
refused route file and warns on a shadowed one; it does no vault lookup or
extension resolution, so a missing key or an uninstalled scheme is refused only
by serve, and it reports an unusable routes directory (`webhookRoutesDirError`
in `--json`) and fails without aborting. The extension-directory check runs on
every load, so a symlinked routes directory arriving with a reload is refused
too.

**Polling route files.** With `webhook-routes-poll` set, a `WebhookRoutesPoller`
(`src/serve/webhook_routes_poller.ts`) hashes the files the loader would read on
each tick (`snapshotWebhookRoutesDir`) and applies a change once two ticks see
the same snapshot, so a deploy caught mid-write waits a tick; it snapshots
again after applying and applies once more if a deploy landed during the load. Its first settled
snapshot is always applied, which catches an edit made between startup and the
first poll. It applies through the same updater as `swamp serve reload`
(`createWebhookRouteApplier`), keeping the live `serve.yaml` and `--webhook`
endpoints as they are, so a poll changes only file routes, never re-reads
`serve.yaml` and never resolves an operator secret (a vault outage on an
operator route cannot fail it).
Applies are serialized, so a reload and a poll never overwrite each other. A
snapshot error or a failing apply is reported in health and retried; a failing
apply stops after three attempts until the files change again. A route file
refused on an outage (`WebhookEnvironmentError`) leaves the snapshot unapplied,
so every poll applies it again until it loads, logging its errors once; audit
events compare refusals by file and route, so a varying error text does not
audit each retry. Every node polls
its own directory, since a follower forwards only routes in its own table.

Each apply that changes the live routes or the set of refused and kept files
writes a `webhook.routes.applied` audit event (`src/serve/webhook_route_audit.ts`,
category `admin`). Its detail names the trigger (`startup` is never audited;
`reload`, `signal` or `poll`) and the added, changed, removed, kept and refused
routes with their `file:<name>` sources, never a secret or a refusal message. A
reload over the serve socket names who asked, their client and source IP;
SIGHUP and polls are `system`.
The outcome is `failure` when files were refused or kept. Admin health carries
`webhookRouteFiles`: the directory, poll state (interval, last check, last
apply, last error; `null` when polling is off), the last apply and its trigger,
and the refused, kept and shadowed files; other readers never see it.

The loader never reads extension directories, and only serve's startup and
the reload updater register routes
(`integration/serve_webhook_route_files_rules_test.ts`), so pulling an extension
cannot open an endpoint.

**Extension scheme trust.** A route may use an extension type only when the
type is local (from the repository's own extension directories or a source
mount) or pulled from a trusted collective (`trustedCollectives`, see
[Trusted Collectives](extensions.md#trusted-collectives)). For a pulled type,
both the scheme's collective and the owning extension's collective must be
trusted; pulling or pinning an extension confers no trust. Whether a type is
pulled is decided on canonical, symlink-resolved paths
(`ExtensionLoader.isPulledSourcePath`), and a type with no recorded origin is
treated as pulled. The rule (`evaluateExtensionTypeTrust`,
`src/domain/extensions/extension_type_trust.ts`) is applied to every route source,
at startup and on reload, with an error naming the route, scheme and
collective and the `swamp extension trust add` fix. A refused `serve.yaml` or
`--webhook` route stops startup or fails the webhook part of a reload; a refused
route file is refused alone like any other bad file (it is not an environment
failure, so a reload does not keep an unchanged file's old endpoint, and a last
good route kept after an edit is dropped once its scheme is untrusted). It is applied again on every delivery against
the trust list in force, so a route whose collective leaves the list stops
serving even while a refused reload keeps the old route set; the caller gets
the generic `500` and nothing is queued. Every reload path refreshes the trust
list, so a change made with `swamp extension trust` reaches a running serve on
the next `swamp serve reload` or restart. Deliveries verified and queued before
a trust removal still run, and boot replay does not re-verify them.

An extension handler may also `transform` the payload body and `respond` with a
custom HTTP response, optionally without starting a run. Core keeps every
security decision: hooks run only after verification, `transform` sees only
redacted headers, and a missing type or failing hook returns a generic `500`
before anything is queued. Hooks run inline with no timeout.

Verified requests on every route join one queue (`WebhookService.processQueue`).
Up to `--max-concurrent-webhook-runs` entries run at once (default 1: one at a
time, in arrival order, so a delivery waits for every run queued ahead of it to
complete or suspend). Above 1, the service starts queued entries in arrival
order until the limit is reached, and each run that settles (succeeded, failed,
refused, suspended or cancelled) frees its slot for the next. Unlike the
scheduler there is no per-workflow exclusion: two deliveries to the same route
run together (swamp-club#3665), since holding back a run that is already
isolated from its sibling only adds delay. Shared state is still guarded where
it is mutated, by the per-step model lock, so two runs whose steps touch the
same behavior take turns at that step. A waiting step gives up after the lock
timeout (`SWAMP_LOCK_TIMEOUT_MS`, 60 s by default) and its run fails, so a
route whose step holds a behavior longer than that needs a higher timeout
before it is given a limit above 1. Raising the limit gives up arrival-order
execution; a workflow that relies on it (for example, publishing releases in
merge order) needs the default or its own ordering. Under the default, a
workflow that must start long work without holding the queue submits it with
`swamp workflow run --server --detach` and returns (swamp-club#1090).

Each launch starts detached from the request span and outside any vault
scope, whether it comes from a delivery, boot replay or a run that just
settled, so no run inherits another's trace or principal. Each webhook entry in
the health snapshot and the dashboard reports its queue state
(`WebhookService.queueStatus`): `active` (runs of that route in flight,
including ones waiting on a model lock), `queued` (deliveries waiting for a
slot), `oldestQueuedAt` and `lastQueueDelayMs` (enqueue-to-start delay of the
last run that started). A growing `queued` means the limit is the bottleneck;
a high `active` with slow progress means the runs themselves are waiting. The
state is per route, so the per-token health view filters it with its webhook.
The admin serve config reports the limit as `maxConcurrentWebhookRuns`.

A verified request becomes a pending run before it is answered, so a crash after
the answer never loses it (`src/serve/webhook.ts`; swamp-club#6532). What the
sender sees:

- **The entry is written:** 200 `queued`. The run starts after that. With a
  remote control plane the answer waits for this one write to the bucket, never
  for a publish.
- **The entry cannot be written:** 503 with `Retry-After`. Nothing is queued,
  the delivery claim is released, and `webhook_rejected` gives the reason.
- **The write takes longer than 5 s** (`PENDING_RUN_WRITE_TIMEOUT_MS`): the same
  503, since common senders stop waiting after 10 s. The write may still land,
  so serve deletes the entry once it settles, and shutdown waits for that within
  the same limit. If serve dies before it is deleted, the next serve runs it, and
  so does the sender's retry: this delivery can run twice.
- **A drain, a lost lead or a full queue arises during the write:** 503, and the
  entry is taken back.

So while the bucket is away webhooks are refused, not accepted on trust: a
sender that does not retry loses its delivery, and sees the error.

The delivery's receipt id is the pending-run id and the run id: every queued
response, including an extension `respond` that also enqueues, carries it in
an `X-Swamp-Run-Id` header, and a replay starts the run under the same id. The
id is a correlation id, not proof a run exists: a refused run creates no
record, and `webhook_denied` and its audit entry name the id instead. If a run
with that id already exists, the run starts under a fresh id. The JSON body
stays `{"status":"queued","workflow":…}`. Each
run acts as the built-in `service:webhook` principal, recorded as its
`initiatedBy`, and is authorized when it starts executing. The sender's
response does not change: a refused run was already acknowledged as queued, and
emits `webhook_denied`. Starts and pre-queue rejections are audited as
`workflow.webhook.fire` and `workflow.webhook.rejected`.
Secrets may be `@env=VAR`, `@file=/path` or `@vault=<vault>:<key>` references,
resolved at startup and again on hot-reload.

**Workers.** Steps whose behavior type cannot load locally, or every step under
`--remote-only`, go to enrolled workers through the worker gateway
(`src/serve/worker_gateway.ts`, `src/serve/dispatch_service.ts`).
[remote-execution](../enablers/remote-execution.md) specifies the lease,
capability and data-plane contracts.

**Worker readiness.** A serve that needs workers to run steps (under
`--remote-only`, or with `--min-workers` set) counts the workers that can take
a step: connected and idle or busy, never unverified, draining or disconnected
(`src/serve/worker_readiness.ts`). Fewer than the minimum (1 under
`--remote-only` when unset) puts an unhealthy `workers` component in the health
snapshot, so health reads `degraded` and `health.transition` is audited.
Components are admin-only, so other readers learn no count. A remote-only serve
reads `degraded` at boot and after each restart until its workers re-enroll.
A team follower carries no `workers` component: a worker that connects to it is
relayed to the leader's pool. `/ready` stays out of it on purpose: workers
enroll through the same listener a load balancer keeps in rotation by
`/ready`, so a `/ready` that failed for want of workers would drop the node and
keep the workers from ever reaching it. `GET /ready/workers` answers the
question for monitors and updaters instead, and exists only while
`--min-workers` is set.

## High availability

HA is not a mode you switch on. Serve works this way whenever the datastore
offers a remote control plane. Each process gets a fresh `crypto.randomUUID()`
as its instance id. The coordination records:

| Key                                         | Writer / cadence                                                | Reader                                                                     |
| ------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `heartbeats/<instanceId>`                   | `InstanceHeartbeatService` every 30 s; deleted on clean stop, or replaced by a stopped record (`stoppedAt`) when the stop could not push its interrupted runs | Reconciliation (stale after 90 s, or at once when stopped), `run.attach`, run cancel and `run.doctor`, continuation claims, signal starts with no run record, `/api/v1/cluster/instances` (`stopped`) |
| `active-runs/<instanceId>/<runId>`          | `writeActiveRun` on run start, deleted on finish                | `run.attach` from another instance; swept when the owner is declared dead |
| `pending-runs/<id>`                         | Cron and webhook triggers, dual-written with the SQLite tracker | `replayPendingRuns` at boot and on the sweep; removed once the run is saved |
| `fire-records/<workflowId>/<time>`          | `putIfAbsent` by whichever instance wins the cron fire          | Reaper (4 h TTL)                                                           |
| `claims/reconcile-instance/<instanceId>`    | `putIfAbsent` by the instance that will reap a dead peer        | `cleanupExpiredClaims` (5 min TTL)                                         |
| `waits/<waitId>`                            | The executor, when a `wait_for_signal` step starts waiting      | `workflow signal`, `workflow waits`; removed when the run ends            |
| `wait-outcomes/<waitId>`                    | `putIfAbsent` by whichever of a signal, a timeout or a cancel settles the wait first | The resume that applies it; removed with the run record |
| `wait-keys/<workflowId>/<key>/<generation>` | `putIfAbsent` by a `wait_for_signal` step that declares a `key`, before it registers its wait; a release by whoever removes the highest claim | The next step that claims the key; removed with the run record, or with the workflow |
| `wait-pending/<workflowId>/<key>/<slot>/<number>` | `putIfAbsent` by a signal by key that finds no open wait on a step with `acceptEarly`; a lapse by the sweep over one no wait took | The step that claims the slot, and whoever settles its wait; removed with the claim, or with the workflow |
| `wait-keys/<workflowId>/<key>/s-<hash>/<generation>`, `wait-pending/<workflowId>/<key>/s-<hash>/<slot>/<number>` | The two rows above, for a step that sets `scope`: one set of records per scope | As above; a lapse of a scope no wait claimed goes a day after it was written |
| `signal-starts/<workflowId>/<key>/[s-<hash>/]<generation>` | `putIfAbsent` by a signal that starts a run; an end by whoever releases the item | The next signal for the item, and the sweep, which removes an item's records 7 days after it ended; removed with the workflow |
| `signal-open/<workflowId>/<key>/[s-<hash>/]<generation>` | The serve that claimed the item, and the sweep where one is missing | The count behind the limit on open items; removed when the item ends, or with the workflow |
| `signal-start-floors/<workflowId>/<floor>` | The sweep, before it removes an item's records | A signal for an item with no records, which starts above the highest; the newest few are kept, and all go with the workflow |
| `signal-start-payloads/<workflowId>/<runId>` | The serve that claimed the item, right after the claim | The sweep that starts a lost run again; removed once the run is saved, or with the workflow |
| `token-secrets/*`                           | `ControlPlaneVaultProvider`; `encryption-key` is the co-located key, or a marker with `token-secrets` set | Token auth on every instance                                               |

**Boot.** Before accepting traffic an instance
(`src/serve/boot_reconciliation.ts`):

1. Pulls the remote datastore into its local cache (`hydrateLocalCache`,
   bounded by `--hydration-timeout`). A failed pull is logged and the instance
   starts on what its cache holds, except under `managedConfig`: there it is
   tried three times, each with the full timeout and resuming from the files
   already downloaded, and a third failure stops startup.
2. Migrates root-level control records into the configured namespace, once.
3. Sweeps stale worker leases and dispatches.
4. Reaps runs whose owning PID or heartbeat is gone
   (`RunTrackerStore.reapStaleRuns` / `reapDeadProcessRuns`). A run whose
   owner left a stopped heartbeat counts as gone. On a synced datastore the
   reap pushes what it interrupted, and pushes once when the previous
   shutdown in this checkout left `.swamp/serve-unpushed-interrupts.json`. It
   reads each run that file names by id, since the status index does not
   notice a pull that put a record back to `running`, or to `suspended` with
   cut-off work in it, and removes the file
   once the push lands (`pushSettledAtBoot`,
   `src/serve/unpushed_interrupts.ts`, swamp-club#3958). Where heartbeats are
   written, a tracker row of one instance is not trusted for a record another
   instance now owns, as after a peer resumed the run; that run is judged by
   its owner's heartbeat. The push's 30 s deadline covers the wait for the
   shared sync gate too. A run whose owner, in another container or on another
   host, stopped too recently to read as gone is settled after boot by
   `LeftRunSweep` (see [run tracker](../enablers/run-tracker.md)).
5. Runs one `reconcileRemoteInterruptedRuns` pass if a remote control plane
   exists.
6. Replays pending runs whose trigger is still configured.

Only then does `/ready` return 200. The listener opens before steps 5 and 6,
so until they finish a run start or resume is refused with `not_ready`: an
error frame carrying `retryAfterSeconds: 2`, or 503 with `Retry-After: 2` on
the action route and to a verified webhook delivery (`ServeAdmission`,
`src/serve/serve_admission.ts`). Approve, reject and signal are taken. A team
follower passes requests on to its leader as before. With `--reuse-port` the
listener opens only after step 6.

A team follower's copy cannot check a credential until its first catch-up, so
it holds authorization until admission opens, and through a drain that begins
earlier. While held, every WebSocket upgrade, write, and request that carries
a credential (an `Authorization` header, a bearer subprotocol, a `token`
parameter, the team peer header) or targets `/api/` or `/auth/` other than
`/auth/info` is answered 503 `not_ready` with `Retry-After: 2`. The answer is
decided from the request's shape before any credential is read, so it is the
same for a valid and an invalid token, and it never counts toward the
failed-attempt or IP-burst limits (`refusedUnauthorizable`). The worker data
plane, webhook deliveries to a configured endpoint and federation requests
still pass on to the leader, which checks them. Clients retry `not_ready` for
about 30 s; a first catch-up has no time bound, and `/ready` stays 503 until it
ends. A serve host's workspace is the exception: with no connection to its
leader after 30 s it exits 75, and the host retries it.

An admitted follower is held the same way while its read model settles: after a
restore that moved it, a replay re-applies every commit in order, so until a
catch-up completes, its rows show an older point in history, revocations
undone. The hold follows the read model's stored state, not one call (state not
complete, a replay or partition repair pending: `settlingCause`), so a replay
resumed after a failure, the lease take's follow path and a takeover's rebuild
before the role flips are all held. While held the node answers 503 `not_ready`
("rebuilding its copy"), `/ready` answers 503 `read_model_replaying`, reads are
refused as stale, token-session and worker-token revalidation stop mid-pass,
and its commit effects reload everything once it has settled; until that reload
succeeds it stays held. A single node and a leader are never held. Requests
already admitted when a replay begins, and sockets already open, are not cut
off.

**Steady state.** Every 60 s (plus up to 500 ms jitter),
`reconcileRemoteInterruptedRuns` lists heartbeats and claims each stale peer. A
stopped heartbeat is stale at once. It marks that peer's `running` tracker rows
`interrupted` with reason `remote_instance_dead`, interrupts its YAML
workflow-run records and deletes its `active-runs/` records. Only then does it
remove the heartbeat, so a crash mid-reconcile leaves the heartbeat for another
instance once the claim expires. A `suspended` run is interrupted too, but only
when the peer's own `active-runs/` records name it and the shutdown rule for
suspended runs (below) finds cut-off work in it: a suspended record can still
name an instance that no longer drives it.

This instance's cache holds a peer's run only if it hydrated after the run
started: the runtime data poller pulls `data/` and `auto-definitions/`, never
run records. So before deleting the claimed peer's `active-runs/` records the
pass reads them; a scheduled run's record names its workflow only by name,
which is resolved. Each workflow run they name that the cache lacks is brought
from the datastore (`hydrateFile`, in the pull lane of the shared sync gate;
one 10 s deadline covers the wait for the lane and the fetch). A record the cache already holds is never replaced: a
restarted checkout claims its own previous instance, whose unpushed interrupt
is in the cache. The pass interrupts those runs with the ones the cache held,
and on a synced datastore pushes once what it interrupted (swamp-club#3958). An
instance whose records could not be read, or one of whose runs could not be
fetched, keeps its `active-runs/` records and heartbeat, and its claim is
released, so a later pass, here or on a peer, reconciles it again. Failed passes
are counted under `claims/reconcile-attempts/<instanceId>`; after five, the
instance is cleaned up anyway and the run is named in an error, for
`swamp workflow cancel` to settle. A count no pass has renewed for an hour is
removed by `cleanupExpiredClaims`.

The run tracker is local and a run record is not pushed until the run ends, so
the claiming peer finds nothing to interrupt for a run that crashed mid-step,
and still deletes the heartbeat. Each pass, at boot and in steady state,
therefore also interrupts the local runs of an instance that has no heartbeat at
all (`goneInstanceIds`). Such an instance counts as gone when every `running`
tracker row it left is either owned on this host by a dead pid, or has not been
refreshed for longer than `--stale-ttl` (or 60 s, two refreshes of a tracker
row, if that is longer). A row is judged on its age when its pid cannot be
checked: it is owned on another host, or it carries this process's own pid. A
restarted container reuses its pid, but so does a live sibling container with
the same hostname, so the pid alone decides nothing; such a run is interrupted
once the wait has passed, not at boot. The wait also covers a live instance that
shares the tracker and has started listening but not yet written its first
heartbeat. Nothing is claimed or deleted for a gone instance. A pid that is not
this process's own is checked against this host's process table, so containers
that share a tracker volume should still have distinct hostnames.

For a dead instance's method-run rows, claimed or gone, the pass cancels the
method run's output record before it settles the row. A row whose output could
not be cancelled is marked `interrupted` but left unsettled.

When the datastore manages config, a `ConfigPoller` pulls `.swamp/config/` every
`--datastore-poll-interval` (default 30 s) and checks the extension lockfile. The `AccessDataPoller` pulls grants
and groups at the same interval, or on a v2 filesystem datastore checks the
shared grant and group directories for peers' changes.

**What does not replicate.** The `ActiveRunRegistry`, its event buffers, the
worker session pool, rate-limiter buckets and the policy snapshot are
per-process memory. Clients can attach to a run's events only on the executing
instance. The control plane records which instance owns a run, not its events.
Grants replicate as data, but each instance loads its snapshot on its own poll.
Instances may therefore see a grant change up to one poll interval apart (30 s
by default).

Extension registries are indexed at startup. With `--hot-reload`, an
extension pull, update, install or rm made through serve (`--server`) reloads
the instance that ran it once the change is on disk, and the response reports
the outcome (swamp-club#3594). Without `--hot-reload`, that instance keeps
running the old code until it restarts, and a dispatch of a changed type is
refused rather than shipping workers code serve does not run (see
[remote-execution](../enablers/remote-execution.md#shipping-extension-code)).
With `managedConfig` active, the
config poller runs even without a sync service. After each pull of `config/` it
hashes the config-tier lockfile and calls `performServeReload` when the hash
differs from the last one it acted on. The baseline is the hash at boot. Before
that reload it fetches, by the boot restore's rule (below), every pinned
extension the instance lacks or holds at another version, so a node that did
not take a peer's `extension pull`, `update` or pin gets its sources too
(swamp-club#5958). So a peer's `extension pull`, `update`, `rm` or pin reloads
every instance within one poll interval. So does a CLI extension write on the
same host, or the instance's own extension handler. A follower refuses
`swamp serve reload` (`serve_not_leader`); it catches up through this poller
instead, so the reload the CLI suggests after a `--server` extension write only
makes the leader take the change sooner. Definition-only changes (e.g. a behavior YAML
edit) invalidate catalogs but do not reload extension registries. A reload that
overlaps another (`Reload already in progress`) is retried on the next poll. A
failed reload is retried up to three times per lockfile version.

Every reload first unregisters the types of pulled extensions that are no longer
installed (swamp-club#2742). Serve records which types each installed pulled
extension registered, at boot and after every reload, because on the instance
that ran `rm` the catalog rows and files are already gone. The boot record is
taken at the poller's lockfile baseline and again after the startup registry
load, which is when an extension-backed datastore repairs the catalog. A pulled
extension counts as installed when the config-tier lockfile or the transitional
in-repo lockfile lists it, or, on an extension-backed datastore, when it is a
datastore extension found on disk. This follows the startup reconcile's orphan
rule, except that the reconcile spares on-disk datastore sources by directory
and the sweep spares the whole extension. Only sources under the extension's own
directory in the pulled root are considered, so local and source-mounted
extensions are never swept, whatever their name. A missing lockfile skips the
sweep until the next poll, because it reads as no entries and removing the last
extension leaves an empty file. On a peer, the reload also retires the removed
extension's catalog rows, so the loader cannot register them again. The peer's
files stay in its pulled root until swamp-club#2612. A type that another
extension or a local source still provides stays registered. The record also
lists the behavior types each extension's add-ons extend, and the sweep detaches
the members those add-ons attached to built-in and local types, which the
reload never re-registers (swamp-club#2745). Only the removed extension's
members go; the base type and other add-ons stay, and a member name the removed
add-on had won is attached again from the add-on that ranks next. If one
extension
fails to unregister (for example, the pulled-extensions lock times out), the
next reload retries it. `sweepRemovedPulledExtensions` in
`src/serve/extension_reload.ts` implements this.

Built-in types are never touched by either step (swamp-club#2746). A pulled row
whose type has the name of a built-in behavior, vault, datastore or report type
is skipped when the reload re-registers pulled types, with a warning, so the
built-in and the add-ons attached to it stay in place. The sweep never
unregisters a built-in type, since built-ins have no catalog rows to show that
something still provides them. Control-plane types are built in, so a pulled
extension can never replace them either. The loader likewise never stamps a
pulled source's fingerprint onto a built-in behavior type, so provenance always
names the code that ran.

Installed add-ons go the other way. After re-registering pulled types, the
reload attaches every pulled add-on whose target behavior type is registered
(`attachPulledAddOns`). A built-in or local type the reload never re-registers
gains the add-on's members without a restart, even if serve had already used
that type (swamp-club#2846). Lazy targets attach their add-ons when they load,
control-plane types are never extended, and add-ons already attached are
skipped.

The reload re-bundles from the instance's own pulled root. Extension sources are
not pushed (each repo keeps them in its own pulled root until swamp-club#2612),
so each instance fetches a peer's new or changed extension from the registry
before its reload. A fetch that fails (registry unreachable, checksum mismatch)
fails that reload, which the poller retries like any failed reload, up to three
times per lockfile version; what is on disk still loads, and an older version
stays in place until the pinned one arrives or, once the retries are spent,
until the next lockfile change or a restart. The failure's remedy
(`POLLER_RESTORE_REMEDY`) names those two ways, not `extension install
--server`, which lands on the leader and never reaches a follower's tree. The
restore holds the extension mutation chain while it downloads, so an
auto-install or source refresh on that instance waits for it.

**Boot restore.** An instance that starts on an empty disk gets the config-tier
lockfile from the boot config pull but none of the pulled sources. Between that
pull and loading extensions, a managed-config serve reinstalls every team entry
whose files are all absent, or whose manifest names another version than the
pin (`restorePinnedExtensions`, `src/cli/managed_config_sync.ts`). A tree of the
pinned version with files missing is left alone, as it may hold local edits.
The config poller runs the same restore on each lockfile change. It uses `extensionInstall`'s restore mode, so
it fetches the pinned version and checksum, opens no lockfile transaction,
needs no writer lease and keeps the pinned entries as they are. A follower
therefore restores while the leader holds the lease. The restore runs before the
boot workflow scan, so the extension's workflows are found from the first
request. Serve does not listen until the restore ends, so a registry lookup or
checksum call (retries included) unanswered for `PINNED_RESTORE_REQUEST_MS` (20
seconds) ends the whole restore: the remaining extensions fail at once rather
than each spending its own retry budget, so an unreachable or hanging registry
delays boot by about that much however many extensions are missing. Only stalls
count, so a registry that answers slowly is waited for however long the restore
takes in all. An archive download is not held to that limit, since a large one
on a slow link may take longer while still progressing; it keeps the client's
own per-attempt timeout, and a stall elsewhere still cancels it. A failed or
stopped restore is a warning and serve still boots. The registry is asked even
for an archive already in the local cache, since its checksum answer is the
access and yank check. After boot, an auto-resolver install also rescans
extension workflow dirs (`setAfterInstall`), so a workflow from an extension
installed for one of its behavior types becomes findable without a reload.

**Rolling restart.** On SIGTERM an instance stops accepting triggers: `/ready`
returns 503 `shutting_down`, webhook deliveries get 503 with `Retry-After: 5`,
run starts and resumes get `draining` (`retryAfterSeconds: 5` on the error
frame, 503 `shutting_down` with `Retry-After: 5` on the action route), and the
scheduler stops. `/ready`, webhook intake and run admission switch together,
before shutdown awaits anything, so no trigger is acknowledged after `/ready`
reports `shutting_down`; on a team, webhook intake differs (see "Rolling a
team" below). Approve, reject and signal are still recorded; the
continuation sweep resumes their runs after the restart. The listener stays
open until the in-flight runs have drained and `--shutdown-listener-grace`
(default 1 s) has passed since SIGTERM, then closes; the stages after the drain
run meanwhile, so the grace does not lengthen shutdown. Closing it sends every
open WebSocket a 1001 close, which is why it waits for the drain: a client
streaming a draining run keeps its events until the run ends, and a worker
keeps the socket its dispatches use. Queued webhook and cron runs stay in the run tracker
for the next boot to replay. In-flight webhook (every in-flight
run, up to `--max-concurrent-webhook-runs`), cron (every in-flight
scheduled run, up to `--max-concurrent-scheduled-runs`) and API runs then drain
together against one `--shutdown-drain-timeout` deadline (default 30 s,
`runShutdownDrain` in `src/serve/shutdown_drain.ts`). With a drain timeout
above 0, continuation claims a later process can continue a parked run
through, and run records that process reads current (a filesystem or v3
datastore, not a synced copy that falls behind after boot;
`parkedRunsAreContinuable` and `handsOverRuns`, otherwise runs drain to
completion as they always did), the drain is a handover (swamp-club#4737): before it begins, serve
fires its `ServeHandover` (`src/serve/serve_handover.ts`) and the dispatch
service's `beginHandover`, so no run starts new work (a step, a guard, a job,
a forEach iteration, a fan-out lane, a nested run's step) while the steps in
flight finish. A workflow step still queued for a worker is withdrawn and goes
back to pending; one a worker took runs on. Each run then parks at that step
boundary: its record reads `interrupted` with reason `server_restart`, no step
`unknown`, the parking process (instance, pid, host) and its stream's last
event seq in its tags, and it is stamped `continuableSince`. A run suspended
on a gate, signal or nested run is left suspended. A parked run's stream gets
no terminal frame, so an attached `--server` client reattaches when the
listener closes (and times what it shows from serve's `at` stamps, not from
when the replay arrived, using the record's `startedAt` only to recognise a
start the continued run sends again), and a `parked/<runId>` marker in the
control-plane store lists it for a process that booted before this one exits.
The next process
continues it under the same id once the parker is gone, judged as queued-run
replay judges an owner (pid on the same host, else heartbeat), at boot, on
promotion, or on the continuation sweep that reads the markers. Until then
`run.attach` for it answers `run.elsewhere` naming the new instance (after the
same authorization as any attach, and not once serve has refused the run), and the continued run's events start above
the parked stream's last seq, so the client skips none. Whatever is still running at the deadline is
aborted, webhook, cron and API runs at once, and all share 5 s more
(`SHUTDOWN_ABORT_GRACE_MS`): the webhook and scheduler services' `stop()` wait
no longer than that, and a run still going after it is reported anyway and
keeps the v3 writer markers. A run a user cancelled before the shutdown, from
any of the three sources, is still running its cleanup, which the handover does
not hold: its cleanup steps and jobs start as on a cancel with no shutdown, since
a cancelled run is never parked. While one is in flight
its source waits longer (`stopGraceFor`): up to the cleanup grace (30 s), but
never more than what is left of the shutdown deadline once the drain ends, less
the 5 s abort grace and the 5 s interrupted-run push (`cleanupGraceWithin`), so
shutdown still fits the pod grace period. Such a run is never marked
`interrupted`. A cleanup that
outlasts the wait is cut off, and the source reports the run as
`cancelledBeforeShutdown`, so `interruptShutdownRuns` saves its record
`cancelled` (behind the same write fence) rather than leaving it `running` for
the next boot to reap as crashed and offer for recovery. The abort is a `RunInterruption`
(`src/domain/workflows/run_interruption.ts`), not a cancellation: the run is
to be continued, so no `always`, `completed` or `failed` cleanup step or job
starts, work the abort never started is settled for the resume to reopen, and
the in-flight step is stopped (swamp-club#4763). It marks aborted workflow runs
`interrupted("server_shutdown")` in the run repository and, on a remote
datastore, pushes those records under the shared sync gate
(`interruptShutdownRuns` in `src/serve/shutdown_interrupt.ts`,
swamp-club#3252). That covers API runs and webhook and cron runs alike: the
webhook and scheduler services' `stop()` report the runs they abort, and
`runShutdownDrain` returns them beside the registry's, so a run cut off by a
restart is recoverable however it started (swamp-club#4656). Each such run is
stamped `continuableSince`, and the next boot (or a new leader) continues it by
itself when every step the abort cut off has a guard (swamp-club#4693, see
Automatic continuation under Recovery in `design/primitives/workflows.md`). A run a user or a
webhook cancel request cancelled before the abort is not reported and stays
`cancelled`. A run can also be `suspended` when the abort reaches it: one job
waits for an approval or a signal while a step of another is in flight. Such a
run is interrupted when a step of its own was cut off, or when a nested run it
waits on was, at any depth (`suspendedOverCutOff`); one that only waits is left
as it is. A nested child that suspends after the abort keeps its parent's step
waiting on it, so the resume adopts that child. Shutdown loads the runs with one
scan of the running, cancelled and suspended runs started since the earliest of their starts, less 60 s. That scan filters on a
record's first start, which a resume (manual, past an approval gate, or an
automatic continuation) can predate by far, so a run the scan missed is read
by its id; without that, a run resumed long after it began ended `cancelled`
at a shutdown rather than `interrupted` (swamp-club#4802). Before it loads them
it closes their run write fence
(`ServeRunWriteFence`, `src/serve/run_write_fence.ts`) and waits up to 2 s for
a save already under way. An executor can outlive the abort grace, as one whose
remote step answers after the abort does; with the fence closed it can no
longer save its `running` copy over the interrupted record (swamp-club#4101).
A save that outlasts the wait checks the fence again just before its write, so
only a write already begun can land locally, which the warning at the 2 s
deadline reports. Once shutdown has saved a run's record it takes the run over,
and a commit of the executor's on v3 (an in-flight or trailing checkpoint, or
one retried at the end commit) is withdrawn instead of landing after shutdown's
(swamp-club#4171). A run shutdown leaves alone because it already ended is not
taken over, so its executor's final record still commits. A scheduler turned
on by a reload first replays the cron runs it left pending; shutdown aborts
that replay and waits for it at most 15 s (`REPLAY_SETTLE_TIMEOUT_MS`,
`src/serve/scheduled_execution_lifecycle.ts`). Its control-plane gets take the
abort signal, a listing does not and is cut off by the 15 s bound, and once
aborted the replay queues and deletes nothing, so the runs stay pending for
the next start (swamp-club#4660).
Shutdown does not track the child runs of nested workflows, but a child in
flight takes its parent's interruption and starts no cleanup either
(swamp-club#4802). Shutdown finds each child an interrupted run's workflow step
started among the runs it loaded, through the child's `parentRun` link
(`WorkflowRun.startedByStepOf`). A child still running, cancelled with the
shutdown's reason, or suspended over cut-off work, is cut off. A child a user cancelled, or one an earlier
attempt of the step started, is left alone, and the parent's resume re-runs
that step. For each cut-off child, the parent's step is parked waiting on the
child (`WorkflowRun.awaitCutOffNestedRun`, which sets the step's `nestedRun`
link) before the parent is saved. Only once the parent is saved is the
child's fence closed; the child is then re-read, interrupted and made
continuable, and saved, with grandchildren handled the same way below it.
Each run is saved once. A parent whose save fails leaves its children
unfenced and untouched, and a child save that fails leaves the parent's
resume failing the step from the child's `cancelled` record rather than
starting a second child, with the child's tracker row settled. A
child that cannot be read again is interrupted from the copy loaded before
its fence closed. A child that finished while its fence waited keeps its
outcome, which the parent's resume adopts. All fence waits, top-level and
child, share one 2 s budget.
Cut-off children are counted with the interrupted runs: their tracker rows
settle `interrupted`, `--json` prints a `status: interrupted` line for each,
and they join the unpushed list. A peer that settles this instance from its
control-plane records sees only the top-level runs. The interrupted parent
then waits on its child as on a child suspended at a gate. Automatic
continuation continues a child whose cut-off steps are guarded, and continues
the parent once the child finishes (`nested_run_unsettled` is judged again).
Otherwise an operator recovers and resumes the child, then resumes the parent,
which adopts the child's outcome; the child's cleanup runs only if its resume
fails. Cancelling the recovered parent instead reports the interrupted child
among its detached nested runs, and the child is cancelled as orphaned when it
is next recovered. One 5 s deadline bounds the gate wait and the push together;
a push that fails or misses it is logged as a warning, and the datastore keeps
the run's last pushed status until a later write settles it. On a v3
datastore the interrupted records are committed rather than pushed, and a
commit stores its content in the bucket before it commits locally, so the
same 5 s bounds it (swamp-club#3961). A commit that misses is left to land
until the datastore closes, and is handled as a failed push: the runs are
recorded for the next start, which commits them in its boot reap and then
clears the record, and the stopped heartbeat lets a leader instance settle
them meanwhile (swamp-club#3962). Shutdown completes
those runs' tracker rows as `interrupted` (`server_shutdown`), so the next boot
does not skip them as still running. A row the run itself completed as
`cancelled` when it settled from the abort is moved to `interrupted` too
(`interruptCancelled`): resume reactivates only a suspended, failed or
interrupted row, so a `cancelled` one would stay terminal under the resumed
run. When the push fails, the runs are recorded
in `.swamp/serve-unpushed-interrupts.json` for the next start in this checkout
to push, `--json` mode prints
`{"status":"interrupt_push_failed","runIds":[…]}`, and the instance writes a
stopped heartbeat in place of deleting it, so a peer reconciles it at once.
Before that it writes the runs' `active-runs/` records back, since a run that
ended in the abort grace deleted its own and a peer finds the runs through them
(`stopHeartbeatAtShutdown`). Each of the two writes is bounded by 5 s; if the
heartbeat write fails, the last heartbeat is left to go stale
(swamp-club#3958). A step the abort stopped in flight is recorded `unknown` on
the interrupted run, so `swamp workflow recover` reopens it (swamp-club#3369).
Otherwise it deletes its heartbeat. On v3 it then stops its sidecar upkeep,
syncs the replica one last time and releases its writer lease
(`design/enablers/datastore-litestream.md`), and it exits.

Every stage after the drain runs in turn through `ShutdownStages`
(`src/serve/shutdown_stages.ts`, swamp-club#4286) against one shutdown
deadline: the drain timeout plus 22 s from SIGTERM (`ShutdownDeadline` in
`src/serve/shutdown_deadline.ts`, swamp-club#3961). A stage that only stops
background work (worker and server-token GC, the pollers, revalidation, the
run-index warm-up, and retention GC off v3) gets what is left, nothing once it
is spent. A stage that writes state other processes rely on (the datastore API
lock release, the final telemetry flush, the audit flush and close) gets what
is left and at least 0.5 s. A stage still running at the deadline is logged by
name as a warning and left behind for process exit to end; one past 1 s is
logged as still waiting, and one that throws is logged without skipping the
stages after it. Some stages are awaited, never cut off. The interrupt push,
the stopped heartbeat and the v3 replication stop cap themselves from the
deadline. The continuation sweep must finish before the stopped heartbeat, so
a claim it holds is never a gone instance's. On v3, the maintenance tick,
retention GC, leadership and commit effects must finish before the closing
compaction and writer-lease release, which a chunk sweep or promotion still in
flight must never overlap. They cap themselves instead (swamp-club#4327):
stopping the maintenance timer or retention GC aborts a compaction or chunk
sweep in flight, which ends at its next batch or storage call, and a retention
pass waiting on a tick gives up; a stopped leadership tick neither promotes nor
restores, a promotion already running skips its remaining steps and never
takes the leader role, and a commit-effects pass ends at its next page. Before
the shutdown deadline was added, a bucket that held each write 15 s kept a v3
serve shutting down for 97 s with the default 30 s drain, and a background pass
stalled on a large datastore held shutdown for minutes after the drain. Set
the pod's `terminationGracePeriodSeconds` above the drain timeout plus about
25 s (the 22 s shutdown deadline after the drain, covering the 5 s abort
grace, up to 2 s for the write fence, the 5 s interrupt push or commit and,
when that misses, 5 s each for the active-run records and the stopped
heartbeat, and on v3 the closing sync and lease release from what is left,
plus the 0.5 s floors of the stages above and of the closing sync and lease
release), and use a `preStop` sleep so traffic leaves the
Service endpoints before SIGTERM:
senders that do not retry on 503 lose deliveries that arrive while the
instance drains, and while a single instance starts. Set the grace above the
load balancer's health-check interval times its failure threshold, or keep a
`preStop` sleep that covers it.

**Heap pressure.** An extension version a reload replaced is freed once nothing
uses it (see
[Replaced bundle versions](../enablers/remote-execution.md#replaced-bundle-versions)).
An extension that keeps its own old versions, such as one that leaves a timer
running, still fills the heap, and serve would end in a V8 out-of-memory abort
with no drain (swamp-club#6383). As the safety net, `HeapPressureMonitor`
(`src/serve/heap_pressure_monitor.ts`) checks every 5 s once serve is ready and
judges the live heap against the old generation's limit, V8's `heap_size_limit`
less 96 MiB for the young generation (`src/serve/heap_pressure.ts`):

| Level | From | What serve does |
| --- | --- | --- |
| `warning` | 75% | Logs one warning |
| `critical` | 85% | With `--restart-on-heap-pressure`, waits for its turn, then restarts |
| `urgent` | 92% | With `--restart-on-heap-pressure`, restarts without a turn |

The heap in use counts garbage V8 has not collected yet, so the live heap is
read after a forced collection (`src/infrastructure/runtime/live_heap.ts`),
which blocks serve for up to about 350 ms per GB. One is forced only when the
heap in use is past 75% and a bundle was replaced since the last one, and the
next waits 20 times as long as the last took. A serve that never replaces a
bundle therefore never pays for one. If that collection freed every replaced
version, serve is not under pressure whatever else fills its heap: a restart
would not help it. With one still in memory, the live heap counts everything in
it, what runs hold in memory included.

The restart is the shutdown SIGTERM starts, with the same drain and handover, then
exit code 75 (`SAFE_RESTART_EXIT_CODE`), as when a leader loses the lead. In a
team, upgrade every node before adding the key to a version 2 `serve.yaml`. A
shutdown already under way is never turned into a restart. Nodes sharing a
control plane load the same changes and fill up together, so they take turns:
one claim per time window under `restart-turns/` (`src/serve/restart_turn.ts`),
a window being the drain timeout plus 3 minutes and at least 5. A burst of
reloads that takes several nodes from critical to urgent inside one window
restarts them together, still with a drain.

Admin health shows the reading as `memory` (`pressure`, `liveHeapBytes` and
when it was read, `heapUsedBytes`, `heapLimitBytes`, `rssBytes`,
`loadedBundleVersions` and `replacedBundleVersions`, which count versions still
in memory) and as a `heap` component,
unhealthy from `warning` on, so health reads degraded and the
`health.transition` audit event fires. `/ready` and `/health` do not change.

The heap limit itself cannot be set: a compiled binary ignores
`DENO_V8_FLAGS` and `NODE_OPTIONS`. In a container V8 takes about half the
memory limit, so raising that limit raises it.

An overlapping restart needs no load balancer on Linux: start the new process
with `--reuse-port` beside the old one, wait for its `/ready`, then stop the
old one. The new process listens only once ready, and the old one closes its
listener as soon as its runs drain (the grace is 0 with `--reuse-port`).
Connections that land on the old process during its drain get the refusals
above: `swamp … --server` and `packages/client` retry them, while a webhook
sender must retry on 503. Each queued webhook and cron run names the process that queued it
(instance id, pid and host identity), so a starting process leaves a run whose
owner still lives to that owner (on this host by its pid, elsewhere by a fresh
heartbeat). Every 5 s for as long as it runs, it reads this checkout's queued
runs again and replays those whose owner has gone, including runs a peer
queued after this process started; a run it replays becomes its own
(`src/serve/pending_run_owner.ts`). Step leases, queued dispatches and
worker records name their owner the same way, so the starting process's boot
sweep leaves the old one's in-flight steps alone and settles them on that 5 s
pass once it is gone (see "Boot reconciliation" in
`design/enablers/remote-execution.md`). Cron fires are claimed once across the
processes sharing a repository (`fire-records/` with `putIfAbsent`). Runs queued by
an older serve name no owner and are replayed at boot as before. Without a
remote control plane there are no heartbeats, so a run whose owner sits on
another host (another container sharing the checkout) is replayed at boot as
before and left alone by the sweep. An owner whose pid an unrelated process has
since taken counts as alive until that process exits; the sweep's control-plane
calls are bounded, and shutdown waits for a pass in flight only within its
deadline. Two processes on one v3 datastore cannot overlap as one serve,
since both would need the writer lease; on v3 a restart without downtime is a
team rolled one node at a time.

**What started a run is kept until the run is saved** (swamp-club#6532): a
queued webhook or cron entry, and a signal's payload. An entry is an object of
its own in the control plane, so deleting it counts at once, while a run's
record on S3 or GCS counts only under a published head. Deleting first left a
crash in between with neither. Saved means that a published head covers the
record, or that it is committed where nothing replicates. A commit that failed
or was refused never counts, even when the run goes on without it.
`WorkflowRunCheckpointer` reports it once and `executeWorkflowWithLocks` passes
it on as `onAccepted`. A run that is refused, is cancelled by a user or fails
before it has a record is over, and its entry goes too, or every start would
fail it again. One that shutdown, a lost lease or an unreachable datastore
stopped keeps its entry.

- **An entry's id is its run's id,** for cron runs too, and such a run is never
  started under another id (`runIdRequired`).
- **Replay looks for the run first.** Recorded: the entry is dropped, once that
  record is saved (each record is confirmed after it is read), and recovery
  continues the run. Missing: the run starts under
  the entry's id. Starting it repeats nothing, since a run a takeover does not
  find never started a step (see "A workflow run serve executes publishes as it
  goes" in `design/enablers/datastore-litestream.md`). Unreadable: the entry is
  kept, a warning names it and the error, and the next pass tries again. So is
  one whose run has a record that no commit holds (`assertRunCommitted`): a
  restart removes that file, and the run then starts. A run
  whose commits failed while its steps went on is missing too, so if serve then
  dies its steps are done again rather than lost.
- **One set of held ids per process** (`PendingRunEntries`), shared by the
  webhook service, every scheduler a reload builds, and the replay. A held entry
  is queued, in flight or being withdrawn, and no replay starts it. Passes of the
  replay can overlap, so each claims an entry in the process (`judge`) from its
  first check until it is queued. About once a
  minute the sweep also judges this process's own entries that nothing holds.
- **Where a missing record proves nothing,** on a datastore an extension syncs,
  an entry is still deleted before its run: replaying one there could do its work
  twice.

**Mixed versions can run work twice.** An older serve does not look for the run
before it replays an entry. If a newer serve dies between saving a run and
deleting its entry, and an older one takes over, the older one finds the id
taken and starts the work again under a new id, beside the run recovery
continues. The window is one deletion. The other way round, an entry an older
serve left is run once by the newer one. But an older serve deletes an entry
before its run is saved, so until every serve is updated, one still on the old
version can lose work as before. Update every serve that shares a datastore.

**Rolling a team.** On a v3 team the writer lease is still released only at
the end of the leader's teardown, after the drain: parking runs, saving
interrupted ones and the closing compaction and sync are fenced commits that
need it. What shortens the handover is that the leader says it is going. In
the same turn its admission starts draining it fires `LeaderSteppingDown`
(`src/serve/leader_stepping_down.ts`), and its commit feed sends each follower
that subscribed with the `leader-stepping-down` feature one frame with
`steppingDown: true`. A follower that gets it, or whose feed the leader's end
closes (which covers a leader without the feature), calls
`ServeLeadership.leaderGoing()`: until a leader record names a higher fence,
or for at most `AWAIT_NEW_LEADER_MS` (120 s), it tries the lease every second
rather than every tick, so a follower leads about a second after the release.
The frame is a hint; only the lease decides who commits.

While the leader drains its successor does not exist yet, so the team
answers each caller in a way it can retry or holds the request briefly:

- A webhook delivery to a leader that hands its runs over
  (`queuesForNextLeader`) is verified and answered 2xx naming the run, but not
  started: it is written only to the control plane as `pending-runs/<id>`,
  owned by the leader. The next leader replays it with the other queued runs
  once that owner is gone. It is never written to the local run tracker,
  which another host cannot read and which could replay it twice. A
  delivery the control plane does not take within 5 s is refused with 503
  marked `inFlight`, since the write may still land: a follower does not
  send it on again, and only the sender's own retry can repeat it.
- Runs a leader had queued but not started are already in the control
  plane; on a handover drain it drops their local run-tracker copies once
  the control plane holds them, so the node does not replay them again the
  next time it leads.
- A follower keeps forwarding webhook deliveries while it drains itself,
  since it runs nothing, and at shutdown `LeaderLink.drain()` waits up to
  5 s, within the shutdown deadline, for writes in flight to relay their
  replies before closing, so a delivery the leader took is not cut off.
- Between leaders, a follower holds a delivery no leader took: one it could
  not send, or one the leader refused before acting (`serve_not_leader`
  without `inFlight`, `not_ready` while it starts, `shutting_down`). It
  tries again every 250 ms for up to 8 s, under the 10 s many senders allow
  a delivery, at most 100 at once, and takes the delivery itself if it
  becomes the leader meanwhile. A leader still starting or shutting down
  has already run the route's hooks, so those are tried again only after
  its `Retry-After`. One marked `inFlight` is never held, and a
  follower that is itself shutting down stops holding. The hold comes before
  verification, as forwarding does, so unverified deliveries can fill its
  100 places, or its 64 MiB of held bodies, for 8 s while no leader is
  reachable.
- A run start a follower could not send to any leader is refused as
  `serve_not_leader` without `inFlight`; `swamp … --server` and
  `packages/client` retry it as they retry `draining`, within their 30 s
  budget. One marked `inFlight` may have run and is never sent again. A
  leader marks a not-leader refusal `inFlight` too when it comes after the
  request's handler started (`replicationErrorForClient` with `afterStart`,
  from `confirmRequest` and a run's terminal), with a message that it lost
  the lead while handling the request; an HTTP action answers it as
  `outcome_unknown`. Lease loss on a leader surfaces as `writer_fenced` today,
  so this guards a path nothing takes yet. Once
  the CLI has the run id, a follower losing its leader mid-run is a
  dropped connection: it reattaches with `run.attach`, which never runs
  anything twice.
- On one host, a parked or queued run's owner whose pid is still exiting
  counts as gone once its heartbeat is deleted or stopped, so the next leader
  continues it without waiting for the process to exit.

A run start is retried only within its client's budget, and the handover
lasts the leader's whole drain plus its teardown. With a busy leader and the
default 30 s drain timeout that can exceed 30 s; keep
`--shutdown-drain-timeout` short on a team that rolls under load.

Runbook for maintainers: restart followers first, one at a time, waiting for
each node's `/ready` before the next; restart the leader last. After it, wait
for `leader/current` to name a higher fence and for every node's `/ready`.
Keep a `preStop` sleep longer than the load balancer's health-check interval
times its failure threshold, so traffic leaves a node before SIGTERM. Rolling
back is the same roll with the previous image. Two versions on one host
judge each other's liveness by heartbeat, and a release before this one
writes its heartbeat only after its boot replay, so keep a roll across
versions to one serve per host. The roll that first installs this
behaviour gets only part of it: a leader on an older release refuses
webhook deliveries while it drains instead of queuing them, and its
refusals carry no code a newer follower holds on, so senders see 503s
during that roll as before; later rolls get the full handover.

**Load balancer health checks on a team.** `/ready` keeps some node in
rotation while the lead changes hands, so a load balancer that fails closed
when every target is unhealthy (HAProxy, nginx, Kubernetes readiness) and one
that fails open (a passthrough network load balancer) behave the same. When
the leader freezes (SIGSTOP, a hung VM), it stops answering and leaves
rotation after the check's interval times its failure threshold. Its
followers stay 200 until its lease lapses, at most 25 s after its last
renewal (the 15 s TTL plus the 10 s skew allowance): writes they forward to
it fail in that window, and clients retry them. From the lapse plus 1 s, the
point at which a follower tries the lease, a follower with no frame for 12 s
answers `feed_silent`, while the follower taking the lease stays 200 through
the take and its promotion and then leads. The others turn 200 again once
their next leadership check (within 10 s) follows the new leader. A leader
that resumes after a stall of at least its TTL answers `lead_unconfirmed`
from its first check after resuming, until a renewal confirms the lease or it
finds the lease lost (`lead_lost`) and restarts as a follower; a shorter
stall cannot have lost the lease. Poll `/ready` every 2 s with a timeout of
at most 2 s, unhealthy after 2 failures and healthy after 1 or 2 successes:
a frozen leader leaves rotation in about 4 s, and a resumed ex-leader is
never readmitted.

`swamp … --server` retries a refused connection, a 502, 503 or 504 at the
upgrade, and a `draining` or `not_ready` refusal for up to 30 s before it has
a run id; once it has one it reattaches for up to 120 s. A single instance
restarting without either can take longer than 30 s, and a start then fails.
`packages/client` retries the same refusals within its own 30 s budget, and
both retry a start a follower could not forward (`serve_not_leader` without
`inFlight`). After a stop that pushed everything, peers see no heartbeat,
so nothing is reaped.
Attached clients get the terminal frame. Nothing is resumed, but
`swamp run history` shows the final status. If the shutdown handler does not
finish (e.g. SIGKILL before the YAML records are saved), the next instance's
boot reconciliation interrupts runs from foreign instances whose heartbeat is
gone. After a crash, the reconciliation loop handles the dead instance once
`--stale-ttl` passes.

## Lifecycle and operations

- **Which build is running.** The dashboard asks `server.version` once per
  connection. The System page shows the version, the git SHA and the start time
  (now less the health snapshot's `uptimeMs`, rounded down to the minute); the
  sidebar footer shows the version, with the rest on hover. A serve that refuses
  the request (an operator listed it in `restrictedCommands`) shows no version
  or SHA. The version comes from the socket and the start time from the health
  stream, so behind a load balancer that does not pin both to one member they
  can describe different members during a rolling upgrade.
- **Which workspace it is.** At start, serve looks its repo up in the
  machine's workspace registry, the one `swamp start` writes. When the repo is
  registered, `server.version` returns that name as `workspaceName`, and a page
  whose address names no workspace uses it in the switcher. It is read once,
  so a repo registered later is named on the next start. It is never in
  `/auth/info`, which answers before sign-in.
- **Process guards.** `installUnhandledRejectionGuard` swallows unhandled
  rejections and uncaught errors from extension code so the daemon stays up
  (`src/serve/unhandled_rejection_guard.ts`). The open-file limit is raised at
  startup.
- **PID file and reload.** When SIGHUP reloads (above), serve writes `Deno.pid`
  to `.swamp/serve.pid` (a bare PID, so `kill -HUP $(cat …)` and systemd's
  `PIDFile=` keep working) and the PID with its start time and executable name
  to `.swamp/serve.pid.json`, installs
  the SIGHUP handler, and removes both at shutdown while they still name this
  process (`src/serve/serve_pid_file.ts`). A serve that starts by following
  another serve of the same folder leaves the files to it while that serve runs,
  and writes its own once it takes over. `swamp serve reload` sends the
  signal locally, or issues the admin-only `serve.reload` request with
  `--server`, which works on every serve whether or not it was started with
  `--hot-reload`. Before a local signal it checks the PID: no process refuses
  the stale file, and so does a process with another start time whose command
  line is not that swamp serve. Linux derives a start time from a boot time
  that moves when the clock is stepped, so a serve with a moved start time,
  like anything this machine cannot tell (no `ps`, busybox `ps`, no sidecar
  from an older serve), gets a warning and the signal as before. Concurrent
  reloads are refused while one is in progress.

  SIGHUP, `serve.reload` and the config poller build their options in one place
  (`buildServeReloadOptions` in `src/cli/commands/serve.ts`), so every trigger
  reloads the same things. Settings reload in three phases
  (`createServeSettingsReloader`, `src/serve/serve_settings_reloader.ts`).
  Prepare does everything that can fail: the strict re-read, the merge with
  the startup flags and environment exactly as startup merges it
  (`mergeServeOptions`, `resolveServeStartupSettings`), the allowed-users
  lookups and the audit diff; a failure refuses the file, nothing changes,
  and `swamp serve reload` exits 1. Commit only assigns: each changed setting
  goes through its applier, typed so every applied catalogue key must have
  one, and the report lists only what commit applied. Follow-ups run after
  it (saving resolved user names, swamp-club re-registration, starting queued
  webhook runs, rebuilding audit sinks); a failed follow-up is a warning that
  keeps the new values. A follow-up that carries settings (grant sources,
  grant reload mode, admin revocation) is different: its settings count as
  applied only once it lands, a failure moves them to needs restart, writes
  a second `serve.config.reloaded` event with outcome `failure` naming them,
  and the next reload tries them again. Before commit the reload records a
  `serve.config.reloaded` audit event, under the audit policy in force before
  it, naming the caller and the settings by group, never a value.

  Each changed setting is reported as applied, needs restart (with the
  reason), or overridden by the startup flag or environment variable that
  pins it; a setting only partly applied is listed under both. A reload
  compares the file against the configuration the process is running, not
  the file the last reload read: only what commit applied takes the file's
  value, so a setting that needs a restart or is overridden is reported on
  every reload until serve restarts or the file changes back. A follow-up that
  fails puts its settings back and the next reload retries them; one that
  lands partly leaves its value in force, so it is reported once. The audit block keeps its own running copy the same way
  (`runningAuditConfig`). The class of
  every setting is in `SETTING_CATALOGUE`. Applied: the dashboard and internal
  API, run, webhook-run and signal-wait limits, queue, idle, drain and
  listener-grace timeouts, auto-resume, triggers, webhooks and the routes
  directory, `trust-proxy`, `trusted-proxy-hops`, `trusted-hosts`,
  `dispatch-env-allow`, `verify-on-enroll`, scheduling and
  `max-concurrent-scheduled-runs`
  (`ScheduledExecutionLifecycle` in
  `src/serve/scheduled_execution_lifecycle.ts`: turning scheduling off
  drains the scheduler, keeping queued runs pending for replay while runs in
  flight finish and stay cancellable; turning it on builds a new one with the
  reloaded triggers, replays this process's own pending cron runs and catches
  up, both only where this node leads scheduled fires; a process that has run
  a scheduler keeps cron runs pending while it is off), the timed services'
  intervals (each re-arms at once, counting the new interval from the
  reload) and turning them on or off (group refresh, token GC, the
  continuation sweep and the routes poller, under the leader rules startup
  applies; nothing starts once shutdown has begun; a continuation sweep that
  runs only its boot pass, or that this datastore refuses after boot, is
  reported under needs restart), and in the
  `audit` block the policy, alerts (each rule's window starts again),
  fail-open and sinks. Access lists: allowed-users removals always apply, a
  new name applies once it resolves (from the stored name map, or the club
  API key) and is retried on each reload until then, and a list that
  removals leave empty with no collectives admits only the admins rather than
  everyone;
  `allowed-collectives` (re-registering the instance), the restrictions and
  `groups-field` apply as written. Grants (`src/serve/serve_grant_reload.ts`):
  the explicit-grant rules apply to the next decision; `grant-reload` starts
  or pauses the grants poller, and switching to `auto` reconciles the sources
  first; a changed `grants-file` or `grants-dir` is read with startup's checks
  in prepare, so a source startup would refuse refuses the reload and keeps
  its stored grants, and is reconciled in a follow-up (in manual mode too). A
  new source the reconcile held back (an unresolvable username, an empty read)
  is reported as partly applied. Removing an admin revokes their
  `grant-config-*` grant through `materializeAdmins` and reloads the policy
  before the report says applied; on a team, each such build is published to
  the followers as a policy release (see the PolicySnapshot lifecycle in the
  access-control design); it also re-plans a closed allowed-users
  list, which admits only the admins. Adding an admin needs a restart; a swap
  applies the removal and reports the addition, and may leave no admin in
  force until the restart. A node that does not lead grant writes reports the
  revocation and grant-source reconcile as partly applied: the leading node
  applies them when it reloads, and this node does when it takes the lead.
  Admission is per instance: another instance keeps admitting a removed admin
  on its own closed list until it reloads, though the revoked grant ends their
  admin authority everywhere. New values govern new runs, requests,
  sockets and enrollments; nothing already running changes. Needing a
  restart: the listener, TLS and CA cert, auth mode and OAuth client, adding
  an admin, the datastore, `stale-ttl` and `heartbeat-interval` (every instance judges
  its peers' liveness by them), `remote-only`, and the audit stores, WAL,
  HMAC and batching.

  `performServeReload` (`src/serve/extension_reload.ts`) re-bundles pulled
  extensions whose source fingerprint changed and re-imports every pulled type.
  Bundle import URLs are content-addressed (`?fp=…&h=<sha256 of bundle>`,
  `bundleImportUrl` in `src/domain/extensions/extension_loader.ts`): an
  unchanged bundle reuses its cached module, a changed one loads as a new
  module, and in-flight runs keep the old one, which is freed when they end. It
  also re-reads `triggers.*`
  overrides and `webhooks` from the config file serve was started with (the
  resolved `--config` path, carried as `ConnectionContext.serveConfigPath`, or
  `.swamp/serve.yaml`). Webhook route changes (added, removed or modified
  bindings) apply on the next request; in-flight runs finish against the
  endpoint they matched. The webhook service exists even when serve starts
  with no routes, so a reload can add the first one. Routes from `--webhook`
  flags are process arguments and never reload; when the config file also
  lists `webhooks`, the reload response carries a `warnings` entry saying the
  list was ignored (`src/serve/webhook_reload.ts`). Route files reload as well, in either mode. The admin health snapshot and the dashboard show each route's `source` (`config`, `flag` or `file`, with the route file's name in `file`), and log and reload text name a file route `file:<name>`. Event sources are reconciled last, so they find the reloaded types, trust list and settings; the response counts those in force as `eventSources` ([event sources](../enablers/event-sources.md#running-stopping-and-reloading)). Once serve is listening, the config poller's
  extension reload uses the same options, so it re-reads triggers, webhooks and
  settings too.

  `workflow.trigger.set` and `workflow.trigger.remove` over WebSocket apply
  trigger overrides directly: the handlers call `updateTriggerOverrides` on the
  `ScheduledExecutionService` after writing, so no full reload or `--hot-reload`
  flag is needed (`src/serve/handlers/workflow_handlers.ts`). They read and
  write the same config file as the reload; writing rewrites it (YAML comments
  are lost, permission bits are kept), through the real path of a symlinked
  `--config` file. When the file cannot be written, such as a read-only
  ConfigMap mount, they refuse and leave the scheduler unchanged; the client
  message names no server path (the log does) and points at `swamp serve reload`. `workflow.trigger.get` reports
  the override the scheduler holds (`getTriggerOverride`), or the file's entry
  when serve runs without `--schedule`.

  Pulled extensions live under `.swamp/pulled-extensions/`, or
  `.swamp/config/pulled-extensions/` when the datastore manages config
  (`src/infrastructure/persistence/paths.ts`).
  [remote-execution §Hot-Reload](../enablers/remote-execution.md#hot-reload-for-pulled-extension-bundles)
  covers the mechanism and its catalog constraint. Edited repo-local models
  need no reload: serve checks them before every run
  ([remote-execution §Refresh of Edited Local Models](../enablers/remote-execution.md#refresh-of-edited-local-models)).

  Use `--hot-reload` for `managedConfig` deployments where pods must recover
  from datastore-only state without `kubectl exec`. Without it, `swamp serve
  reload --server` fails and new extensions need a full pod restart. The
  `ConfigPoller` refreshes definitions (behaviors, workflows, vaults) every
  `--datastore-poll-interval` (default 30 s) and reloads extension type
  registries when the config-tier lockfile changes. Sources a peer added still
  need `extension install` on each pod while they stay in each repo
  (swamp-club#2612; see [High availability](#high-availability)). SIGHUP (`swamp
  serve reload`) remains available for manual reloads. See [datastores §Managed
  Config](../enablers/datastores.md#managed-config-deployment-architecture) for
  the full deployment guide.
- **Graceful shutdown.** SIGINT/SIGTERM, and end of file on stdin under
  `--exit-on-stdin-close`, stop the event sources, then run the sequence above, closing the
  listener once runs drain and the listener grace has passed, then stop the
  heartbeat, worker gateway, pollers and telemetry and remove the PID file. In `--json` mode each phase is emitted as a
  `{ status: "stopping" | "aborting" | "interrupted" | "stopped" }` line, and a
  stage cut off at the shutdown deadline as
  `{ status: "shutdown_stage_timed_out", stage, waitedMs }`. A step that
  fails is logged and the steps after it still run. An error that escapes
  the sequence anyway keeps the v3 writer markers, emits
  `{ status: "shutdown_failed", error }`, and exits at once (1, or a code
  already set, such as 75 after a lost lead), leaving what
  a killed serve leaves for the next command to recover
  (`src/serve/serve_shutdown_run.ts`). Serve writes
  every `--json` line to stdout through `unguardedConsole`
  (`src/cli/commands/serve_json_line.ts`), so a method running in the process,
  whose console guard sends captured lines to stderr, never moves one off
  stdout. When the host holding serve's pipes dies, a line the guard can no
  longer write to stderr is dropped (it stays in the method's logs) rather
  than failing the method, and a `--json` line with no reader on stdout is
  dropped too, so shutdown always carries on to the drain and exit.
- **Telemetry flush.** The CLI flushes telemetry at process exit, which a daemon
  never reaches. `DaemonTelemetryFlushService` flushes every 60 s, at most 20
  batches per tick. It isolates a batch after 5 consecutive failures and
  quarantines an entry after 3 more (`src/serve/telemetry_flush.ts`). Serve logs
  the identity it reports under, so a mis-set `HOME` is visible.
- **Run tracker.** All runs (local, detached, cron, webhook) are recorded in the
  SQLite tracker with PID, hostname and instance id. `run.history` and
  `run.doctor` read it; `/internal/runs` pages it. See
  [run-tracker](../enablers/run-tracker.md).
- **Daemon units.** `swamp serve daemon enable|disable|status` installs a
  launchd agent (`~/Library/LaunchAgents/club.swamp.serve.plist`) or daemon, or
  a systemd unit `swamp-serve.service` (user or system scope, `Restart=always`,
  `RestartSec=10`, `ExecReload` sends SIGHUP). The unit runs
  `swamp serve --repo-dir … --port … --host …` plus any extra flags given at
  enable time (`src/infrastructure/daemon/*_service_scheduler.ts`,
  `service_scheduler_factory.ts`). Before writing the unit, enable resolves
  the options as the daemon will see them (the flags written into the unit,
  `serve.yaml` with a relative `--config` resolved against the repository,
  and the unit's environment only, never the enabling shell's) and runs
  serve's argument checks on them (`validateServeDaemonArgs`,
  `resolveServeStartupSettings`). Arguments serve would reject at startup are
  refused with the same error instead of producing a unit that restarts every
  10s. In oauth mode, enable also refuses `--oauth-client-secret-file` when
  neither the flag nor `serve.yaml` names a client id, without reading the
  file, which may not be mounted yet. The unit never receives
  `SWAMP_OAUTH_CLIENT_ID`, `SWAMP_OAUTH_CLIENT_SECRET_FILE` or
  `SWAMP_OAUTH_CLIENT_SECRET` from the enabling shell, so enable warns, in both
  output modes, for each one set there without its flag
  (`daemonOAuthEnvWarnings`). Checks that need I/O or runtime state (grants
  files, certificate contents, webhook secrets, datastore-dependent limits)
  still run only when the daemon starts. Linux without `systemctl` is refused with a
  pointer to file a feature request. Worker daemons have parallel schedulers.
  A serve host has its own unit beside serve's, installed by `swamp serve host
  daemon`: see
  [serve workspaces §Running it as a service](../surfaces/serve-workspaces.md#running-it-as-a-service).

  **Stopping under launchd:** launchd allows at most 60 s between SIGTERM and
  SIGKILL whatever `ExitTimeOut` asks for (and kills at once on 0), so both
  plists say 60. Serve's stages after the drain take up to 25 s of it, so on
  macOS enable warns about a `--shutdown-drain-timeout` over 35 s, from the flag
  or `serve.yaml`; one raised later by a reload is not warned about. `bootout`
  returns while the old job is still stopping and `bootstrap` fails until it has
  gone, so enable boots a loaded job out (with or without a plist on disk) and
  waits up to 70 s for it to leave launchd (`stopLoadedJob` in
  `src/infrastructure/daemon/launchd_job.ts`) before it writes the plist. A wait
  that runs out fails enable and keeps the old plist. `disable` does not wait.

  **User vs system scope:** system services (`multi-user.target`) start at
  boot. User services (`default.target`, launchd agents) run only while the
  user is logged in. To start a user service at boot, enable systemd lingering
  (`loginctl enable-linger $USER`) or install system-wide.

  **Windows:** serve, serve host and worker daemons are a per-user sign-in
  task or a system-wide service, chosen like the other platforms by who owns
  the binary: SYSTEM, Administrators or TrustedInstaller means the service
  (install.ps1 run elevated), the current user means the task, and anyone
  else is refused; `--user` always means the task. One kind of a daemon is
  installed at a time: enable refuses while the other kind is, and status
  names it. The system-wide service is described after the task.

  The per-user enable registers a scheduled task with no trigger, `swamp-<daemon>-<user SID>`
  (`InteractiveToken`, `LeastPrivilege`, `ExecutionTimeLimit PT0S`), and a
  `swamp-<daemon>` value in the user's `HKCU\…\Run` key that starts it through
  a headless `conhost.exe` at sign-in, then starts it; a step Windows refuses
  undoes the ones before it, so nothing is left reading as enabled. It refuses
  a binary or spec path containing `%`, which Task Scheduler would expand as
  an environment variable. Windows refuses a logon trigger to a user without
  admin rights, and the Run key needs none. The task runs `conhost.exe
  --headless swamp daemon-supervisor <spec>`, a hidden command
  (`src/cli/commands/daemon_supervisor.ts`,
  `src/infrastructure/daemon/windows_daemon_supervisor.ts`). A task action has
  no environment and cmd.exe quoting is unsafe, so the spec JSON carries the
  binary, arguments, environment (`SWAMP_HOME`, `SWAMP_CONFIG_DIR`), working
  directory and restart policy. It, the pid record and the log live in
  `%LOCALAPPDATA%\swamp\daemons\<daemon>\`, never under `SWAMP_HOME`: Deno
  ignores file modes on Windows and the profile is private to the user, while
  the forwarded arguments can carry secrets. The supervisor records itself in
  the pid record before it starts anything, appends the child's output to
  `<daemon>.log` (rolled to `<daemon>.log.1` whenever it passes 10 MiB; its
  own lines name only the subcommand, since the arguments can carry secrets,
  and a spec it cannot read is logged there too), puts the child in a
  kill-on-close Job Object so it cannot outlive the supervisor, and restarts
  it 10 s after a failure (serve and serve host always, a worker only on a
  non-zero exit). A binary or working directory it cannot start is logged and
  retried on the same delay. Once the child exits the supervisor closes its
  job before it waits, at most 5 s, for the child's output, since a descendant
  such as Litestream holds the pipes open. Stop and restart requests are files
  in that directory (`stop-requested`, `restart-requested`), polled each
  second, because the session-local stop event cannot be reached from another
  session such as an SSH shell; a stop drains the child through its stop
  event, asked again for up to 10 s while it starts before it is killed, and
  ended if it is still stopping once the spec's stop timeout has passed since
  the first ask, and exits 0 so the task's restart-on-failure never relaunches
  it. The supervisor also drains and exits when its conhost goes, since
  `schtasks /End` ends only the conhost. It stops too when its spec is removed
  or rewritten, so an enable or disable that ran before it recorded itself
  cannot leave it running, and it removes the pid record only while the record
  is still its own. `disable` writes the stop request, waits the stop timeout
  plus 10 s (serve's is 60 s, the same cap as launchd, so enable warns, as on
  macOS, about a `--shutdown-drain-timeout` over 35 s), then ends the task and
  kills the supervisor, whose job takes the child with it. A restart (the
  update's restart-daemons) stops only the child, which the supervisor starts
  again at once from the binary now on disk; the supervisor itself moves to a
  new binary only at the next sign-in. Status matches recorded process start
  times (`windows_process_probe.ts`), so a reused pid is not taken for the
  daemon. Sign-out and shutdown end the session's processes without a drain;
  serve's crash recovery covers the runs they cut off. SIGHUP reload does not
  exist on Windows: use `swamp serve reload --server`.

  The system-wide enable, from an elevated shell, registers the service
  `swamp-<daemon>` with the Service Control Manager
  (`src/infrastructure/daemon/windows_scm.ts`, through FFI to advapi32):
  LocalSystem, automatic delayed start, so it runs at boot with no one signed
  in, a couple of minutes after the automatic services; restart 10 s after a
  failure three times, reset after a day; and a preshutdown timeout of the
  stop timeout plus 10 s, so shutdown drains it. Its security descriptor gives
  control to SYSTEM and Administrators and only query to signed-in users. The
  image path runs `swamp daemon-supervisor --service <daemon> <spec>`: the same
  supervisor, which hands the SCM its control handler, reports RUNNING once it
  has recorded itself, maps STOP and PRESHUTDOWN to its stop and user control
  128 to a child restart, and reports STOP_PENDING with a checkpoint each
  second while it drains. It writes nothing to stdio. Run outside the SCM it
  refuses. Because the service runs the binary as LocalSystem, enable refuses
  a binary that anyone but SYSTEM, Administrators or TrustedInstaller owns or
  could replace, checked on the binary and every folder above it from their
  security descriptors (`windows_binary_trust.ts`). The binary's path is
  resolved first and the service names the real path, since a link on the way
  could be retargeted by whoever owns it. Serve's enable warns
  when anyone signed in can write to the repository, whose behaviors,
  extensions and workflows the service runs as SYSTEM. The host's enable keeps
  its root-only rule, read from security descriptors rather than mode bits
  (`windows_admin_only_paths.ts`): the binary, data and config dirs, state
  dir, root and every registered workspace, and the folders above them, may be
  changed only by SYSTEM, Administrators, TrustedInstaller and the enabling
  admin, whose own dirs the service keeps. A folder not made yet is judged by
  what it would inherit from the nearest one above, and a link by its own
  descriptor, read without following it, as well as by its target. It checks elevation and whether the
  other kind is installed first, before it stops anything. The spec, pid record,
  log and request files live in `%ProgramData%\swamp\daemons\<daemon>\`,
  and a system worker's cache in `%ProgramData%\swamp\worker-cache`. Each
  level is refused if it is a link or another account owns it, created with a
  protected descriptor so nothing can be added before it is locked, then locked
  to SYSTEM and Administrators with `icacls` and read back
  (`windows_service_files.ts`); enable recreates the daemon folder so nothing
  planted there survives, and keeps the worker cache, refusing one that holds a
  file another account owns. A `--cache-dir` the
  admin chooses instead is refused unless only SYSTEM, Administrators and the
  admin can change it and the folders above it. Disable sends STOP, waits
  the stop timeout plus 10 s, ends the supervisor if it is still there, and
  deletes the service. A restart sends control 128, and the supervisor itself
  moves to a new binary at the next service start. An update by a per-user
  install also restarts the services, only when it runs elevated.
- **Dashboard.** The same bundle also runs with no serve, on local repos: see
  [local dashboard](../surfaces/local-dashboard.md). Serve never sends its
  `local` flag, so everything below is unchanged by it.
  `--dashboard` serves the Vite SPA in `packages/dashboard`
  (overview, behaviors, workflows, executions, approvals, data, vaults,
  extensions, schedules, webhooks, workers and system views) from
  `packages/dashboard/dist`. `scripts/compile.ts` embeds it only if pre-built
  before compile. The SPA uses the same WebSocket protocol and logs in through
  `/auth/info` plus the browser session routes. In token and OAuth modes,
  manual-token exchange or browser device-flow completion creates a
  server-managed, opaque session and sets its host-only `HttpOnly`,
  `SameSite=Strict` cookie. Page JavaScript never reads or stores a server
  token, and the cookie never contains one. The session is bound to the exact
  origin that created it, including port, before it can authenticate the
  dashboard status check or a WebSocket; this prevents a page on another
  same-site port from using an ambient authenticated session. Cookie-backed
  status and health fetches send a same-origin-only `X-Swamp-Dashboard-Origin`
  header because browsers need not attach `Origin` to same-origin GETs; a
  cross-origin page cannot set it without a CORS preflight, which serve does not
  authorize. The cookie has no `Domain` attribute, so it is shared by tabs on
  the same host but not subdomains.

  A dashboard opened in another tab, including a deep link, restores the cookie
  session before rendering Login. Existing `sessionStorage` credentials are
  intentionally ignored, so deployment requires one fresh dashboard login;
  already-loaded tabs remain active until their next reload or session end.
  Sessions are control-plane records shared by every serve replica in a
  namespace, so a load balancer may route a tab's requests to different
  instances. A record contains the origin plus the server-token name and mint
  timestamp, never its bearer secret, and is never rewritten: its `expiresAt`
  is 30 days after creation. Within that, a session ends once it goes unused
  for its idle window (`--dashboard-idle-timeout`, 24 hours by default, fixed
  on the record at creation so every replica agrees). Each request that
  resolves the session from its own origin slides the window forward, writing
  at most once an hour (or a tenth of the window, if shorter) to a separate
  `dashboard-sessions/seen/<id>` key, never to the record, so a slide racing a
  logout cannot bring the session back; a failed slide write is logged and the
  request still proceeds. An open dashboard socket slides the window on a timer
  (every 15 minutes, or a tenth of the window), so an idle window shorter than
  the socket's eight-hour lifetime never signs out a dashboard in use. A
  session's capacity slot is stamped with its absolute end; a session that went
  unused frees its slot when it is next read, and a new session may take the
  slot of one whose record shows it ended, never of one whose record is not
  written yet. The cookie carries a `Max-Age` up to the
  30-day end, so a browser restart keeps the sign-in. Revoking a user on
  swamp-club ends the session at the next group refresh (4 hours by default),
  when the server token is revoked. During a rolling upgrade, a replica that
  predates idle windows enforces only the 30-day end. A session is deleted
  on logout or a permanently failed token check, and the control plane admits
  at most 10,000 active records through fixed shared slots. A token may retain
  at most 100 sessions; creating another evicts its oldest session rather than
  consuming the shared capacity. Logout clears the server record and broadcasts a
  credential-free signal that closes live dashboard sockets in cooperating tabs.
  Successful reauthentication broadcasts the same kind of state change, so
  other tabs reconnect using the replacement cookie rather than retaining an
  older live socket. Local HTTP development omits `Secure` only because browsers
   reject `Secure` cookies over HTTP. Behind a trusted TLS-terminating proxy,
   serve uses `X-Forwarded-Proto` and `X-Forwarded-Host` to enforce the public
   origin and set `Secure`. A proxy that does not preserve those headers must
   configure its full public HTTPS authority with `--trusted-hosts`; serve then
   recognizes that exact configured browser origin and sets `Secure`.
   Direct TLS deployments do the same from their listener configuration.

  After an unexpected close, or once serve stops answering its pings, it
  reconnects with jittered exponential backoff
  (0.5 s up to 30 s), and retries `/auth/info` the same way while serve is
  unreachable. It returns to login on close `4003`, when a failed reconnect's
  token probe of `/api/v1/health` answers 401 (a browser hides the upgrade's
  own status), or when serve comes back in a different auth mode. Views
  refetch once reconnected (`packages/dashboard/src/client/connection.ts`).
  Navigation state is in the URL path (`/dashboard/behaviors/<name>`,
  `/dashboard/workflows/<name>/runs/<runId>`, etc.), so views are linkable. The
  server falls back to `index.html` for any `/dashboard/` sub-path to support
  client-side routing. Links from before the behavior rename keep working:
  `/dashboard/models/...` (and the `/dashboard/behaviours/...` spelling)
  resolves to the same page, and the dashboard rewrites the address to its
  `/dashboard/behaviors/...` form in place, keeping the query and hash. The
  dashboard only ever builds `/dashboard/behaviors/...` links.
- **Workers view.** `/dashboard/workers` draws the remote-execution workers as a
  live host map (`packages/dashboard/src/views/Workers.tsx`,
  `components/HostMap.tsx`). Workers are grouped by the `fleet` label (the
  enrollment token name), any other label key, or platform/arch, in a treemap
  weighted by slot capacity. Each worker is a square sized by its `capacity`,
  with one cell per dispatch slot showing that slot's step-lease state. The
  header and each group card lead with the connected count (every status but
  disconnected), kept apart from slot use, so disconnected records never count
  as workers that are down. A disconnected record — a replaced or stopped worker
  — is drawn hollow, with a muted outline, starting half faded, and it fades
  further until its visibility TTL ends. The view reads two admin-only requests:
  `worker.list` with `disconnectedWithinMs` (disconnected workers stay visible
  for the viewer's visibility TTL, at most the worker GC's default 24 h grace
  period), and `worker.lease.list` (the step leases behind the listed
  `activeDispatchIds` plus leases written in the last few seconds, read by lease
  name and version time without loading other leases' attributes). Both are
  audited reads, so the view refetches only when the health stream shows a
  worker change on this instance, plus a 60 s fallback while the tab is visible.
  A hidden tab reads nothing and the map draws nothing: browsers pause animation
  frames there, so transitions scheduled while hidden would pile up unstarted.
  On coming back into view the view refetches once and the map snaps to the
  current layout without animating what changed. A placement selector dims
  workers a step's `labels:`/`platform:`/`target:` would not reach, using the
  scheduler's own eligibility rules
  (`integration/host_map_placement_parity_test.ts` pins the two together).

  Individual data items and reports have shareable deep links:
  - `/dashboard/behaviors/<behavior>/data/<dataName>`: the latest version.
  - `/dashboard/behaviors/<behavior>/data/<dataName>/versions/<n>`: the
    permalink for one version. A step's output, including its method-scope
    reports, links here through the owning behavior (`tags.modelName`), since
    several steps in one run can write the same name.
  - `/dashboard/behaviors/<behavior>/reports/<reportName>[/variants/<variant>]`:
    the latest report, found under the data name the report is persisted as
    (`report-<sanitised name>[-<variant>]`) and checked against its tags.
  - `/dashboard/workflows/<wf>/runs/<runId>/reports/<reportName>`: a run's
    workflow-scope report, fetched at the exact artifact versions the run
    recorded. The page shows "no longer available" rather than a later run's
    content.

  A data or report link may name the behavior's type in a section after the
  behavior, `/dashboard/behaviors/<behavior>/type/<type>/data/...` or
  `.../type/<type>/reports/...`, and its page sends that type on every read.
  Links built from a search row, a behavior's page or its diagram take that
  row's own type, since rows found by name can belong to behaviors of several
  types; links from a run's artifacts record no type. An untyped link to a
  name several types share shows the refusal naming them.

  Each path segment is percent-encoded with `@` left readable, so `/` in
  scoped names is `%2F` (`/reports/@swamp%2Fworkflow-summary`). Names
  containing `..` cannot be deep-linked because the static handler rejects
  them. A malformed escape lands on the nearest valid parent route. The item
  page offers "Copy link" and, for a latest view, "Copy permalink" pinned to
  the version on screen. `index.html` carries only static Open Graph
  metadata, so link unfurls never disclose data or report names.

  `data.get`, `data.versions`, `data.list` and `workflow.history.get` errors
  keep their top-level codes (`data_get_failed` etc.) and add
  `details: { reason, entityType }`. `reason` is one of `not_found`,
  `validation_failed` or `data_pending`; `entityType` is the fixed label from
  libswamp's `notFound()` (`Model`, `Workflow`, `Workflow run`, `Data`, …).
  Identifiers are never included. The dashboard uses these to tell an expired
  version from a missing behavior; access denials stay top-level `unauthorized`.

  `workflow.history.get` resolves a run's step outputs and authorizes each
  resource it reads on its owners. Those owners come from serve's definition
  index (see "Collection operations and grant-scoped filtering" in
  `design/enablers/access-control.md`),
  checked once per request in a `swamp.serve.definition_index.validate` span.
  Its `definition_index.*` attributes count the definitions indexed, the
  directories checked, listed again and deferred, and the files read. A `cancel` stops
  the read before its next resource, definition directory or owner file, and
  stops waiting on a listing another request shares at once; it gets its
  `cancelled` reply as soon as the one read already in progress ends
  (swamp-club#3968). The same index answers a direct-type workflow step's
  lookup of its definition by name across every type, and its re-check under
  the creation lock (swamp-club#4037). The step outputs span
  counts `step_outputs.resources_read`, `step_outputs.resources_denied` and
  `step_outputs.child_runs_read`.

  On desktop the sidebar collapses to an icon-only rail
  (remembered in `localStorage`); at 768px and below it becomes an off-canvas
  drawer opened from a top-bar menu button.

  The dashboard is a complete approval surface. Approve and reject address the
  gate's run by `runId`. The sidebar, overview and Approvals page share one
  approvals listing per connected dashboard. Concurrent reloads join the read
  in flight; a completed decision, cancellation or resume starts a fresh read
  and retires older replies. Disconnecting or replacing the socket clears the
  listing, including when reauthentication changes the principal. A page
  entered later shows only a listing read after it opened. Expiration appears
  when the next server listing reports it, updating the badge and any page
  that has loaded together (`packages/dashboard/src/client/useApprovals.ts`).
  An approved but still suspended run (`awaitingResume` on
  `workflow.run.search`) shows a Resume action and the equivalent
  `swamp workflow resume` command. Resume sends `workflow.resume`, then a
  `cancel` carrying the request id, which detaches the dashboard from the
  serve-driven run without cancelling it
  (`packages/dashboard/src/client/stream.ts`). A run suspended on a nested
  workflow run has no gate of its own: its detail page names the nested run it
  waits on, and Resume appears once that run finished (`awaitingResume` is
  derived from the nested runs). A nested run's approval row names its
  parent. Fields that link a run to another run (`parentRun`, `nestedWaits`,
  a step's `nestedRun`, and the cancelled, stop-requested and detached nested
  runs on cancel and reject results)
  are returned only when the caller may read the other run's workflow
  (`src/serve/handlers/nested_run_redaction.ts`). The same holds for run and
  resume streams, redacted per attached client, for the error of a step
  whose nested run is hidden, and for the refusals to approve, reject or
  resume a run waiting on a nested run, or a nested run whose parent ended,
  which then name no other run. A nested
  run's own events, forwarded into its parent's stream while the parent runs
  it, are not redacted; they name the nested run, and its
  `approval_requested` event names its workflow.
- **Club heartbeat.** In OAuth mode serve registers with swamp-club at startup
  and sends a heartbeat every 20 minutes, inside the hour swamp-club shows an
  instance as active (`src/serve/club_heartbeat_service.ts`,
  `src/serve/club_registration.ts`, `src/serve/oauth_client.ts`). This needs a
  resolved OAuth client id and a swamp-club API key (`--club-api-key-file`,
  `SWAMP_API_KEY_FILE` or `SWAMP_API_KEY`). A collective key registers under
  its own collective, read from `/api/whoami`, whatever
  `--allowed-collectives` holds; a personal key registers under
  `--allowed-collectives` and needs at least one. A serve that does not
  register logs the reason at startup. A registration that fails while
  swamp-club holds none for the process, as at boot, is retried by the next
  heartbeat, which swamp-club answers 404. A reload whose re-registration fails
  keeps the earlier registration until a restart or the next reload.

## Known limits

- `--hot-reload` is unavailable on Windows because SIGHUP is not supported
  there (`src/cli/commands/serve.ts`).
- `run.elsewhere` names the instance that owns the run, but the CLI can only
  retry the same URL. Cross-instance attach depends on the operator's routing
  (`src/cli/remote_run.ts`).
- Without `putIfAbsent` on the control-plane store, cron fire dedup and
  reconciliation claims are skipped. Two instances on such a store can fire a
  schedule twice (`src/cli/commands/serve.ts`,
  `src/serve/boot_reconciliation.ts`).
- Extension sources stay in each repo (swamp-club#2612), so each instance
  fetches a peer's new or changed extension from the registry when the
  config-tier lockfile changes, before it reloads
  (`src/serve/managed_config_extension_reloader.ts`). The fetch is retried at
  most three times per lockfile version, so a registry outage longer than three
  poll intervals leaves that instance on what it has, older versions included,
  until the next lockfile change or a restart. After a successful
  `--server` operation, state-modifying extension commands (`pull`, `install`,
  `rm`, `update`) warn that `swamp serve reload` is needed
  (`src/cli/remote_run.ts`, `warnServerReloadNeeded`). The client cannot tell
  whether the instance manages config. When it does, the instance's config
  poller already reloads within one poll interval of the handler's lockfile
  write, so the manual reload only makes the change take effect sooner.
- Built-in webhook verification schemes are a closed set; other providers need
  a webhook extension (`src/serve/webhook_verifiers.ts`, #2204). Extension
  handlers are resolved per request, but the endpoint list is fixed at startup.
- Auth mode `none` is deprecated and only permitted on loopback.
- **Audit**: when configured, serve emits audit events for authorization
  denials and high-value operations, including successful server-token ingress
  (without the credential secret). → [serve-audit](../enablers/serve-audit.md).
  This is separate from the CLI audit subsystem (`src/domain/audit/`), which
  tracks local command history.
