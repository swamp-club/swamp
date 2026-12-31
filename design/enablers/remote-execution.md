---
audience: maintainer, operator
enables: [serve]
last-verified: 2026-12-29 @ 9f57805d3
---

# Remote Execution

Remote execution lets one **orchestrator** spread a workflow or method run
across many **workers**. A worker is a disposable swamp process: a binary, a
token and a URL, with no repository, datastore, vault or extension state of its
own. It connects to the orchestrator, enrolls, and runs what it is sent.
Extension code ships with each dispatch. Every side-effecting call a method
makes (reading or writing data, resolving a secret, loading a definition) is
proxied back to the orchestrator, which owns all stored state.

Remote execution **replaces** execution drivers (removed; see
[No execution drivers](#no-execution-drivers)). There is no `raw` / `docker`
selection and no driver abstraction. Every method runs in-process in whichever
executor holds it. Isolation and environment are a deployment property of the
worker, not a per-step field.

## Why this shape

For causal trace propagation, bounded metrics, and interpretation of latency,
see [Remote execution telemetry](remote-execution-telemetry.md).

Three properties drove the design:

- **Workers connect to the orchestrator, never the reverse.** Workers run in
  CI, short-lived cloud instances, containers and behind NAT, where only
  outbound connections work. So they pass firewalls with no service discovery
  or inbound ports, and provisioning is one command
  (`swamp worker connect <url> --token <token>`). The control socket is the
  liveness signal: connected means enrolled, disconnected means deregistered.

- **The orchestrator holds all state; the worker is pure compute.** Datastore
  reads and writes, vault secrets, definition loads, catalog lookups and all
  extension code come from the orchestrator. A worker has no credentials,
  repository, datastore config or pre-installed extensions, and can touch
  nothing it was not handed. So the orchestrator
  is the single point for authorization and audit, and having one durable
  authority gives read-your-own-writes and cross-worker data visibility.

- **The injection seam already exists.** libswamp operations are pure functions
  over injected `*Deps` structs, and a method gets its world through
  `MethodContext` (`src/domain/models/model.ts`). Remote execution swaps the
  leaves of that tree (repositories, vault service, data writers) for proxy
  adapters that call the orchestrator over RPC. Method code and libswamp code
  do not change. A remote adapter is one more implementation of the same port.

## Ubiquitous language

| Term                     | Meaning                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Orchestrator**         | The control-plane websocket server and data-plane HTTP/2 endpoint. Owns DAG and run state, the datastore, vaults, the catalog, definitions, extension bundles, locks, the scheduler, token issuance and audit.                                                                                                                               |
| **Worker**               | A disposable swamp process that connects to the orchestrator, enrolls, and runs dispatched steps with a remote `MethodContext`.                                                                                                                                                                                                              |
| **Executor**             | Where a dispatch runs: the **local loopback** (in-process on the orchestrator, no socket) or a **remote worker**. Methods run in-process either way.                                                                                                                                                                                         |
| **Enrollment**           | The first-connect handshake: redeem the token, bind it to the worker instance UUID, exchange version and labels, issue a session credential, admit the worker to the pool.                                                                                                                                                                   |
| **Enrollment token**     | A named, time-boxed credential that enrolls one or more workers (`maxEnrollments`), then re-authenticates each bound instance for its lifetime. A built-in behavior.                                                                                                                                                                         |
| **Session credential**   | Short-lived credential issued at enrollment. Authenticates the worker's HTTP/2 data-plane requests.                                                                                                                                                                                                                                          |
| **Dispatch**             | The orchestrator → worker request to run one `ExecutionRequest`. The unit of fan-out.                                                                                                                                                                                                                                                        |
| **Fan-out plan**         | The members of a fan-out job, each with a disposition (`dispatch`, `waiting`, `skipped`, `failed`, `excluded`), made once from a `WorkerPoolReader` snapshot when the job starts.                                                                                                                                                            |
| **Lane**                 | One fan-out member's run of the job, pinned to that worker. Only `dispatch` and `waiting` members get one.                                                                                                                                                                                                                                   |
| **Error budget**         | `maxFailures`: the failed lanes a rollout tolerates, as a count or a percentage of planned lanes rounded down. Once it is spent, no lane starts and the lanes that never started are held.                                                                                                                                                   |
| **Capability**           | A side-effecting function a method reaches through its context, proxied to the orchestrator. A fixed, closed set.                                                                                                                                                                                                                            |
| **Step lease**           | The orchestrator's record that a step is in flight on a worker. A built-in behavior.                                                                                                                                                                                                                                                         |
| **Held dispatch** | A dispatch whose worker lost its control socket. Its runner keeps going and serve keeps waiting, until the worker reconnects or the grace window ends. |
| **Settled dispatch** | One serve has the outcome of, or has stopped waiting for. Told of it, the worker forgets the result, or stops the runner. |
| **Environment snapshot** | The orchestrator's full process environment, shipped with each dispatch and kept in worker memory only while the step runs.                                                                                                                                                                                                                  |
| **Spool file**           | The worker-local file behind `getFilePath()` on a remote executor. Uploaded to the orchestrator as one streamed `POST` on `finalize()`.                                                                                                                                                                                                      |
| **Fleet probe**          | Built-in behavior (`swamp/fleet-probe`). Its one `verify` method tests every seam between worker and orchestrator: dispatch metadata (`probeMarker`), capability RPC (`queryData`), and the HTTP data plane (`writeResource`/`readResource`). Used by `swamp worker verify` and `--verify-on-enroll`.                                        |
| **Probe marker**         | A dispatch-level string (`probeMarker` on `DispatchParams`) merged into the method's args. Confirms dispatch metadata arrives intact. Sent in `DispatchParams`, not the environment snapshot, which denylists `SWAMP_*` variables.                                                                                                           |
| **Verify-on-enroll**     | Opt-in orchestrator flag (`--verify-on-enroll`). Sends the fleet probe to each enrolling worker before it can be scheduled. A worker is `unverified` from enrollment until its probe passes; one that fails stays `unverified` and is not scheduled. One that drains first stays `draining`.                                                 |
| **Unverified**           | Worker status until the enrollment probe passes. Shown in `swamp worker list` and the dashboard's Workers view; excluded from label/platform scheduling. A probe dispatch never changes it: `swamp worker verify` reports its result without promoting the worker, which is probed again when it reconnects. If its enrollment probe was refused because every slot was taken, it is probed again when the last of those dispatches ends. |

For an unverified worker, the failure reason is only in the `--json` record
(`src/presentation/output/worker_output.ts`). A step that pins a `target:` by
name bypasses the scheduling filter (`eligibleWorkers` in
`src/domain/remote/scheduler.ts`).

The worker pool, token lifecycle and step leases are **stored as swamp data**
by built-in behaviors, written the way any method writes output (see
[Worker state is swamp data](#worker-state-is-swamp-data)). "Executor" means
where a dispatch runs. It is not the in-process services
(`DefaultMethodExecutionService`, `WorkflowExecutionService`) that run inside
an executor. The domain roles are still **orchestrator** and **worker**.

## Topology

A worker opens both connections outbound. On the two-way control socket, the
orchestrator sends work down and the worker proxies metadata calls up. Bulk
bytes use a separate HTTP/2 data plane, also opened by the worker.

```
        ┌──────────────────────────────────────────────┐
        │                ORCHESTRATOR                    │
        │  control: websocket server                     │
        │  data:    HTTP/2 endpoint                      │
        │                                                │
        │  DAG + run state · datastore · vaults ·        │
        │  catalog · definitions · extension bundles ·   │
        │  locks · scheduler · tokens · audit            │
        └───▲───────────────▲───────────────▲────────────┘
            │ ws (control)   │               │
            │ + h2 (data),   │               │
            │ both worker-   │               │
            │ initiated      │               │
       ┌────┴────┐      ┌────┴────┐     ┌────┴────┐
       │ WORKER  │      │ WORKER  │     │ WORKER  │
       │ compute │      │ compute │     │ compute │
       │ no state│      │ no state │    │ no state│
       └─────────┘      └─────────┘     └─────────┘
```

To provision a worker, mint a token and run one command (from cloud-init, a
k8s Job, or an ssh one-liner):

```bash
swamp worker token create ci-runner-3 --duration 1h    # on/near the orchestrator
swamp worker connect wss://orchestrator.internal:4000 --token <token>   # on the worker
```

With `--auth-mode token`, the worker also needs a server access token for the
WebSocket upgrade, passed with `--server-token` (or the `SWAMP_SERVER_TOKEN`
env var). The server token authenticates the transport connection; the
enrollment token authenticates the worker inside the RPC handshake:

```bash
swamp worker connect wss://orch:9090 \
  --server-token admin.secret \
  --token worker-pool.enrollment-secret \
  --label tier=ci
```

The CLI sends the server token in the `Authorization: Bearer` header of the
upgrade request, not as a URL query parameter, which reverse proxies and load
balancers would log.

### A symmetric control protocol, two handler registries

`src/serve/` has two roles on one listener. It is the websocket server for
client requests such as `model.method.run` / `workflow.run`
(`src/serve/connection.ts`, `src/serve/protocol.ts`). It is also the
orchestrator that decides where each step runs. Remote execution keeps these
apart:

- The **orchestrator** is the server but dispatches work.
- The **worker** is the client but executes work.

`src/serve/protocol.ts` is the client protocol (below).
`src/domain/remote/protocol.ts` is the worker control protocol: a generic
`rpc.request` / `rpc.response` / `rpc.error` / `rpc.stream` / `rpc.cancel`
frame set carried by `RpcChannel` (`src/domain/remote/rpc_channel.ts`), with a
**handler registry on each side**:

| Direction             | Methods the receiver handles                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| orchestrator → worker | `WorkerMethod.dispatch` (`worker.dispatch`), with cancellation as the `rpc.cancel` frame; `worker.token.rotate` to a worker that declared the `token.rotate` capability; `worker.dispatch.resume` and `worker.dispatch.settled` to one that declared `dispatch.resume`; `worker.source.run` and `worker.source.settled` to one that declared `event.source` |
| worker → orchestrator | `RemoteMethod`: `worker.enroll`, `worker.session.refresh`, `worker.ping`, `worker.drain`, the ten `capability.*` verbs, and `worker.source.emit` from a worker that declared `event.source`; run events ride `rpc.stream` |

Both sides share the framing, error envelope and `serializeEvent()`. Bulk bytes
do not use this socket; they go over the HTTP/2 data plane (see
[Data plane](#data-plane-two-transports)). `RpcChannel` refuses to send any frame
larger than `MAX_RPC_FRAME_BYTES`, one byte under the 64 MiB payload Deno's
WebSocket receiver rejects with "Frame too large", which would close the whole
socket and fail every dispatch on it. An oversize request rejects its own call
with `frame_too_large`, and an oversize reply or error is replaced by a
`frame_too_large` error naming the method and size. An oversize stream event is
dropped. Each refusal logs the frame type, method, request id and byte count,
never the payload. Worker verbs are separate message
types that require enrollment, so an ordinary client and an enrolling worker
share one listener without ambiguity.

The client protocol has two interaction patterns:

- **Streaming operations** (`workflow.run`, `model.method.run`,
  `workflow.resume`, and `run.attach`, which replays and follows a live run's
  buffer) send an event stream, then a final `done` frame, so clients can tell
  "run ended" from "stream stalled".
- **Request-response operations** (everything else) send one response frame
  with a `payload` field, matching the request's `type`.

The `ServerRequest` union in `src/serve/protocol.ts` is the full list of client
request types. The table shows only the
families and the verb each handler asks `authorizeOrReject` for:

| Family (`type` prefix)                                                       | Typical auth verb                                                                                                            |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `data.*`                                                                     | `read` for lookups; `write` for `delete` / `rename`                                                                          |
| `model.*` (incl. `model.output.*`, `model.method.history.*`)                 | `read`; `write` for create/delete; `run` for `model.method.run`; conditional `admin` on some handlers                        |
| `workflow.*` (incl. history, approvals)                                      | `read` for lookups and `workflow.approvals`; `run` for run/resume/approve/reject                                             |
| `vault.*`                                                                    | `read` / `write`; conditional `admin` on some handlers (`vault.edit` repair of an unparseable config: `admin` on `access:*`) |
| `access.*`                                                                   | `read` for `grant.list` / `group.list`; `access.can-i` needs an authenticated principal but no verb; the rest `admin`        |
| `audit.*`, `summarise`, `report.*`                                           | `read`                                                                                                                       |
| `extension.*`, `doctor.*`, `worker.*`, `datastore.*`, `cluster.*`, `serve.*` | `admin`, except `read` for `extension.list` / `search` / `info` / `outdated` and `datastore.namespace.list`                  |
| `run.*` (`history`, `doctor`, `gc`, `attach`)                                | `admin` for history/doctor; `write` for `run.gc`; `run` on the attached resource for `run.attach`, more for another's run    |
| `cancel`                                                                     | `run` on the active run's resource, refused silently like an unknown id (`src/serve/connection.ts`)                          |

Any type named in `--restricted-commands` needs `admin`, whatever its handler's
own verb (`isRestrictedCommand` in `src/serve/connection.ts`).

The CLI uses this protocol through `--server <url>` on each command. It needs
no repo and renders streamed run events with the same renderers as a local run.
The wire codec is lossless for run events; `deserializeEvent` in
`src/serve/serializer.ts` is the anti-corruption seam. Without the flag, remote
commands fall back to `SWAMP_SERVE_URL`, then `SWAMP_SERVER_URL` (precedence:
`--server` flag > `SWAMP_SERVE_URL` > `SWAMP_SERVER_URL`; a
[named profile](../primitives/serve.md#named-profiles) ranks among them), so
`export SWAMP_SERVE_URL=wss://demo.swamp-club.ai` saves repeating the URL.
Before the first network I/O, a remote command writes a `Remote   <url>` line
to stderr, so the user always knows it targets a server, not the local
repository. The line, and every other message that names the server, shows
the URL without userinfo, query string or fragment (`redactServerUrl` in
`src/domain/auth/server_url.ts`), so a `?token=` credential never reaches
stderr or logs.

With `--auth-mode token`, the server checks the upgrade token by a read-only
lookup of its `swamp/server-token` lifecycle record and vault secret, using the
behavior's shared timing-safe validation. It does not call `redeem`, create a
behavior run, or update `lastUsedAt`. It accepts the token via
`Authorization: Bearer`, the `Sec-WebSocket-Protocol` subprotocol, or a
`?token=` query parameter, in that priority order; the CLI uses the
`Authorization` header. Unauthenticated connections get HTTP 401.

A token's authority ends for sessions that are already open, not just for new
connections. Each session is bound to the token name and the record's
`createdAt` (rotation rewrites it) it was opened with (`setConnectionToken` in
`src/serve/handlers/shared.ts`). The SSE health stream is a token session too:
`registerStreamSession` binds it the same way, and caps each token at
`MAX_STREAM_SESSIONS_PER_TOKEN` open streams across its mints. Sessions end in
two ways:

- **Immediately.** The `access.token.revoke` and `access.token.rotate` handlers
  close the token's sessions on their own instance once they reply, even when
  the request was cancelled after the change was saved. Rotate keeps sessions
  already opened with the new credential.
- **On revalidation.** `TokenSessionRevalidationService`
  (`src/serve/token_session_revalidation_service.ts`) re-reads the record of
  every open session's token every 30s. It closes sessions whose token is
  revoked, rotated or deleted (4003, `ServerTokenNotFoundError` for deleted),
  expired (4002), or whose record exists but no longer parses (4003), as the
  upgrade would reject it. Any other read failure, such as I/O, keeps the
  session until the next pass. This covers revokes made from the CLI and on
  HA peers, whose record arrives through the runtime data poller, so a peer
  ends the session within the poll interval plus 30s.

`terminateTokenSessions` is the one path that ends a token's sessions,
WebSockets and streams alike. A stream ends with a final `session-ended` event
carrying the code and reason, as SSE has no close frame. Deprovisioning
(`closeConnectionsForPrincipal`) ends a principal's streams as well as its
sockets. A stream authorizes each snapshot with the collectives and groups it
opened with, so when the collective refresh changes them
(`updateCollectivesForPrincipal`) the principal's streams end with 4004 and
the client reconnects under the new memberships. `terminateTokenSessions` records an `auth.session.terminated` audit
event per session (see
[serve-audit.md](serve-audit.md)) and unbinds each session as it closes, so a
peer that never completes the close handshake is not closed and audited again.

Every server-initiated session close (these, the 8-hour cap, and
deprovisioning) goes through `closeSession`; the worker gateway's own close of a
worker control socket is separate. It aborts the session's in-flight requests and ends its
subscriptions before sending the close frame, and `onmessage` serves nothing
once the socket is no longer open. The close event only fires when the peer
answers the close frame, so without this a peer that ignores it would keep the
session's work running. The 8-hour session cap still applies, except to a
socket a worker has enrolled on with a server token of its own, which the
30-second revalidation above checks for as long as the socket is open. A worker
relayed through a follower is still closed there at 8 hours; that close, like a
drop, leaves its dispatches held (see [Held dispatches](#held-dispatches)). Every
other server-initiated close loses them, as does a drop of a worker on a
delegated token, which serve has no way to watch once the socket is gone.

On the client, a run whose socket closes with 4003 stops and reports the
server's reason (`src/cli/remote_run.ts`) instead of reconnecting: the
credential was revoked, so reattaching with it cannot succeed. Other drops
after the run ID is known, including 4002 and a serve that stops answering the
client's pings, still reconnect and send
`run.attach`: 4002 covers both the 8-hour cap, where reconnecting works, and
token expiry, where the upgrade refuses it. The client keeps the last close
reason and, when a reconnect is refused, reports it alongside the refusal, so
an expired token reads as expired rather than as a bare authentication error.

One known edge in HA: a client that reconnects with a rotated credential to a
peer that has not yet pulled the new record is bound to the old `createdAt`,
and that peer closes it once when the record arrives; reconnecting succeeds.

The client looks for the token in this order:

1. the `--token` flag;
2. the `--token-file` flag (read from that path);
3. the `SWAMP_SERVER_TOKEN_FILE` env var (read from a file), only when the
   `--server` flag, `SWAMP_SERVE_URL` or `SWAMP_SERVER_URL` names the address.
   A `serverAddress` from a cloned repository's `.swamp.yaml` alone never
   receives it. When no other source supplies a token either, the CLI warns
   once that the file was not sent and how to send it, and a 401 from that
   server says the same before the login hint;
4. the `SWAMP_SERVER_TOKEN` env var. When `SWAMP_SERVER_URL` is set it pairs
   the token with that server alone; otherwise the token goes to the address
   the `--server` flag or `SWAMP_SERVE_URL` names. Both accept `ws(s)://` or
   `http(s)://` URLs, and a `SWAMP_SERVER_URL` that is not one matches no
   server: the CLI warns and does not send the token. A `serverAddress` from
   `.swamp.yaml` alone never receives it. When no other source supplies a
   token, the CLI warns once that it was not sent and why, and a 401 from that
   server says the same;
5. stored credentials in `~/.config/swamp/servers.json` (managed by
   `swamp auth server-login`);
6. for a hosted workspace's address (`<host>/w/<name>`) with no token from the
   sources above, a workspace token obtained through the host with the host's
   stored token, then kept in `servers.json`. See Sign-in in
   [serve-workspaces](../surfaces/serve-workspaces.md#sign-in).

`--token` and `--token-file` are mutually
exclusive. The file-based options (`--token-file`, `SWAMP_SERVER_TOKEN_FILE`)
keep tokens out of environment variables, which shortens their time in process
memory. Tokens are managed with `swamp access token mint/list/revoke`.

With `--auth-mode oauth`, users log in with the OAuth device grant flow (RFC
8628) against swamp-club. Serve is an OAuth client relay. It holds client
credentials (auto-registered on first start, or supplied via
`--oauth-client-id` or headless API key bootstrap) and proxies the device
authorization flow:

1. User runs `swamp auth server-login --server <url>`
   (`src/cli/commands/auth_server_login.ts`). `swamp auth login --club` (kept
   older spelling `--server`) is a different command, the swamp-club registry
   login.
2. CLI calls `GET /auth/info` on the serve instance to find the auth mode.
3. CLI calls `POST /auth/device`. Serve starts a device grant against
   swamp-club and returns a user code and verification URL.
4. User visits the URL, signs in to swamp-club, enters the code and approves.
5. CLI polls `POST /auth/device/token`. Serve polls swamp-club's token
   endpoint, gets an access token, and calls the userinfo endpoint for `sub`,
   `email`, `name` and `collectives`.
6. Serve applies the admission policy: the user must be in
   `--allowed-collectives` or `--allowed-users`, or admission is rejected.
7. On admission, serve mints a `swamp/server-token` with the user's collectives
   snapshotted on the token record, and returns `<name>.<secret>` to the CLI.
8. CLI stores the server token via `ServerCredentialRepository` and uses it
   automatically for later commands.

After the device flow, OAuth-minted tokens are no different from manually
minted ones. The WebSocket upgrade, cancel endpoint and all handler
authorization use the same `<name>.<secret>` token and
`authenticateServerToken` path. The one difference is collectives:
`authorizeOrReject` reads them from the token record (via a per-connection
WeakMap set at upgrade time), so `idp-group:` grants can match OAuth users.

Auto-registration: on first start with `--auth-mode oauth` and no stored client
credentials, serve registers an OAuth client via
`POST /api/auth/oauth2/register`. It stores the returned `client_id` and
`client_secret` in the vault (keys `oauth-client-id`, `oauth-client-secret`)
for later starts. There are two registration paths:

- **Headless (collective API key)**: if a collective API token with
  `oauth:manage` scope is supplied, serve validates it against `/api/whoami`.
  It then uses it as the bearer token for client registration and for resolving
  admin and allowed-user usernames. The key comes from `--club-api-key-file`,
  then `SWAMP_API_KEY_FILE` (both name a file holding the key, for container
  secret mounts), then `SWAMP_API_KEY`. The key is never stored in the vault; it
  is read on each boot for registration, name lookup and the club heartbeat,
  so rotating it needs a restart and no other step (other credential lookups
  re-read the file).
- **Interactive (device grant)**: otherwise, serve starts a device grant flow
  (RFC 8628) and waits for an admin to approve in a browser. The device grant
  access token is stored in the vault for later admin resolution.

Username resolution: at startup serve turns each `--admins` and
`--allowed-users` username into the provider's `sub`
(`src/serve/oauth_access_list_resolution.ts`). Results are cached in the
`oauth-resolved-admins` vault key, and a start whose names are all cached makes
no lookups. The rules for a name that does not resolve:

- **Not found (HTTP 404), name resolved before**: serve keeps the cached `sub`
  and logs a WARN. One wrong answer from the provider must not revoke an
  existing grant. The `sub` still identifies the original account, so whoever
  registers the name afterwards does not inherit it. Remove the name to drop it.
- **Not found (HTTP 404), name never resolved**: the name is skipped with an
  ERROR log, and serve starts with the rest. The failure is recorded in the
  cache, and the name
  stays skipped: restarts and edits to other entries never look it up again.
  Removing the name drops its record, so adding it back later looks it up
  fresh. Fixing a typo therefore takes one deploy; an account created after
  the name was added takes two (remove, then add back). Any automatic re-check
  would promote the name as soon as someone registered it, so a typo in
  `--admins` could be claimed by someone else and become an admin. One case
  remains: if the cache itself is lost (a new host or a rebuilt
  `_token-secrets` vault), every name is looked up again, including old typos.
- **Any other lookup error** (5xx, timeout, network): startup aborts. Dropping
  an existing admin would make `materializeAdmins` revoke their grant, so a
  provider outage must never shrink the list.
- **Fail closed**: serve refuses to start if no admin resolves, or if every
  allowed-user was skipped and no `--allowed-collectives` are set.
  `checkAdmission` admits everyone when both lists are empty.

`swamp serve check-config` runs the same lookups without starting the server or
writing the cache. It reads the auth settings the way serve does (flags, env
vars, then the config file) and looks up every name, including ones serve has
recorded as not found. It exits non-zero on any unknown name, so a typo is
caught before a deploy. It uses the collective API key
(`--club-api-key-file`, `SWAMP_API_KEY_FILE` or `SWAMP_API_KEY`) or the
`swamp auth login` credential, and sends it only when the provider has the same
origin as the swamp-club server that issued it (`SWAMP_CLUB_URL` for a custom
provider). The command is meant for configs that are not yet deployed, possibly
written by someone else, so a crafted `oauth-provider` must not receive the
token.

Collectives are snapshotted at login. The `CollectiveRefreshService`
(`src/serve/collective_refresh_service.ts`) re-resolves them for active tokens
every `--group-refresh-interval` (default 4 h, `0` to disable;
`src/cli/commands/serve.ts`), so swamp-club membership changes apply within one
interval.

v1 is specific to swamp-club. The OAuth client endpoint paths
(`/api/auth/device/code`, `/api/auth/device/token`,
`/api/auth/oauth2/userinfo`, `/api/auth/oauth2/register`) are hardcoded.
`--oauth-provider` accepts a custom URL, but only swamp-club is tested.

The `Sec-WebSocket-Protocol` and `?token=` transports remain for backward
compatibility with older clients. The header is preferred because reverse
proxies and CDNs log URL paths. Use TLS (`wss://`) for non-loopback
deployments.

### Extra headers for reverse proxies and tunnels

If `swamp serve` sits behind a reverse proxy or tunnel that needs custom HTTP
headers (e.g. `Tunnel-Token`, provider-specific access headers), clients can
add pass-through headers with the `SWAMP_SERVE_EXTRA_HEADERS` environment
variable. The format is newline-separated `Name: value` entries:

```
export SWAMP_SERVE_EXTRA_HEADERS=$'Tunnel-Token: abc123\nX-Proxy-Auth: def456'
```

The headers go on the WebSocket upgrade request (via Deno 2.x's non-standard
`WebSocket({ headers })` extension), on the HTTP requests the CLI sends to serve
(`workflow cancel --server` and `auth server-login` among them) and, for
workers, on every HTTP data-plane request. Those HTTP requests never follow a
redirect, so the headers and the token cannot reach another host; the error
names the redirect target and, when the redirect only moved the scheme, host or
port, the address to pass to `--server` instead. They are pure pass-through:
`swamp serve` does not read or require them. Values may contain secrets and are
never logged.

`swamp worker daemon enable` copies the variable from the shell that runs it
into the service definition. sudo's default `env_reset` drops it, so a system
service enabled with sudo needs `sudo -E` or
`sudo --preserve-env=SWAMP_SERVE_EXTRA_HEADERS`.

Reserved names (`Authorization`, `Host`, `Upgrade`, `Connection`) are rejected
so they cannot clash with swamp's protocol headers. Values with control
characters are rejected to prevent header injection. A name must be a valid
HTTP header name. A refused line is reported by its line number, never its
content, because a misplaced separator can put the secret in the name.

## No execution drivers

There is no driver abstraction. The `ExecutionDriver` interface,
`raw`/`docker`/custom selection, the driver type registry and docker bundle
mounting were removed. So were the `driver:`/`driverConfig:` fields in the
workflow, job, step and definition schemas, `defaultDriver`/
`defaultDriverConfig` in `.swamp.yaml`, the `--driver` CLI flags, the serve
protocol payloads, and `driver` fields on run events. (`ExecutionRequest` never
carried them.) YAML that still uses those fields fails loudly with an actionable
message instead of being silently stripped
(`src/domain/removed_driver_fields.ts`). Two execution paths remain:

- **Execute in-process** on the orchestrator's loopback executor: the
  single-host case, with no socket and no forced websockets. This is the old `raw`
  path, now called "the execution path".
- **Dispatch to a worker**, which also runs the method in-process, in its own
  swamp process.

Isolation and environment used to come from `docker` and custom drivers. They
now come from **how a worker is deployed**: a container for container
isolation, a GPU host for GPU access, a locked-down VM for a strong sandbox.
Labels describe the deployment and the scheduler matches on them. The only
capability lost is isolating locally on one host without a worker. Running a
local containerized worker beside the orchestrator brings it back.

## Enrollment

On first connect, the worker redeems its token, binds it to the machine's
durable id and receives a session credential. The orchestrator then admits it
into the pool:

```
worker → orchestrator   enroll {
  token,                       // enrolls one machine; then re-auths that machine for its lifetime
  instanceUuid,                // per-instance UUID generated at worker startup (in-memory only)
  machineId,                   // durable machine id persisted in the worker's cache directory
  protocolVersion,             // reuse the version on ExecutionRequest
  swampVersion,
  platform, arch,              // e.g. linux/x86_64
  labels: { region: "us-east", gpu: "true" },   // scheduling selectors
  resourceLimits: { ... },
  needsGatePass,               // optional: the worker has no swamp-club credential
}

orchestrator → worker   enrolled { workerId, sessionCredential, sessionExpiresAtMs, protocolVersion, gatePass? }   |   error { ... }
```

(`EnrollParamsSchema` / `EnrollResult` in `src/domain/remote/protocol.ts`. The
session credential TTL is 15 min, `DEFAULT_SESSION_TTL_MS` in
`src/domain/remote/session_credential.ts`, refreshed at 2/3 of the TTL.)

A worker advertises **labels** and platform/arch; there is no runtime to
negotiate. Shipping the swamp binary is meant to keep orchestrator and worker in
version lockstep, so the capability interfaces match. Enrollment enforces only
`protocolVersion` (already on `ExecutionRequest`), which rejects an
incompatible worker at enrollment rather than mid-run; `swampVersion` is
recorded but not compared (`src/serve/worker_gateway.ts`). Serve accepts
protocol versions 6 and 7 and refuses all others with `protocol_mismatch`.
**Upgrade and restart version 5 workers before upgrading serve** to a release
that removes version 5. If the existing serve cannot enroll the new workers,
first move serve to an intermediate release supporting both worker versions.
Version 7 moves `queryData` and
the `readOutput` list reads to the data plane (`POST /data/query`,
`POST /data/outputs`). Version 6 keeps both verbs on the control socket.
A data-plane read waits 60 s for serve by default;
`SWAMP_WORKER_QUERY_TIMEOUT_MS` on the worker host changes it (a positive
integer of milliseconds a timer can hold; anything else keeps the default), and
the timeout error names the variable. Writes keep their own longer bound.
For a fleet already on version 6, upgrade serve before moving workers to
version 7. A version 6 serve cannot enroll version 7 workers. A verb serve calls on the
worker is added without a version bump: the worker declares it in the optional
`capabilities` list of `worker.enroll` (`WorkerCapability`), the gateway keeps
the list on the pool entry and calls the verb only on a worker that declared
it, an older serve drops the list, and an older worker sends none. So a newer
worker still enrolls with an older serve, and rolling serve back keeps its
workers. The gateway keeps each worker's enrolled version on its pool entry and
snapshot, and serve builds every dispatch for the version of the worker it goes
to (see secret delivery below). The
`sessionCredential` is the short-lived bearer token for the worker's data-plane
HTTP/2 requests. The pool addresses a worker by its token name (the positional
`<name>` given to `swamp worker token create`) and its `instanceUuid`, and a
step may target either (see
[Scheduling](#scheduling-fan-out-and-provisioning)).

An enrollment has two parts (swamp-club#5747). Its **turn** on the gateway's
shared transition chain redeems the token: `EnrollmentTokenLedger`
(`src/serve/enrollment_token_ledger.ts`) reads the token record, checks it and
writes the binding, applying `redeemedToken`, the function the `redeem` method
also uses. A turn redeems every enrollment then waiting for its token, in the order
they came, in one write: each is accepted or refused on its own, and a burst does
not wait for a commit per worker. Before the turn ends it queues each worker's
**admission** on that worker's own key: the worker's record is written and the worker joins the pool. So a burst
waits in line only for token redeems, and one worker's admissions keep redeem
order. At most `MAX_CONCURRENT_ADMISSIONS` admissions write at once.

A shared turn that reads the pool first waits for the admissions redeemed before
it (`#admissionsLanded`): `revokeToken`, `rotateToken`, its re-stamp and
`deliverCurrentMint` for their token's, `serializeWorkerWrites` for all. A
revoke therefore still cuts off an enrollment in progress. An admission never
queues a shared turn, or the turn waiting for it would never end.

A worker that declares `enroll.busy` in `capabilities` is refused with the
retryable `enroll_busy` when it is still waiting for its turn, or for its
admission, after `DEFAULT_ENROLLMENT_WAIT_MS`, half its enroll timeout. One
refused after its redeem keeps its binding, so its retry spends no enrollment. The refusal carries
`retryAfterMs`; the worker waits that long plus as much again at random, and
does not count it towards the failures that make it exit, only towards its
five-minute retry budget. A part that has started is never refused, so exactly
one answer wins. A worker that does not declare it waits as before, since it
would count each refusal as a failure.

A worker's control socket can close while its enrollment waits or is being
recorded: its enroll call times out and it gives up on that socket. One that
closed before its turn is skipped without being recorded, and so is one whose
socket closed or whose call was cancelled while its token was being redeemed:
it stops before the pool or the worker's definition changes. Redeem has bound
the machine by then, so the worker's next attempt re-authenticates without
spending another enrollment (swamp-club#3984). One that closed while it was
being recorded is not admitted as connected: it is treated as a disconnect,
with the usual reconnection grace window. The worker's next connection then
enrolls normally, and the scheduler never offers a worker on a dead socket.

A worker's own record (busy and idle around a dispatch, draining,
disconnected, a verification outcome, a reconnect, a re-stamped mint) is
written on that worker's key of the gateway's transition tail, not on the
shared chain that orders token records and pool admission. Each write is queued
at the in-memory change it records, so a worker's records land in the order its
state changed, and a dispatch waits only for its own worker's earlier writes,
never behind another worker's enrollment (swamp-club#3988). A verification
outcome is the exception: it applies when its write runs, so a drain or
disconnect that landed while it was queued keeps its record, and a passed probe
promotes the worker only once its idle record is written. A write that is part
of a shared-chain turn (a revoke's disconnects, a rotation's re-stamp) queues on
the worker's key from inside that turn. An admission holds its worker's key
from its `already_connected` check until the channel's handlers are registered,
so a dispatch to a worker being admitted or reconnecting sends nothing until
the worker is wired. A dispatch still records busy before it sends the work,
and is refused unsent if that write fails.

Serve's control-plane writes (token redeem, worker enroll and status) look up
their definitions by type, in `models/<type>` and then the auto-definitions
directory, so enrollment does not slow down as a repository gains definitions
of other types (swamp-club#3405). A worker name already stored is read
directly at its name-derived path. A name with no definition yet, which every
fleet member without a stable `--cache-dir` brings, is answered from a name
index of the auto-definitions directory that serve keeps between lookups
(swamp-club#3984). The first such lookup after serve starts reads every stored
worker definition once. After that, a lookup lists the directory again only
when it changed, and reads only the files new since, plus any stored under an
id rather than a name. It is not constant time: during a burst of new workers
the directory changes with each one, so each new name costs one or two
directory listings, but no longer a read and parse of every worker definition.

A new worker that presents a valid secret does not pay those listings on the
gateway's transition tail (swamp-club#3987). Before its enrollment turn the
gateway checks the request off the tail: the token's definition is on this
node, the token is neither revoked nor expired, the machine is bound or has an
enrollment left, the worker is not already in the pool, and the secret matches
the current or live predecessor mint (`enrollmentTokenClosed`, `admitsMachine`
and `presentedTokenMint` in
`src/domain/models/worker/enrollment_token_model.ts`, which redeem calls too).
After the secret matches it also skips a worker `workerLabelRefusal` would
refuse: redeem refuses it without spending a slot, so a definition made for it
would be one more for every retry with a fresh machine id.
Then `ensureWorkerDefinition` creates the worker's definition under the
auto-definition lock, and the turn reads it at its name-derived path. The check
is advisory: anything it refuses or cannot read leaves the definition to the
turn as before, with a failure (not a refusal) logged as a warning, and redeem
still decides the enrollment. It runs before the
caller is authenticated, so at most `MAX_ENROLLMENT_PRECHECKS` run at once and
an enrollment beyond that takes the turn's own lookup. Its secret reads are
audited as `serve:worker-token-verify`. A token revoked between the check and
redeem leaves a definition with no state record, the same residue an enroll
that fails after creating its definition leaves.

A worker needs no swamp-club credential. `gatePass` is the serve's auth gate
pass, and a worker without a key of its own passes the gate on it. Such a
worker sets `needsGatePass`, and a serve with no pass to give refuses it with
`gate_pass_unavailable` before redeeming the token. Both fields are optional,
so the protocol version is unchanged. See
[Auth Gate, Remote workers](../surfaces/auth-gate.md#remote-workers).

### Enrollment tokens

A token admits a worker into the system; it is the unit of _logical
provisioning_. Each token is:

- **Named**: for audit and identification, and as the worker's handle in the
  pool (`ci-runner-3`).
- **Time-boxed**: `--duration` is a hard deadline for enrollment and
  reconnection. When it passes, the orchestrator disconnects a connected
  worker. Continuing past it needs the token rotated before it lapses (see
  "Rotating a token" below) or a new token.
- **Controlled enrollment**: `maxEnrollments` (default `1`) caps how many
  distinct machines a token can bind. A single-enrollment token binds the first
  `machineId` and rejects any other machine. A fleet token
  (`maxEnrollments > 1` or `"unlimited"`) appends each machine to a `bindings`
  list until the allowance runs out. Each fleet member gets its own pool name
  (`<tokenName>-<suffix>`) from a stable hash of its `machineId`.
- **Reconnect-for-lifetime**: any bound machine can re-authenticate with
  `{token, machineId}` as often as needed until the lifetime ends. This
  survives a broken control socket and a process restart or reboot: the
  worker returns as the same pool member without a new token.

**Labels a worker carries.** A worker offers its own labels at enrollment, and
the scheduler matches placement labels by exact value. Left at that, any valid
token lets its holder enroll with `fleet=k3s-prod` and receive that fleet's
work. Two opt-in controls contain a leaked token:

- **Bound labels.** `swamp worker token create --label key=value` (the mint
  method's `labels`) stores labels on the token record. Every worker enrolled
  with the token carries them, and they are fixed for a mint: `rotate` keeps
  them, and only a re-mint after a revoke or expiry can change them.
- **Reserved keys.** Serve's `reserved-worker-labels` names label keys a worker
  may carry only when its token supplies them. A token supplies its bound
  labels, and a fleet token that binds no `fleet` also supplies the automatic
  `fleet=<tokenName>`. The setting needs a restart, so a worker that enrolled
  before a key was reserved never keeps it: the restart makes every worker
  enroll again.

`workerLabelRefusal` (`src/domain/models/worker/enrollment_token_model.ts`)
refuses an offered key that the token binds to another value, and a reserved key
whose value differs from what the token supplies (or that the token does not
supply at all). Any other offered key is the worker's own, so with nothing bound
and nothing reserved a fleet worker's own `fleet` label still displaces the
automatic one, with a warning, as before. `redeem` runs the check after the
secret matches, so bound labels and reserved keys reach only a holder of the
secret. It runs before any binding is written, so a refused worker spends no
enrollment, and it also applies to a bound machine that reconnects. The gateway
passes the worker's labels and the reserved keys in force to `redeem`, and gives
the pool entry `effectiveWorkerLabels`: the automatic fleet label, then the
worker's labels, then the bound labels. A refusal reaches the worker as the
permanent `label_conflict`. A worker built before that code existed treats it as
retryable and stops only when its pre-enrollment retry budget runs out, so
upgrade workers before binding labels or reserving keys. Each refusal message
puts its phrase before any quoted key or value, so a quote inside a label cannot
hide the phrase from `codedRedeemFailure`. A `worker token create --server`
against a serve too old to record labels fails after printing the token with the
error code `labels_not_bound`, and tells the operator to revoke it. A label key
of `__proto__` is refused wherever labels are parsed, because a record schema
would drop it without an error and the token would bind nothing.

The token is a built-in **enrollment-token** behavior whose instances are swamp
data. Its states are `unused → enrolled → expired`, plus `revoked` from any
non-terminal state via `swamp worker token revoke`. The `unused → enrolled`
transition appends a binding (`machineId` + `enrolledAt`) to `bindings`. The
datastore has no compare-and-swap (concurrent saves to one item become
successive versions), so the **orchestrator process serializes all token and
lease transitions in memory**, including concurrent enrollment attempts. It is
the only writer of these behaviors, and enrollment for a given token is a
critical section. (If orchestrators ever scale out, the future primitive is a
conditional save that rejects unless `latest` matches an expected version.)
`TransitionTail` (`src/serve/transition_tail.ts`) is that serialization: the
dispatch service and the gateway each keep one, and each transition runs in a
`swamp.serve.transition` span recording its queue wait and the transitions
ahead of it on its chain. The gateway runs its token and worker transitions
on one chain. Any other enrollment-token method run in the serve process (a
behavior method run, a workflow step, a nested invocation) joins that chain
too: serve registers the gateway as the enrollment-token write ordering
(`src/domain/models/worker/enrollment_token_write_ordering.ts`), which the
method execution service runs every token method body through. The run commits
its open unit of work before its turn ends (`WorkerGateway.orderTokenMethodRun`):
a latest write carries no version check, so a commit left to the end of a
longer run would replace a later turn's. A token method with remote placement is
refused, by `workflow validate` and when the step runs, since the orchestrator
cannot order a write a worker makes. The dispatch service orders transitions per record instead
(swamp-club#4038): each step lease and each pending dispatch is its own data
item, so the record is the consistency boundary. A lease's acquire,
`mark_writes` and end run in order, but no lease waits on another lease's
transitions or on a pending dispatch. Leases and pending dispatches are
deliberately not ordered relative to each other, since nothing reads one to
decide the other. So a finished step's `complete` waits only for that lease's
own earlier transitions, and on the dispatch tail `queue_depth` counts
transitions ahead on the same record.

Lease transitions are written by `StepLeaseLedger`
(`src/serve/step_lease_ledger.ts`), not run as `swamp/step-lease` methods. Each
one reads the lease, applies the lifecycle the model's methods also use (the
pure functions in `step_lease_model.ts`) and writes the next version through
the same resource reader and writer a method run uses. It writes in a root
unit of work with no push, as the data plane does. Until the `leases`
definition exists, a transition runs as the method, which creates it. A method
run resolves, evaluates and records a whole run around that one read and
write. The model's methods stay the interface for `swamp behavior run` and
still run each transition at the same cost however many leases the instance
holds: an update method's deleted-resource check stops at the first live
resource rather than reading every lease the `leases` instance keeps
(swamp-club#3755).

Pending-dispatch transitions are written the same way by
`PendingDispatchLedger` (`src/serve/pending_dispatch_ledger.ts`): a step's
`enqueue` when it starts waiting for a worker, and its `mark_dispatched`,
`timeout` or `cancel` when it stops. It applies the pure functions in
`pending_dispatch_model.ts` that the methods also use, in a root unit of work
with no push, and falls back to the method run until the `pending` definition
exists. Transitions that arrive while that one fallback is creating the
definition wait for it and then write directly, so a fresh repository's first
burst of queued steps costs one output record, not one per step. Before
swamp-club#4292 each transition was a method run, so a saturated pool wrote
about two output records per queued step. The step does not wait for its
queue transitions, so one can start after the dispatching run's root ended;
its write then goes to the datastore's hook, or on a v3 datastore commits on
its own. The CLI:

```bash
swamp worker token create <name> --duration <dur>   # mint; prints the credential once
swamp worker token list                             # NAME, STATE, EXPIRES, ENROLLMENTS
swamp worker token revoke <name>                    # invalidate before expiry
swamp worker token rotate <name> [--duration <dur>] # new secret, same name
swamp worker token reveal <name>                    # show the current credential
```

**Cutting off a token's workers.** A token's authority ends for workers that
are already connected, not just at the next enrollment. Each pool member
records the mint (`createdAt`) it enrolled on; minting after a revoke reuses
the name, so a new `createdAt` is a new credential. Enrollment reads the
record once after `redeem` and takes the mint, `expiresAt` and
`maxEnrollments` from it; if that read fails the enrollment fails and the
worker retries, so no pool member is ever without a known mint or deadline.
When two records carry one name, the newest mint wins. `WorkerGateway.revokeToken`
(`src/serve/worker_gateway.ts`) removes every pool member bound to the token,
fleet members included, with **no reconnection grace window**. It revokes
their session and dispatch credentials at once and closes their control
sockets. A step in flight fails under the usual lost-worker rules (a no-write
step re-dispatches, a write fails the run). The worker treats the `token_revoked` or
`token_expired` rejection of its re-enrollment as permanent and stops. Workers are
cut off in three ways:

- **Immediately on revoke through serve.** `handleWorkerTokenRevoke` calls
  `revokeToken` after the revoke is saved, even when the request was cancelled
  or the token was already revoked, and returns the removed names as
  `disconnectedWorkers`. It runs on the gateway's transition tail, so an
  enrollment already in progress lands first and is cut off too. The revoke's
  own record write runs on that tail as well (`serializeTokenWrite`), so a
  redeem or rotate that read the record first cannot write over it.
- **On revalidation.** `WorkerTokenRevalidationService`
  (`src/serve/worker_token_revalidation_service.ts`) reads the token records
  once every 30 s and applies `enrollmentTokenBindingVerdict` to each bound
  token: a worker is cut off when its token is revoked, re-minted, or gone. A
  token counts as gone only when it has no readable record on two passes in a
  row, because a record that is present but momentarily unreadable (a remote
  datastore returning no content, a peer mid-sync) looks the same for one
  pass. A read failure such as I/O keeps every worker until the next pass.
  This covers revokes from the CLI without
  `--server` and on HA peers, whose record arrives through the runtime data
  poller, so a peer cuts workers off within the poll interval plus 30 s.
  Before the verdicts, the pass delivers a rotation made outside the gateway
  to the workers on its predecessor (see "Rotating a token").
- **On expiry.** The per-worker expiry timer, armed from `expiresAt` at
  enrollment, records `expired` and removes the worker the same way. The
  timer names the mint it was armed for, so a timer on a rotation's
  predecessor clears the predecessor instead of expiring the token.

A rotation's predecessor is not a re-mint: `enrollmentTokenBindingVerdict`
keeps a worker bound to the predecessor's `createdAt` until the predecessor's
`expiresAt`, and cuts it off as `expired` after that, so revalidation and HA
peers enforce a shortened rotation's clamp too. A worker on a mint older than
the predecessor is cut off as `retired`, since a second rotation dropped the
secret it holds.

**Rotating a token.** `rotate` replaces the secret and lifetime in place and
keeps the name, the bindings and the allowance, so each worker keeps its pool
name and with it its placement targets, fleet label, lane pins and history. The
successor is written under a fresh vault key
(`worker-rotated-token-<name>-<epoch-ms>`, a reserved prefix of its own with no
dot, which Azure Key Vault and GCP Secret Manager refuse) and the record points
at it, so the live secret is never overwritten before the record moves; a failed
record write leaves the old key and record as they were. The record keeps the
old mint as `predecessor` (`createdAt`, `expiresAt` clamped to the successor's,
`secretKey`). Without a duration the successor lasts the token's `lifetimeMs`
(set at mint, carried by every rotation; a record from before it falls back to
its own `expiresAt` minus `createdAt`) plus the old secret's remaining time,
capped at a tenth of the lifetime and at least 40 s (`rotationCarryOverCapMs`).
The carried-over time keeps a schedule one lifetime apart from drifting into an
expired token; the cap keeps rotations run more often from compounding, so a
credential never outlives its lifetime plus the cap. An explicit duration counts
from the rotation, and `rotate` logs a warning when the old secret had under 40
s left. `redeem` accepts either secret until the predecessor's deadline and
records in the machine's binding which mint it redeemed (`mint`), so the gateway
binds a reconnect to that mint and arms its deadline; a rotation the machine
saved over its own connection moves it too. A second rotation drops the oldest
mint and deletes its key; a re-mint after revoke or expiry deletes the rotated
keys the old record named. Only a missing predecessor key reads as a mismatch;
any other vault failure reaches the worker as a retryable `redeem_failed` with a
generic message, since an unrecognised redeem failure can name serve's own
paths. Retryable is bounded by the worker's pre-enrollment retry budget, so a
vault outage longer than that still stops a worker.

Through `--server`, `WorkerGateway.rotateToken` runs in three phases so
enrollments never wait behind a slow worker: the `rotate` method on the
transition tail; then, off the tail and with a timeout per worker,
`worker.token.rotate` to every connected pool member that declared the
`token.rotate` capability; then, on the tail, each worker that acknowledged and
still has the same `instanceUuid` moves forward to the new mint and deadline
(never back, when a later rotation already moved it), and every worker left on
the predecessor has its deadline pulled in to the predecessor's clamped
`expiresAt`. In the same phase the `rebind` method moves the binding of every
machine that wrote the successor to its token file, even one that left or
reconnected since, because the binding names the mint the machine holds on
disk; a binding never moves back. A worker started with `--token-file` writes
the successor back to that file atomically, keeping the file's mode and
writing through a symlink to its target; when the file cannot be written (a
read-only Kubernetes Secret mount) or the token came inline, it holds the
successor in memory only and reports it unpersisted. A worker refuses a
successor under another name.
Workers without the capability, that refuse, time out or are offline stay on
the predecessor until it lapses; the command reports them and prints the new
credential once for them. A worker still on a mint older than the predecessor
held a secret this rotation retired: the command says it will be disconnected,
and counts unconnected machines in the same position apart from those that can
still enroll on the predecessor.

`worker.token.rotate` is decided as `admin` on
`access:swamp/worker-token-rotate/<name>`, which an `access:*` grant also
matches, so a scheduled rotation can run as a principal granted only its own
tokens. Running the `rotate` method as a behavior still needs `admin` on
`access:*`. See "Access resources" in
`design/enablers/access-control.md`.

A rotation made outside this gateway (a workflow step or schedule running the
`rotate` method in serve, the CLI without `--server`, an HA peer) is delivered
by `WorkerTokenRevalidationService` before it applies any verdict. A record this
serve wrote itself starts that pass at once: a workflow step publishes
`ModelDataWritten` after its writes flush, a method run publishes
`ModelUpdated`, and `subscribeTokenWriteNudges` calls `nudge()` for an
enrollment token, which wakes the service's own loop so the pass never runs in
the step's unit of work. Anything else waits for the next pass: when the record
has a live predecessor and a bound mint equals it, the pass calls
`WorkerGateway.deliverCurrentMint`, which reads the record on the tail and runs
the same delivery and re-stamp phases for exactly the members on the predecessor
mint, then the verdicts judge the re-stamped mints. Only the predecessor
qualifies (`deliverablePredecessor`): it comes from rotating a live, unrevoked
mint, while an older mint may be one a revoke and re-mint replaced, so a worker
on it is cut off rather than handed the new secret. Two out-of-band rotations
inside one pass therefore retire the workers on the original mint, and a
rotation another process makes within one pass interval plus a delivery timeout
(about 40 s) of the predecessor's deadline can arrive too late, which the local
rotate output warns about. The gateway skips a member while a delivery to it is
in flight, remembers a refusal of a mint (no capability, an RPC refusal) so
later passes spend no transition on it, and retries a timeout on the next pass.
The outcome goes to serve's log; only `--server` returns it to the caller. If
the rotation's reply is lost, rotating again would retire the original secret,
so `swamp worker token reveal` reads the current credential back, locally or
through `--server`; the rotate command names it when its reply does not arrive,
and serve's own failure to read the new secret names it too. Reveal, like token
list and prune, reads only the repository's own namespace, so a token record
pulled from another namespace never chooses which vault entry it prints. Serve
sends the reply even when the request was cancelled, since the rotation has
already landed. Rolling serve back to a release without rotation strands every
worker still on the old token: that serve knows no predecessor, refuses the old
secret as a mismatch, and the worker stops for good.

The printed credential is **`<name>.<secret>`**. The name half finds the token
aggregate at enrollment without scanning the pool. The secret half is compared
in constant time with the plaintext stored in the vault.

The `instanceUuid` lives in memory only. It separates a _socket blip_ (process
alive, same UUID, same pool member) from a _process restart_ (new UUID, fresh
enrollment of the same machine). The token binds to the `machineId`, kept in a
`machine-id` file in the worker's cache directory. With a stable `--cache-dir`,
a worker keeps its original token across restarts and reboots while the token
lives. The default fresh temp cache directory gives a new machine identity per
process. `worker daemon enable` without `--cache-dir` therefore gives the daemon a
stable one (`/var/lib/swamp-worker` or `/Library/Application Support/swamp-worker`
for a system service, `worker-daemon-cache` in the swamp data dir for a
per-user one), so a restart, a reboot or an autoupdate restart returns as the
same machine. An autoupdate restart leaves a worker daemon whose unit or plist
sets no `SWAMP_WORKER_CACHE_DIR` running, and records that it must be
re-enabled with a new token. When the lifetime ends, the token is dead for everyone: the
orchestrator disconnects the worker and rejects re-enrollment. A replacement
machine needs a new token; a worker meant to outlive its token is rotated
before it lapses. Trust is bound
to the machine, not the process.

## Worker state is swamp data

The orchestrator does not keep the worker pool, token lifecycle or step leases
in a private in-memory registry. **Built-in behaviors** store them as **swamp
data**, through the same datastore and catalog as any method's output:

- a **worker** behavior: one artifact per enrolled worker, with name,
  `instanceUuid`, labels, platform/arch, resource limits, connection status,
  current load and the names of the [event sources](#event-sources-on-a-worker)
  it runs. Definitions are named `worker-<name>` because tokens and workers
  share one definition-name namespace; the pool-addressable `name` inside the
  data has no prefix.
- an **enrollment-token** behavior: the token lifecycle above.
- a **step-lease** behavior: which step is in flight on which worker.
- a **pending-dispatch** behavior (`swamp/pending-dispatch`): queued steps
  waiting for a matching worker, with states `waiting → dispatched | timed_out |
  cancelled | orphaned`.
- a **fleet-probe** behavior (`swamp/fleet-probe`): the probe described in the
  table above, used by `swamp worker verify` and `--verify-on-enroll`.

They ship with swamp and register at startup like its other built-ins. Because
worker state is ordinary data:

- **Provisioning and autoscaling become workflows.** A workflow can run
  `data.query('modelType == "swamp/worker" && attributes.status == "idle"')`,
  count busy workers or filter by label, then decide whether to mint a token
  and launch another host. Filter on `modelType`, because definitions are named
  `worker-<name>`; content fields sit under `attributes` and load on demand.
  The control plane is visible through the primitive workflows already use.
- **Lifecycle history is built in.** Data is versioned-immutable (see
  [Data semantics](#data-semantics)), so each status change is a new version. A
  worker's full enroll → busy → idle → expire history can be queried for audit
  and debugging.
- **Reports and the CLI already work.** `swamp data query`, reports and any CEL
  helper read worker state like any behavior output. No separate "pool status"
  store is needed: the dashboard's Workers view (`/dashboard/workers`) is a
  read-only projection of these same records — worker state through
  `worker.list`, and the step leases on each worker's slots through
  `worker.lease.list`, which looks leases up by name (`lease-<dispatchId>`,
  since a lease id is its dispatch id). `worker.list` needs `read` on
  `access:worker`; `worker.lease.list` needs `admin` on `access:*`.
  Disconnected workers stay on the map
  for a viewer-chosen TTL, bounded by the worker GC's default 24 h grace
  period below.

The scheduler reads and writes this data as its source of truth, so there is no
second store to drift out of sync.

The cost is churn. Every busy/idle flip and lease change is a new version, and
`swamp data gc` is manual and never removes a `lifetime: "infinite"` record
(it only trims each record's version history). So the built-in
behaviors **declare retention up front**: bounded `garbageCollection` version
counts (worker 20; token, lease, pending-dispatch 10; fleet-probe 1), with
`lifetime: "infinite"` on all but the fleet probe
(`src/domain/models/worker/*_model.ts`). `swamp data gc` (or automatic
retention) trims the history to those counts; until it runs, every version
stays on disk.

A status change records only that version. `WorkerStatusLedger`
(`src/serve/worker_status_ledger.ts`) writes the gateway's status changes
(busy, idle, draining, disconnected, unverified, and a reconnect's status)
instead of running `swamp/worker` `set_status`. It reads the worker's `state`
record, applies the transition the method also uses (`nextWorkerState` in
`worker_model.ts`) and writes the next version through the same resource
reader and writer, in a root unit of work with no push, as `StepLeaseLedger`
does for leases. A method run also saves an output record, a run log and an
evaluated definition, and a dispatch changes status twice, so before
swamp-club#4285 those grew with the number of dispatches. Until a worker's
definition exists a change runs as the method, which resolves it. The method
stays the interface for `swamp behavior run`. Its outputs expire after a day
(`outputLifetime: "1d"`), which also bounds the backlog older serves left
behind. The `swamp/pending-dispatch` methods declare the same lifetime for
the outputs left from before `PendingDispatchLedger`.

The serve holding a worker's connection owns that worker's record. Each status
write carries the enrollment of the live connection (`statusWriteBase` in
`worker_model.ts`): a record that is missing, or that names another instance, is
rebuilt from the connection rather than refused, unless that instance is live
and another serve owns it, and a missing definition is created again first. A
departure (`draining`, `disconnected`) is written only over the departing
instance's own record that this serve owns (the record's `owner`), so a serve a
worker has left never stamps the enrollment on another serve as gone, even when
the same worker process moved there. Two serves over one remote datastore number
versions from their own caches, so a serve the worker left can publish versions
that collide with the new enrollment's and a pull then brings back the old
record. After every runtime-data pull that changed files, and after a quiet one
at most every five minutes (`QUIET_REASSERT_INTERVAL_MS`, since a step-start
pull may already have brought the change), the gateway rewrites the record of
each connected worker whose record says it is gone (missing, `disconnected`,
another instance `draining`, or its own instance owned by a dead serve it left),
or whose own record names other event sources than it runs,
numbered above what the pull brought, and
publishes it through the sync gate (`reassertConnected`). A record naming
another instance that is still idle, busy or unverified, owned by another serve,
is left alone by both rules, with a warning on reassert, so two serves holding
one worker name never take turns overwriting it. Enrollments and departures are
also published through the sync gate as soon as they are written, on a chain of
their own so the reply never waits on the datastore. A publish queued while
another waits is dropped, since the one waiting carries every write made before
it starts. Shutdown writes and publishes the departure of every worker still
connected before it disposes the gateway, while the store is open. From then on
the gateway refuses enrollments (`serve_stopping`, which workers retry), writes
no other status and reasserts nothing, arms no token expiry or grace window and
records no expiry, and the socket closes that follow when the listener stops
write nothing more; disposing the gateway clears the timers already armed. A
departure written after the store closes is lost, and an unpublished one is lost
to the next model-lock pull, which replaces the cache's latest markers with the
remote's. If the busy write before
a dispatch still fails, the gateway refuses the dispatch unsent with
`state_unrecorded`. The step then goes at once to another worker that can take
it, preferring others for the rest of its scheduling; when that worker is the
only candidate, the step waits for it until its queue timeout instead of failing
at once. A step with no queue timeout (`queueTimeout: 0`) instead fails once no
matching worker's state could be recorded for at least `MAX_UNRECORDED_REFUSALS`
(five) refusals spanning `UNRECORDED_GIVE_UP_MS` (one minute), counted from when
every candidate had refused this way; a dispatch that reaches a worker, which
was recorded first, starts the count again, so a brief write failure is ridden
out. Its error names the placement and the last worker and points to the serve
log, which records the write error, so serve-local detail never reaches the
client.

**Worker, token and bookkeeping reaping:** `WorkerGcService` runs on the serve
side 5 minutes after serve starts and then hourly (default grace period 24 h),
so a serve restarted more often than hourly still reaps (swamp-club#4287). A
shutdown stops a running bookkeeping reap at its next record, also while it
is still listing what to reap, so a large backlog never holds up serve's exit. The grace
period is the repository's `.swamp.yaml` `garbageCollection.bookkeeping` (never the
shared `retention`) when `automatic` is on, read on every cycle (swamp-club#3473). Each cycle has two
independent parts, so a failure in one never skips the other:

- **Workers and tokens.** It prunes worker records disconnected for longer than
  the grace period, then removes their stale bindings from enrollment tokens
  with the `prune_bindings` method. A worker this serve holds in its pool
  (connected, or within its reconnection grace window) is never pruned, whatever
  its record says. A worker is deleted by the definition id its record names. A
  record whose id is not the named definition's is removed on its own: when a
  peer's definition holds the name, that definition and its token bindings are
  left alone; when no definition holds it, the record's token is checked for
  stale bindings as a deleted worker's is. A record under a peer's definition
  is never written again, because a serve writes a worker's record under the
  definition that holds its name. So it is pruned once unseen (by its
  `lastSeenAt` or `disconnectedAt`, whichever is later) for the grace period,
  whatever its status and even while the name is live, once the named
  definition holds a record of the name. A worker's state is written only when
  it enrolls or changes status, so an idle live worker keeps an old
  `lastSeenAt`, and its only record is never pruned. `swamp worker list` leaves
  such a record out. Two serves that enroll one worker name before either
  pulls the other's definition leave one behind. `swamp worker prune` is the CLI
  equivalent. Both export the prune's stages as `worker_delete` phases (see
  [serve phase telemetry](./serve-phase-telemetry.md#worker-deletion)).
- **Step leases and pending dispatches.** It deletes every ended record — a
  lease that is `completed`, `failed` or `expired`, a dispatch that is
  `dispatched`, `timed_out`, `cancelled` or `orphaned` — whose `endedAt` is
  older than the grace period (`src/domain/models/worker/bookkeeping_retention.ts`,
  `src/serve/bookkeeping_gc.ts`). Active leases and waiting dispatches are never
  touched. There is no CLI equivalent; only serve writes these records.
- **Enrollment tokens.** In the same reap, it deletes enrollment token records
  that were revoked or have expired longer than the grace period ago and that
  no worker record (connected or not) names. A worker record it cannot read
  stops that reap, so an unknown reference never lets a token go. A catalog
  row whose record is gone from disk (a push that removed a peer's delete
  leaves the row) names nothing, is not counted as unreadable in any part of
  the reap, and is dropped from the catalog. Fire records and dashboard
  sessions are not bookkeeping: they keep their own fixed lifetimes.

Both parts only list records in the repository's own namespace. So do
`swamp worker prune` and the admin `worker.prune`: every prune path takes its
worker and enrollment token listings from one helper
(`src/serve/worker_prune_listing.ts`), so a record pulled from another
namespace is never previewed, counted, used to choose a token's stale bindings
or deleted. Its token listing is `createWorkerTokenListDeps` in
`src/libswamp/worker/list.ts`, which `swamp worker token list` and the admin
`worker.token.list` use too, so token list reads only the repository's own
namespace as prune does: a token is usable only in the repository whose vault
holds its secret, and each row names that vault entry. `swamp worker list` still
shows every namespace's workers. Both parts commit their deletes to a remote
datastore as sync-gate units — the worker prune as one unit, the bookkeeping
reap in batches of 100 — so a poller pull cannot restore a deleted record before
its push (see the sync gate in
[datastores.md](datastores.md#markdirty-contract)).

### Boot reconciliation

When `swamp serve` starts, it sweeps the three bookkeeping behaviors for records
left stale by a crash or unclean shutdown:

- **Step leases** in `active` state → `expired` (the worker is gone; no step is
  running).
- **Pending dispatches** in `waiting` state → `orphaned` (no in-memory queue
  episode exists to fulfill them).
- **Workers** not in `disconnected` status → `disconnected` (no live WebSocket
  session backs them).

Each record names the serve process that wrote it (`owner`: instance id, pid
and host identity, `src/domain/models/worker/orchestrator_owner.ts`). The sweep
settles only records whose owner is gone. A serve started beside a live one (an
overlapping restart, or a team-mode promotion while the previous leader still
runs) leaves that process's leases, queued dispatches and workers as they are,
judged as queued runs are: on this host by pid, elsewhere by a fresh heartbeat.
At boot an owner nothing can judge counts as gone. The pass that replays queued
runs every 5 s then checks each owner it left records to, and settles that
owner's records once it is gone. Only owners seen at boot are rechecked, so
records a peer writes later and leaves by dying are settled at the next boot.
Records written by a release that names no owner are settled at once, as
before, so a restart from such a release still expires the old process's
records.

The sweep writes each record's next version directly
(`sweepStaleRecords` in `src/serve/boot_reconciliation.ts`), in a root unit of
work with no push. At boot it runs before any transition can, so it keeps the
sole-writer invariant. The later pass runs while serve takes workers, so it
settles worker records inside the gateway's write ordering: it re-reads each
record there and leaves one the gateway holds or that no longer names the gone
owner, since that worker has re-enrolled with this process. A worker's own
writes run on its key of the tail rather than that ordering, which needs no
more: a worker has such writes only once it enrolled with this process, which
stamped this process as its owner, and the sweep settles only records naming a
gone owner. A lease or queued
dispatch is written only by its owner, so it needs no such ordering. An owner
whose settling write failed stays on the list and is retried on the next pass. A failed write logs a warning and startup continues; one corrupted
record cannot stop the orchestrator from serving.

The sweep finishes before `Deno.serve` accepts traffic. A worker that
reconnects during the sweep re-enrolls normally afterwards: the sweep
transitions its stale record, and re-enrollment creates a new one. On a clean
boot nothing matches and nothing changes, but the
`"Boot: sweeping stale records"` line is logged either way
(`src/cli/commands/serve.ts`).

## The remote `MethodContext`

On a worker, the injected `MethodContext`
(interface in `src/domain/models/model.ts`) is built from **proxy adapters**
(`createRemoteMethodContext` in `src/worker/remote_method_context.ts`). Each
capability call becomes a request that the orchestrator runs against the real
repository, returning the result.

```
WORKER                                  ORCHESTRATOR
──────                                   ────────────

method code (unchanged)
  ├─ context.queryData(expr) ──ws────▶   dataQueryService.query(expr)
  │                          ◀──────────  records
  ├─ context.writeResource(...) ─h2──▶   dataRepository.save(...)   (durable now)
  │                          ◀──────────  DataHandle
  ├─ vault secret resolution ──ws────▶   vaultService.resolve(...)
  │                          ◀──────────  secret (scoped to this step)
  └─ emits run events ─────────ws────▶   persisted + streamed to client
```

The method author API (`context.writeResource`, `context.createFileWriter`,
`context.queryData`) is unchanged. Only what sits behind it differs: local
in-process repositories on the loopback executor, and on a worker, remote
proxies (control-plane RPCs for metadata, the HTTP/2 data plane for bytes).

Not every injected dependency is an RPC stub. `createCelEnvironment` is a
factory. On a worker it is the plain local `createExtensionCelEnvironment`
(`src/infrastructure/cel/cel_evaluator.ts`), which registers arithmetic
overloads only and has no data-access leaves to proxy. A method that wants data
inside a CEL expression fetches it first through `context.queryData` /
`readResource`.

`readResource` on a worker is the same `createResourceReader` a local run uses,
built over the remote data repository and vault service proxies and fed the
verified bundle's resource specs by the runner (`exec_dispatch.ts`), so a
legacy untagged record's sensitive fields resolve from the schema and a
malformed sensitive-fields tag refuses the read exactly as locally
(swamp-club#3530). A record stamped with `_swamp.kind` never takes that
fallback (swamp-club#3684). The dispatch's own `resourceSpecs` carry
descriptions only.

## The capability protocol

The proxied calls must be a **closed, named set of verbs**, because any
capability that is not proxied is a method that silently fails on a worker.
The inventory below walks the `MethodContext`
(`src/domain/models/model.ts`), the `DataWriter` interface and the injected
service ports (`UnifiedDataRepository`, `VaultService`, `DefinitionRepository`,
`OutputRepository`, `DataQueryService`). Each context member is a proxy verb, a
data-plane route, worker-local, or shipped state. There are ten control-plane
verbs (`RemoteMethod.capability.*` in `src/domain/remote/protocol.ts`, served by
`src/serve/capability_service.ts`) plus the data-plane routes
(`src/serve/data_plane.ts`):

| Operation        | Backed by                                                                             | Transport | Notes                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------- |
| `getData`        | repo reads (`findByName`/`findById`/`getContent`/`stream`), `context.readResource`    | ws + h2   | ws resolves `latest`→version; `GET /data/{type}/{modelId}/{dataName}/{version}` streams bytes (dispatch-scoped)   |
| `queryData`      | `dataQueryService` / `context.queryData` / `context.readModelData` / `context.findResource`, attribute loading | h2 (v7)   | `POST /data/query`, streamed; ws for v6. Control-plane records excluded (below). `select` projection rejected  |
| `listVersions`   | `repo.listVersions`                                                                   | ws        | Version history for one item. Needs an active dispatch but no type scope; control-plane types list nothing        |
| `deleteData`     | `repo.delete`, `repo.removeLatestMarker`                                              | ws        | Used by lifecycle/GC-aware methods                                                                                |
| `resolveSecret`  | `vaultService.get` / `getAnnotation`                                                  | ws        | Direct reads use the denylist and allowlist. Resource claims use the protected load route.                                   |
| `putSecret`      | `vaultService.put` / `putAnnotation` / `deleteAnnotation`                             | ws        | Denylist only (below)                                                                                             |
| `readDefinition` | `definitionRepository.findByName` / `findById` | ws | Lazy-load; no cache. By name, then by id for a UUID (below). A control-plane type reads as not found |
| `readOutput`     | `outputRepository` execution-history reads                                            | ws + h2   | Single reads on ws; `findAll`/`findByDefinition` via `POST /data/outputs` on v7. A control-plane type reads empty |
| `resolveModel`   | `findDefinitionByIdOrName` over the definition repository; `definitionRepository.findByNameGlobal` | ws        | Workflow step behavior resolution. Skips control-plane definitions, so one cannot shadow a behavior               |
| `runModel`       | `ModelInvocationService.invoke` in the dispatching step's context | ws | Runs the target on the orchestrator. No deadline. Needs the `run.model` capability (see [Nested runs from a worker](#nested-runs-from-a-worker)) |
| resource write   | `POST /data/resource` → `writeResource`                                               | h2        | Durable immediately. Carries the method's `overrides` (tags, lifetime, garbageCollection), validated at serve     |
| resource delete  | `DELETE /data/resource`                                                               | h2        |                                                                                                                   |
| file write       | `POST /data/writers` (open) → `/content` (stream + finalize) or `/line` + `/finalize` | h2        | `writeLine` lands per request (live logs). The open carries the writer's `overrides`, validated at serve          |
| extension assets | `GET /bundle/{fingerprint}`, `GET /bundle/{fingerprint}/file/{relPath}`               | h2        | Cacheable by fingerprint                                                                                          |
| secret load      | `POST /data/secrets` → `vaultService.get` (`DispatchSecretLoads`)                     | h2        | Dispatch credential only; the dispatch's bag or a verified claim, while the lease holds; `no-store` (below)       |
| `log` / `event`  | run-event stream                                                                      | ws        | `rpc.stream` frames; flows to client and the run log (below)                                                      |

`readDefinition` and `resolveModel` answer for an id or a name, and the worker
keeps a hit only when the field it looked up matches, so its
`definitionRepository` finds what a local one would. Serve passes only a whole
UUID to `findById`, which builds a file path from the id. Definitions cross as
`Definition.toData()` and the worker rebuilds them with `Definition.fromData`.
An older serve sends the private fields instead; the worker passes those
through unchanged, since rebuilding would read them as empty. `findAll`, `save`
and `delete` are not proxied and throw.

A resource write or file writer open the writer refuses (an undeclared spec, a
reserved name or a reserved `_swamp.*` tag) is a 400 carrying the writer's
message, and nothing is opened or saved.

The orchestrator writes a step's output to its run log, wherever the step ran.
A worker's method logger has no run log to write to, so each line travels as an
`output` method event and `MethodExecutionService` writes it through the run
logger at the level the event carries, before passing it on to the client.
Lines the method wrote to the console on the worker come back in the dispatch
result's `logs`; `DispatchService` turns them into `output` events too, for a
failed dispatch as well as a successful one. They arrive only once the dispatch
returns, so a step's console lines follow all of its streamed lines in the log
rather than interleaving with them. A failed dispatch's result also names the
outputs the method wrote before it threw: `DispatchService` attaches them to
the error it throws, and `MethodExecutionService` rebuilds them from the
datastore as the error's `dataHandles`, as for an in-process failure, so the
failed step, its output record and the failure's method-summary report list
them. What is published after the failure is still only the data plane's
`writtenVersions`, which leave out ephemeral data. A dispatch whose worker was
lost has no result and so names no outputs. The worker scrubs both with its own
`SecretRedactor` before they leave. It learns the values the load route and
the vault proxy return before the method receives them,
so a secret the method learns while it runs is masked where it is first
written. The event is worker-supplied, so the orchestrator checks its shape and
splits a multi-line `line` into one record per line.

Control-plane records (grants, groups, tokens, workers, leases, pending
dispatches, fleet probes; `src/domain/models/control_plane_types.ts`) never
reach a worker. Every read above (`queryData`, `listVersions`,
`readDefinition`, `readOutput`, `resolveModel` and the data-plane `GET`)
answers as if they do not exist, in any spelling of the type
(`src/serve/worker_control_plane_visibility.ts`). `queryData` leaves them out
of the query itself, so a broad predicate returns the remaining records rather
than failing; a hidden record that still turns up fails the query. The one
exception is a fleet-probe dispatch reading its own `swamp/fleet-probe`
records. When the server cannot tell which dispatch a read belongs to, every
control-plane type is hidden (swamp-club#3129).

`resolveSecret` checks the infrastructure denylist and a per-step allowlist:
the vault references the step's secret bag holds for method and global
arguments. Serve also includes any `vault.get()`
expression still written in the dispatched args
(a direct dispatch such as the fleet probe). The allowlist is disabled when the
dispatched args hold a dynamic vault reference; a workflow step's references
are evaluated before dispatch, so its allowlist is always exact
(swamp-club#3529).

To read a tagged sensitive field, a worker sends a resource claim (name and
version) to the protected load route. Serve looks up the record under the
dispatch's behavior type and model id,
checks its canonical name, version, and owner, and admits the read only if a
tagged location of the record holds that exact
reference as its whole value: the value at a listed path, or each top-level
key's own value under the `*` tag, never anything nested below one. The claim
rests on the data writer vaulting every present sensitive value, reference
text included and each `sensitiveOutput` key by its own name, and on the
`_swamp.` tag prefix being written by swamp alone, so a tagged location only
ever holds a reference the writer made. Under `sensitiveOutput`, a nested
schema-sensitive field still populates its configured vault key, but only
the whole top-level value's reference is persisted; a child cannot overwrite
its parent's reference. Metadata and content reads follow symlinks only within
the requested behavior's directory, with that boundary derived from the
canonical datastore root rather than from a potentially linked model directory.
Literal dotted field names use a hash of their exact name in generated vault
keys, so `a.b` and `a..b` remain distinct. Duplicate resolved vault targets,
including explicit `vaultKey` collisions, are refused before any value is stored.
The writer refuses property-name collisions caused by redaction and checks
that the final serialized object's tagged references match those generated by
preparation. It validates those bytes before committing any vault values, so
a rejected update leaves the previous resource's secrets intact. Only then
does it stamp `_swamp.sensitiveFieldsVersion: "1"`. Redaction works on the
payload's JSON structure, so the bytes stay valid JSON (swamp-club#3754). Serve requires this
version before a claim can grant access. Older records can carry forged tags
or unvaulted dotted keys, so their tags alone cannot authorize a read. Such
records remain readable when the dispatch's bag independently admits the
reference. Serve remembers each verified record's references for the dispatch,
so a read of several tagged fields parses the record once.

Before the reply leaves, the value joins the dispatch's `SecretRedactor` on
its `ActiveDispatch` registration. The data plane scrubs it from resource writes,
alongside sensitive literals in the arguments (swamp-club#3527), when it is
marked: a resource claim's value always is, and a value of the dispatch's own bag
is when `ActiveDispatch.markedReferences` names it. Serve computes that set from
its own schemas, never from the worker's request. A value a method reads with
`context.vaultService.get` is masked in output only, unless the set names it.

`putSecret` checks only the denylist, because write targets are not declared
in vault expressions. The denylist (`src/serve/dispatch_secret_authorization.ts`)
also runs first for `resolveSecret` and the data-plane load route, which refuses
with `reserved_secret`. It covers the `server-token-*` and `worker-token-*` key
prefixes, `oauth-client-secret`, `oauth-access-token-*`,
`oauth-bootstrap-access-token`, `oauth-resolved-admins`,
`oauth-resolved-grant-usernames`, and the control-plane token-secrets vault by
name. Key prefixes match case-insensitively in every vault and for every
principal, so `worker token create --vault` does not make a token's secret
readable by a dispatched step. Steps run in process on serve's host are not
dispatched and are held only to vault scope.

Both verbs, and data-plane writes of sensitive fields, are also held to the
dispatching run's vault scope (swamp-club#2676; see
[access-control § Vaults](access-control.md#vaults)). The dispatch captures
the run's `RunVaultAccess` when the step is dispatched, as it captures trace
headers, and `CapabilityService` enters it for both `resolveSecret` branches
(value and annotation) and for `putSecret` (put, `putAnnotation`,
`deleteAnnotation`); the data plane writes that dispatch's sensitive fields
inside it. Worker behavior code is therefore held to the same rule as in-process
code: the triggering principal's vault grants and the workflow's `vaults:`
list. Decisions read the current policy, so a revocation applies to later
calls of a dispatch already running. The data plane builds its vault service
with the run's `defaultVault` and vault config directory, so a worker's
sensitive write lands in the vault the pre-run check approved.

The inventory must be complete for correctness. Re-walk it against
`MethodContext` whenever a context member is added; it is pinned behind the
negotiated `protocolVersion`. Workers still hold no datastore. Artifact bytes
use the HTTP data plane, which
also ends at the orchestrator; everything else is control-plane metadata.

Implementation note: the data-repository port has members the verbs
do not cover. These are synchronous members (`listVersionsSync`,
`findAllGlobalSync`, ...) that cannot make a network round-trip, whole-store
enumeration (`findAllGlobal`, `findAllForModel`), and raw write and maintenance
members (`save`, `allocateVersion`, `rename`, `collectGarbage`, path
accessors). Writes go only through the remote writers. On a worker, each of
these fails loudly with an `UnsupportedOnRemoteWorkerError` that names the
member and points to the loopback executor.

The remaining context members do not proxy:

- **`repoDir`** points to a per-dispatch scratch directory on the worker.
  Workers have no repository checkout, so reading repo contents through it is
  unsupported remotely. A method that needs repo files runs on the loopback
  executor, or on a worker deployed with a checkout and labeled to match.
- **Local compute stays local.** Subprocesses (`Deno.Command`, used by the shell
  behavior) and outbound network calls run on the worker, which is what remote
  execution is for. Their credentials and environment come from the shipped
  environment (below) or vault-resolved inputs. `cloudControlClientFactory` is
  `undefined` on a worker (`src/worker/remote_method_context.ts`); a method that
  needs it runs on the orchestrator.
- **`createCelEnvironment`** is the local extension environment (above), with
  no data-access leaves.
- **Not available on a worker.** `context.approveWorkflowGate()` and
  `context.rejectWorkflowGate()` return `{ ok: false }` with an error naming the
  call (`src/worker/remote_method_context.ts`). Gate control stays on the
  orchestrator.
- **Provider code never ships.** Vault and datastore providers run on the
  orchestrator behind `resolveSecret`/`putSecret` and the data verbs; a worker
  speaks verbs, never providers. Report providers do not ship either: checks
  are skipped for remote steps and reports run at the orchestrator (see
  [Checks and reports](#pre-flight-checks-are-skipped-for-remote-steps-reports-run-at-the-orchestrator)).

### Nested runs from a worker

`context.runModel()` on a worker asks the orchestrator to make the nested run.
The target's method runs in the serve process, not on the worker, so no other
worker is needed and none is scheduled. The rules of a local call apply
([Cross-Behavior Invocation](../primitives/behaviors.md#cross-behavior-invocation-contextrunmodel)):
the target's lock, `calledBy`, output lineage, vault scope, step grants, and the
depth, cycle and call-count limits.

- **The step's own context.** A worker's request arrives on its control socket,
  outside the run that dispatched the step. `MethodExecutionService` therefore
  binds the call to the step's asynchronous context when it dispatches, and the
  dispatch carries the bound function (`ActiveDispatch.runModel`). A call on the
  step's own behavior uses the lock the step holds. The worker supplies only
  what a local caller passes to `runModel`; it cannot name a caller, a principal
  or a parent run.
- **Refused targets.** A worker can be compromised without serve being so, and a
  nested run executes with serve's permissions. `WORKER_RUN_TARGETS`
  (`src/domain/models/worker_run_targets.ts`) refuses control-plane types, the
  federation records (`swamp/serve-member`, `swamp/serve-share`) and
  `command/shell`, before any lookup or creation. A definition of one of
  swamp's own types, named by its name, reads as not found. A test walks the
  built-in types, so a new one is refused or excepted on purpose. The policy
  travels in the invocation tracking, so it also holds for every `runModel` call
  below the worker's: a target cannot reach for the worker what the worker
  cannot.
- **Installed types only.** These calls never auto-install a missing extension,
  as a local call may. Every other installed type may be called, so an extension
  method that runs a command it is given stays reachable; step grants
  (`--steps-require-explicit-grant`) narrow that.
- **Remote-only mode.** A nested run has no placement, so a `--remote-only`
  serve refuses it, with a message that says to use a placed step.
- **Write-bearing.** The dispatch is marked write-bearing before the nested run
  starts, so a worker lost after that fails the step and never repeats the run.
- **Lifetime.** `DispatchNestedRuns` (`src/serve/dispatch_nested_runs.ts`) holds
  a dispatch's nested runs. The runner waits for every call before it reports a
  result, and serve waits for every run before it settles the lease or takes the
  step's locks back. A lost worker or a cancelled step cancels them first.
- **What crosses the wire.** Options travel as JSON. The answer holds data
  handles without their `attributes`, which are the values as the method wrote
  them, before redaction, or an error message, masked and with the repository
  path removed. No stack is sent. Every value serve delivers to the worker joins
  the run's redactor as well as the dispatch's, so one passed on as an argument
  is masked in the nested run's log and run records, and in the data it stores
  when the value is marked secret.
- **Versions.** Serve offers `run.model` at enrollment. A worker enrolled with
  an older serve returns `{ ok: false }` naming the upgrade, and an older worker
  never asks.

## The execution environment

Methods read environment variables (`Deno.env`), and their subprocesses inherit
them. On one host that is the orchestrator's environment; a worker host's own
environment is an accident of deployment. To keep remote runs the same as local
ones, **the orchestrator snapshots its full environment and ships it with every
dispatch**. The worker holds the snapshot in memory for the step, applies it to
the method's execution context and any subprocesses it spawns, and drops it
when the step ends. Nothing is stored on the worker, and an idle worker holds
no environment.

The snapshot **overlays** the worker's base environment rather than replacing
it. A small fixed denylist of process-identity and host-runtime variables is
never shipped. The worker host keeps its own `HOME`, `USER`, `USERNAME`,
`USERPROFILE`, `LOGNAME`, `SHELL`, `PATH`, `PWD`, `TMPDIR`/`TEMP`/`TMP`,
`HOSTNAME`, `TERM`, `XDG_*`, `DENO_*`, swamp's own `SWAMP_*` runtime
variables, the orchestrator's OpenTelemetry settings (`OTEL_*`) and its W3C
trace context (`TRACEPARENT`, `TRACESTATE`) (matched case-insensitively;
`src/domain/remote/environment_snapshot.ts`). These describe where the process
is running, which is what remote execution changes. A dispatch carries its
trace context explicitly as `execution.traceHeaders`. The worker drops any
`TRACEPARENT` or `TRACESTATE` it inherited itself before applying them, so an
untraced dispatch starts its own trace. Shipping the
orchestrator's `HOME` or `PATH` would silently break the worker's tool
resolution, cache and config locations, and subprocess lookup. The denylist is
fixed in code and versioned with the `protocolVersion`, so both sides agree on
it.

This is also how ambient credentials reach a worker. Cloud SDKs built by
extension code, CLIs run by the shell behavior, and anything else that
authenticates from the environment work on a worker as on the orchestrator
host. `env.*` runtime expressions are unaffected: like `vault.get(...)`, they
already resolve on the orchestrator at dispatch time. The snapshot covers the
ambient reads inside method code and its subprocesses.

By default, as a trade-off, every dispatched step sees the orchestrator's
whole environment, the same ambient access as running on the orchestrator host.
An operator scopes it with serve's `dispatch-env-allow` (flag, `serve.yaml` key
or `SWAMP_DISPATCH_ENV_ALLOW`): only the listed names ship (matched
case-insensitively, still minus the denylist), and an empty list (`[]` in
`serve.yaml`, or an empty `SWAMP_DISPATCH_ENV_ALLOW`; the flag needs a value)
ships nothing.
Leaving a name off the list also leaves the worker's own value in place, so a
worker keeps its own cloud identity (`AWS_ROLE_ARN`,
`AWS_WEB_IDENTITY_TOKEN_FILE`, …) when those names are not listed. Serve logs
the scope at startup and warns about listed names the denylist always drops.
The option is opt-in, so unset keeps single-host fidelity; the allowlist is
global to serve, not per token or per label.

### Method-to-child env scrubbing (third boundary)

The layers above protect the orchestrator→worker and worker→dispatch-runner
boundaries. A third protects the **method→child** boundary for the shell
behavior (`command/shell`). When it spawns an external subprocess, the child
must not inherit swamp's own auth tokens (`SWAMP_SERVER_TOKEN`,
`SWAMP_API_KEY`, etc.) from the host process. An external tool (an LLM CLI, a
cloud SDK, kubectl) with these tokens in its `/proc/<pid>/environ` could leak
them.

Extension code is covered for the swamp-club credentials only:
`SWAMP_API_KEY`, `SWAMP_API_KEY_FILE` and `SWAMP_SIGNIN_TOKEN`
(`CLUB_CREDENTIAL_ENV_NAMES`, `src/domain/auth/credential_env.ts`). Talking to
serve needs none of them. A child that method or check code starts with
`Deno.Command` inherits the process environment without those three. Every other
variable stays, `SWAMP_SERVER_TOKEN` included, because an extension may start a
`swamp --server` command that signs in with it.

- `runMethodCode` (`src/domain/models/method_scope.ts`) marks the asynchronous
  context method and check code runs in. The `Deno.Command` subclass
  `cli_main.ts` installs (`awaitedCommand`) asks it when a child starts, so
  children swamp starts for itself outside a method keep the whole environment.
- A name the author puts in `env` reaches the child. That is how an extension
  hands a nested `swamp extension push` its key. Spreading
  `Deno.env.toObject()` into `env` names them all, and cannot be told apart
  from doing it on purpose.
- With `clearEnv: true` the author's environment is left as written.
- The method itself still reads the variables from `Deno.env` in a local run.
- Not covered: children started through `node:child_process`, and those of
  vault, datastore, report and audit-sink extensions, which run outside a
  method.

A nested `swamp` started this way passes the auth gate on the nested pass, with
that pass's limits: none on Windows or musl, and none when the parent got in
offline on its signin token alone. The pass also needs the parent to be still
running when the nested `swamp` starts, so a method that starts one without
waiting for it gives it the key in `env`. A stored login works without.
See [vaults § Secret Handoff Beyond the Method](../primitives/vaults.md#secret-handoff-beyond-the-method)
for what such a child can and cannot reach.

The shell behavior builds the child's environment with `createSafeMethodEnv`
(`src/domain/remote/environment_snapshot.ts`): a copy of the host env with
every `SWAMP_*` variable removed (case-insensitive prefix match). That includes
`SWAMP_API_KEY_FILE`, so a child cannot find the key file through it.
Process-identity vars (`HOME`, `PATH`, `SHELL`, …) stay, because the child runs
on the same host. The env is passed with `clearEnv: true` so Deno does not
re-inherit the parent's `SWAMP_*` vars behind the filter. A per-variable
allowlist on `createSafeMethodEnv` lets a method pass specific vars through
when a child needs them.

The shell behavior passes `NESTED_SWAMP_ENV_VARS`: the variables a nested
`swamp` in a shell step needs from the swamp that started it. None is a
credential.

- `SWAMP_NESTED_GATE_PASS` lets the nested swamp pass the auth gate without a
  key ([auth gate](../surfaces/auth-gate.md#nested-runs)). It carries a signed
  proof (a whoami or cached proof, never the `SWAMP_SIGNIN_TOKEN` one) and the
  parent's pid. The proof cannot call swamp-club, and the gate accepts it only
  from a live ancestor started before the proof expired. It does expose the
  proof's identity metadata (`sub`, `org`, `fpr`) to the child.
- `SWAMP_LOCK_HOLDER_PID`, `SWAMP_LOCK_ANCESTOR_PIDS` and
  `SWAMP_LOCK_HOLDER_TOKENS` tell the nested swamp which per-behavior locks its
  parent and every swamp above it hold for the run that started it: a structural
  command skips them. A shell step also sets `SWAMP_LOCK_AWAITED_NONCES` for its
  command, so a per-behavior acquire under it is refused rather than left
  waiting ([datastores](datastores.md), "Parent-Process Lock Awareness").

`SWAMP_API_KEY`, `SWAMP_API_KEY_FILE`, `SWAMP_SIGNIN_TOKEN` and every other
`SWAMP_*` variable stay stripped. `integration/nested_swamp_env_rules_test.ts`
fails if a credential joins the list.

The boundaries form a defense-in-depth chain:

| Boundary                 | Mechanism                             | What is stripped                                                     |
| ------------------------ | ------------------------------------- | -------------------------------------------------------------------- |
| orchestrator → worker    | `captureEnvironmentSnapshot` denylist, optional `dispatch-env-allow` | `HOME`, `PATH`, `SWAMP_*`, `DENO_*`, `XDG_*`, …; with an allowlist, every unlisted name |
| worker → dispatch runner | `stripWorkerCredentials`              | `SWAMP_WORKER_TOKEN`, `SWAMP_SERVER_TOKEN`, `SWAMP_ORCHESTRATOR_URL` |
| dispatch runner → step code | `dropClubCredentials`              | `SWAMP_API_KEY`, `SWAMP_API_KEY_FILE`, `SWAMP_SIGNIN_TOKEN`          |
| shell behavior → child process | `createSafeMethodEnv` + `clearEnv` | all `SWAMP_*` variables except `NESTED_SWAMP_ENV_VARS`               |
| extension method or check → child process | `runMethodCode` + `awaitedCommand` | `SWAMP_API_KEY`, `SWAMP_API_KEY_FILE`, `SWAMP_SIGNIN_TOKEN` |

A worker accepts up to `capacity` concurrent dispatches (`--concurrency N` on
`worker connect`, default 1). When all slots are full, a further dispatch is
rejected with `worker_busy` and the orchestrator re-queues it.

### Dispatch runners (phase 4a)

Each dispatch runs in a **dispatch runner**: a child process of the same swamp
binary (`swamp worker exec-dispatch`, a hidden subcommand). Its spawn
environment is the snapshot overlaid on the worker's own environment by
`overlayEnvironment`, without mutating the global `Deno.env`
(`src/worker/dispatch_handler.ts`). W3C trace context headers are overlaid on
top at spawn time. `stripWorkerCredentials` removes the worker control-plane
credentials (`SWAMP_WORKER_TOKEN`, `SWAMP_SERVER_TOKEN`,
`SWAMP_ORCHESTRATOR_URL`) before the child starts. The runner does not need
them: it gets its data-plane credential in `RunnerBootstrapParams` over stdio.
The worker's swamp-club credentials do reach the runner, because it passes the
auth gate like any command and may have no nested pass to pass on. It deletes
them from its own environment once through the gate, before any step code loads
(`dropClubCredentials`), so neither the step nor its children see them. A step
that needs a swamp-club key takes it from a vault.

The orchestrator holds a step's per-behavior lock while the worker runs it. A
dispatch made under a lock carries an optional `lockHolder` in
`DispatchParams`: the orchestrator's pid, its hostname and the lock-file
nonces of the locks held for that step. The snapshot cannot carry this, since
it drops every `SWAMP_*` variable. When the hostname is the worker's own,
`buildRunnerEnvironment` declares the orchestrator an ancestor of the runner
in the runner's lock variables, so a nested structural `swamp` the step starts
against the same datastore skips the step's own lock instead of waiting on it
until `SWAMP_LOCK_TIMEOUT_MS` ([datastores](datastores.md), "Parent-Process
Lock Awareness"). On any other host the field is ignored. It is still sent, so
every worker that runs a locked step learns the orchestrator's pid and
hostname. Neither is a credential, and `dispatch-env-allow` does not scope the
field: it is not part of the snapshot. The field is optional, so
`REMOTE_PROTOCOL_VERSION` is unchanged.

Each dispatch attempt is its own hand-off of those locks. When an attempt
returns, is cancelled or loses its worker, `DispatchService` ends the
hand-off before it retries or rethrows, which re-keys the locks: a retry
carries new nonces, and a swamp the first runner left behind no longer
matches and waits. Cancelling a step can therefore wait up to
`SWAMP_LOCK_TIMEOUT_MS` on a structural command that runner had started.

The supervisor (the worker process) talks to the runner over length-prefixed
stdio frames (`StdioTransport`), using the same `RpcChannel` as the
orchestrator–worker control socket. A capability bridge forwards the 10
metadata-RPC capability verbs (`getData`, `queryData`, `listVersions`,
`deleteData`, `resolveSecret`, `putSecret`, `readDefinition`, `readOutput`,
`resolveModel`, `runModel`) from the runner to the orchestrator. Data-plane HTTP requests
go straight from the runner to the orchestrator with a per-dispatch credential.

The runner's first stdin frame is `RunnerBootstrapParams`. It carries a
per-dispatch session credential, the data-plane URL, the cache directory path,
the full `DispatchParams`, and the worker's `--ca-cert` PEM certificates when
set, which the runner's data-plane requests trust. The certificates ride this
frame rather than the spawn environment, because the orchestrator's snapshot
can overlay that environment. The credential is issued by
`SessionCredentialService.issueForDispatch` and encodes the `dispatchId`.
Control-channel session refreshes do not invalidate it. The data plane checks
`credential.dispatchId` against the authenticated dispatch to prevent spoofing.

**Cancel propagation** is nested. The RPC channel's `CANCEL_GRACE_MS` (30 s,
`src/domain/remote/rpc_channel.ts`, shared by the control socket and the stdio
channel) bounds the supervisor. The supervisor forwards `rpc.cancel` to the
runner at once and kills the child after `RUNNER_CANCEL_GRACE_MS` (~10 s) if it
does not respond, leaving ~20 s for cleanup and the response frame. (The
`CANCEL_GRACE_MS` in `src/cli/commands/serve.ts` is a different constant with
the same name: 5 s, for the serve run-cancel endpoint.)

**Crash isolation**: a runner crash (non-zero exit or stdio channel close)
fails only that dispatch. The worker stays enrolled and takes the next one.

Phase 4a shipped at capacity 1: the same results as the earlier in-process
path, plus crash isolation and clean environment handling.

### Concurrent dispatch (phase 4b)

Phase 4b adds `--concurrency N` (or `"auto"` for CPU count) to
`worker connect`. The worker advertises its capacity in
`resourceLimits.capacity` at enrollment (since protocol version 4). The scheduler
picks the worker with the most free slots, then by name for determinism
(`scheduleStep` in `src/domain/remote/scheduler.ts`). The `DispatchRegistry`
tracks N active dispatches per worker, keyed by `(workerName, dispatchId)`.

A slot is counted once. When the scheduler places a step, the `DispatchService`
holds a reservation on that worker's slot until the gateway lists the dispatch
in the worker's `activeDispatchIds`; from then on the dispatch itself occupies
the slot and the reservation is gone. A worker with a free slot therefore
takes a step that arrives while its other dispatches are running.

**Per-dispatch credentials**: each runner has its own credential from
`SessionCredentialService.issueForDispatch(workerId, dispatchId)`, separate from
the control-channel credential (above). The service refreshes it internally: a
timer slides the expiry forward every 2/3 TTL, so it stays valid for the whole
dispatch however long it runs. The string does not change, so the runner needs
no notice. Credentials are revoked when the dispatch completes. The capability
bridge overrides `dispatchId` in every RPC verb so the `CapabilityService` can
find the right dispatch for behavior-type scope isolation.

**Idle semantics**: a worker is "idle" when `activeDispatchIds.length === 0`.
The idle timeout starts only when all slots are empty. `maxDispatches` counts
total completed dispatches, not concurrent ones. Drain waits for all active
runners to finish and, from a serve that can resume a dispatch, for each result
to be settled. A held dispatch keeps the idle timeout from starting, and counts
towards `maxDispatches` only once settled.

**Drain**: a worker that starts draining (a signal, `maxDispatches` or the idle
timeout) sends `worker.drain` at once, before its active runners finish. The
orchestrator marks it `draining` for the whole drain, so the scheduler offers it
no new step while its in-flight work completes. When that work is done the
worker sends `worker.drain` a second time and waits for the answer before it
closes the connection: frames arrive in order, so the answer proves the last
dispatch response reached the orchestrator, and a worker process that exits
straight after closing cannot lose it. The orchestrator ignores the repeat. The
gateway removes a draining worker on disconnect with no grace window. A drain
has no limit of its own: a worker daemon's service manager ends it, systemd
after 300 s, launchd after 60 s and the Windows daemon supervisor, as a
sign-in task or a service, after 300 s (see **Daemon units** in
[serve](../primitives/serve.md)).

### Event sources on a worker

A worker that declares the `event.source` capability can run an
[event source](event-sources.md#on-a-worker) for serve. `swamp worker connect`
declares it; `REMOTE_PROTOCOL_VERSION` is unchanged.

`worker.source.run` starts one: a run id, the source's name and type, the bundle
fingerprint, and a credential. It is answered when the source ends, `returned`
or `failed` with a redacted message, so it has no deadline and serve stops the
source by cancelling the call. A failure carries `stop: true` when the source
asked [not to be started again](event-sources.md#running-stopping-and-reloading).
`worker.source.emit` carries one event, or an
event's `id` and why the worker could not send it, and is answered once serve
took it. `worker.source.settled` names a source and is answered once no process
of it runs in that worker process, which is how serve learns that a run it lost
has ended.

A source is not a dispatch. It takes no slot, has no record of its own in the
datastore, cannot be resumed, and does not count towards `maxDispatches`. While
one runs, the idle timeout does not start.

**The worker's record names its sources** in `eventSources`, so
`swamp worker list` shows them with or without a serve: always in `--json`, and
as a column when a listed worker runs one. The gateway holds the live list. It
writes the record when a run is given to the worker and when that run is over,
in order with the worker's other status writes, and publishes it at once. A
source never waits for that write or fails with it: a failure is logged, and
every later status write carries the whole list, as does a reassert. A
disconnect clears the list, and so does the boot sweep for a serve that was
killed. For up to 60 s after a cut connection the worker may still be stopping a
source that its record no longer names; health then says what the source waits
for. A record without the field, as an older swamp writes, reads as none, and an
older swamp ignores the field. A serve that predates it sends no list, and the
CLI's `--json` then has none. Whoever may read the worker inventory
(`access:worker`) or the record's data sees the names, and nothing of a source's
config.

**The child process.** `RunningSources` (`src/worker/running_sources.ts`) starts
one `swamp worker exec-dispatch --event-source` per run, over the same stdio
frames a dispatch runner uses. Its environment is the worker's own through
`eventSourceEnvironment`, which drops every `SWAMP_*` variable but four that
hold no credential. A crash, or output on the stdout that swamp uses, fails that
source alone.

**The credential** is made by `SourceRuns` (`src/serve/source_runs.ts`) for one
run and ends with it. It opens two routes: the run's own bundle, and
`POST /data/source-config`, which answers the config's values and which of them
are secrets. Any other route answers 403, and no other credential opens that
one. The values are never in a control frame or a file on the worker; the child
adds the secrets to its redactor before it parses them. Serve redacts what the
worker reports once more.

**Ending a source:**

| What ends it                          | What happens                                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Serve stops it                        | The run's record closes at once, then the call is cancelled; `signal` aborts, a pending `emit` rejects |
| The process ignores `signal`          | It is killed `RUNNER_CANCEL_GRACE_MS` (10 s) later                                                    |
| The control socket drops              | Both ends treat the run as over, and the process is stopped as above. Not held as a dispatch is       |
| The token is revoked, deleted, expired | As a drop, and serve accepts no later frame from that connection                                      |
| The worker drains                     | Its sources are stopped first; the drain waits for their processes                                    |
| The worker is killed                  | The child sees stdin close, aborts `signal`, and exits after the same grace. One that blocks its event loop never sees it and stays |

A new run of a source waits until the process of its earlier run is gone, so two
never read one upstream from the same worker.

**Known limits:**

- Serve waits 60 s for a worker that was cut off with a source. A worker that
  takes longer to stop it, or a serve that took over and knows of no such run,
  leaves two reading the upstream for a time. No event is lost: an emit of the
  earlier run is refused, and the upstream delivers it again.
- SIGKILL ends the source's process, not processes the source started itself.
- A `create` that fails on the worker is started again with backoff, where the
  same fault in serve can stop the source: `run` can only throw.
- Serve does not audit that a source's config values left it, as it does a
  worker's secret loads.

## Shipping extension code

A worker resolves no extensions of its own. The dispatch names the extension
bundle by fingerprint. On a cache miss the worker fetches it from the
orchestrator's HTTP/2 data plane (`GET /bundle/{fingerprint}`) and loads it
**in-process** in its own swamp runtime. The bundle is what the existing
`bundleSourceFactory` builds (see the removed execution-drivers design), so the
worker needs nothing pre-installed.

The fingerprint is `sha256Hex(js)` over the bundled source, together with a
hash of each declared asset's bytes when the extension declares
`additionalFiles` or `binaries`, computed at dispatch time (see
`DispatchService.#ensureBundle`). A binary's entry is marked as one, so moving a
file between the two fields changes the fingerprint; a bundle without binaries
fingerprints as it did before binaries shipped. A worker
caches what it has fetched, so a bundle ships at most once per worker per
version.

A fingerprint names one fixed set of bytes (swamp-club#3594). The JS is what
the definition's `bundleSourceFactory` built, once, from the source the
definition was registered from: the definition records the content of its
source files and their relative imports before they are bundled and imported
(`src/domain/extensions/source_snapshot.ts`). Once they changed on disk, for
example after a `--server` pull serve has not reloaded, bundling refuses with
`StaleExtensionSourceError` rather than ship workers code serve does not run
itself; the step fails until serve registers the definition again (a reload or
restart for a pulled extension, the next run's refresh for a repo-local one). A
bundle already built for the definition keeps shipping, since it is the code
serve runs. Assets are read at each dispatch, as serve's own runs read them, so
an edited asset ships under a new fingerprint. So are the manifest's
`additionalFiles` and `binaries` lists: a file newly declared there ships on the
next dispatch without a reload or restart, and a manifest that no longer parses declares
nothing, as it would after a restart. The data plane serves an asset
only while its bytes match the hash in the fingerprint, and answers 409 for one
changed between the dispatch and the fetch; the listing route lists only the
assets the fingerprint hashed.

Built-in behaviors ship **no bundle**. The dispatch carries a `builtin:<type>`
sentinel, and the worker resolves the behavior from its own binary's registry.
Orchestrator and worker are expected to run the same version (enrollment checks
only `protocolVersion`), so a sentinel for a type the worker does not know is a
loud error that the binaries disagree.

Behavior add-ons (`export const extension`) ship beside the type, for extension
and built-in types alike (swamp-club#4985). Serve attaches an add-on's methods,
checks and resource specs to the type in its own registry only, and decides
there which source wins each member. Only a dispatch of a method an add-on
provides carries add-ons: its `extensionBundles` lists one self-contained bundle
for the file that wins the method, plus one for each file that wins a resource
spec, since the method may write any spec of the type, each with the method and
resource-spec names that file currently wins (`shippableExtensionMembers` in
`src/domain/extensions/model_kind_adapter.ts`). A dispatch of a method the type
defines itself carries none, builds none, and runs as it did before add-ons
shipped. Checks are left out, since a placed step skips pre-flight checks. The
worker fetches each bundle like a type's, and merges exactly the listed names
into a copy of the type's definition for that dispatch
(`src/worker/extension_merge.ts`). It never re-resolves a collision and never
changes its own registry, so a placed step runs the same members an unplaced
one does. An add-on bundle is built once from the source serve attached, and
refuses with `StaleExtensionSourceError` once that source changed on disk.
Attaching an add-on records only its source snapshot; Deno is resolved and the
bundle built when a dispatch first needs it. A worker from before this field
drops it and fails an add-on method with `Method '<name>' not found`.

Co-located extension assets (files resolved through
`context.extensionFile(relPath)`) are not inlined into the single-file JS
bundle. `extensionFile()` is synchronous and must resolve a local path, so
before running, the worker prefetches only the files declared in the manifest's
`additionalFiles` and `binaries`, via `GET /bundle/{fingerprint}/files` +
`GET /bundle/{fingerprint}/file/{relPath}`. Both routes serve only the declared
set. Undeclared files under the extension's `filesRoot` are never listed or
served, so unrelated repository content is not exposed to remote workers. A
declared file ships only if it is a regular file, not a symlink, whose real path
lies inside the real `filesRoot`; one that is missing or fails that check is
left out of the fingerprint, logged once at dispatch with the field and the
reason, and refused if fetched. The listing carries those withheld entries too,
so the worker's `extensionFile()` names the field and the reason instead of
returning a path that does not exist; any other path gets the same "not found,
check the manifest" error as a local run. The listing names which files came
from
`binaries`, and the worker writes those executable, as `swamp extension pull`
does. Assets are cached under the fingerprint like the bundle. Dispatches on
one worker share that cache, so the bundle and each asset are written to a temp
file beside the target, given their final mode, and renamed into place: a
concurrent dispatch never reads a partial file or runs a binary still open for
writing.

### Pre-flight checks are skipped for remote steps; reports run at the orchestrator

Pre-flight checks are **skipped** for steps placed on remote workers. Checks
run on the orchestrator, which cannot see a worker's filesystem. For example,
`@swamp/git`'s `repo-initialized` runs `git rev-parse` against a worker-local
path, which would always fail on the orchestrator where that path does not
exist. On the worker, the method body fails on its own if a filesystem
precondition is unmet.

Post-run **reports** keep their place in the pipeline: **after the execution
seam, at the orchestrator**. That is where they have always run for
out-of-process execution, and report-provider bundles never need to ship. (The
dispatch protocol reserves `reportBundleFingerprints` should that change.)
Output records and deletion markers also still run at the orchestrator with
local repositories. Control-plane bookkeeping runs (worker, token and lease
transitions) skip per-run report artifacts so pool churn stays bounded.

## Data semantics

Two facts about swamp's data model, both verified against the current code,
shape the contract.

### Writes are immediately durable, not staged

`context.writeResource` / `createFileWriter` call `repo.save()`
(`src/domain/models/data_writer.ts`, `unified_data_repository.ts`). It writes
the version directory, metadata, content, `latest` marker and catalog entry
before the `await` resolves. Nothing is buffered to commit at the end, and
`method_execution_service.ts` relies on that: it collects handles for data
written before a throw. So a method that writes and then
throws (e.g. a code-review `verdict=FAIL`, the issue-lifecycle behavior) leaves
its data visible.

For the proxy behavior, a `persistResource` / `persistFile` is an HTTP/2 `POST`
that completes only once `repo.save()` has persisted at the orchestrator. There
is no staging layer to build. A worker that writes 3 of 5 outputs then dies
leaves 3 durable writes, as a local process crash does today.

Durable in this section means surviving a process or worker crash. Surviving a
power cut is the second sense, defined in
[data.md](../primitives/data.md#writing-data): on v2 a version is synced before
anything publishes it (swamp-club#4017), as is a v3 version the checkout keeps
local (swamp-club#4019).

Two `DataWriter` modes need their own remote shape:

- **`writeLine` (append)** promises that each line lands at once (the live-log
  contract); the version is synced and published at `finalize`. Remotely it maps to `POST /data/writers/{id}/line` on the
  data plane. Each request is durable at the orchestrator once acknowledged, so
  a worker crash loses at most the unacknowledged tail, as today.
- **`getFilePath` (direct file I/O)** gives the method a real path, typically
  for a subprocess to write to. A worker has no orchestrator path, so remotely
  it is a **worker-local spool file** that `finalize()` uploads as one streamed
  `POST`. For this mode only, durability moves from write time to finalize
  time. A worker that dies mid-spool leaves no write rather than a partial
  file, the safer of the two divergences. Local runs are unchanged.

### Data is versioned-immutable, not content-addressed

`DataId` is a random UUID (`src/domain/data/data_id.ts`), not a content hash. A
`DataHandle` is identified by the `(dataId, version)` tuple
(`src/domain/models/model.ts`). A pinned `(dataId, version)` never changes. A
bare `dataId` resolves to `latest`, which changes when a new version is
written.

This sets the **worker cache rule**:

- **Cacheable:** artifact bytes keyed by `(dataId, version)`. That version
  never changes, so it is safe to cache for the worker's life. A strong `ETag`
  on `GET /data/{type}/{modelId}/{dataName}/{version}` lets the runtime honor
  this with no extra code.
- **Always live:** `latest` resolution and `queryData` results. `latest`
  resolution is a small control-plane RPC that returns a concrete version,
  which the worker then fetches (and caches) over h2.

So "lazy-load" means lazy-load and cache by versioned handle, which cuts
the round-trip cost of hot, immutable reads. The same immutability gives
worker-state data (above) its lifecycle history.

## Data plane: two transports

A worker never holds datastore configuration; all data still flows to the
orchestrator. Rather than hand-build chunking and flow control over one socket,
the orchestrator offers **two transports, both opened by the worker**. This
works because **the whole data plane is worker-initiated**: a running method
only pulls its inputs and pushes its outputs, and even the bundle is pulled
on a cache miss. Plain request/response is enough, with no server push.

- **Control plane: WebSocket** (worker-initiated, two-way, small messages):
  enrollment, dispatch, cancel, streamed run events, and the metadata
  capability verbs (`queryData`, `latest` resolution, `resolveSecret`,
  `readDefinition`, `resolveModel`, `log`). This is the symmetric two-registry
  protocol above.
- **Data plane: HTTP/2** (worker-initiated, streamed request/response): only
  the byte-heavy work. That is reading artifact content
  (`GET /data/{type}/{modelId}/{dataName}/{version}`), writing it
  (`POST /data/resource` → `repo.save()`), and fetching a bundle on a cache
  miss (`GET /bundle/{fingerprint}`). One small protected route sits beside
  them: `POST /data/secrets` loads the references of the dispatch's own bag
  (typed-secrets Phase 5, below). From protocol version 7 the replies that can
  grow without bound also come here: `POST /data/query` and
  `POST /data/outputs` read through `CapabilityService.streamQueryData` and
  `streamOutputList`, which share their checks with the control-socket verbs,
  and stream one `{"item": ...}` line per record, then a `{"count": n}` trailer, so
  the worker never takes a cut-off reply for a complete one. HTTP/2's
  multiplexing and per-stream flow control replace the chunking, credit
  accounting and priority queues we would otherwise hand-write.

  Serve reads these replies a page at a time (`WORKER_READ_PAGE_SIZE`, 1000
  records or outputs) and reads the next page only once the current one is
  sent, so its memory per request is bounded by the page; the worker still
  collects the whole reply. A query pages with `queryPage` sorted by
  `createdAt`, then record identity, so remote replies come in that order (an
  in-process query returns catalog order), and a worker's `limit` caps the
  total across pages; a limit of zero or less returns nothing. The
  control-socket `queryData` holds its whole reply in a frame anyway, so it
  runs the same sorted query as one page. An output list lists the type's
  files once and reads them a page at a time, in listing order; with a
  `definitionId` it skips, unread, a file whose name carries another
  definition, as `findHistoryByDefinition` does, so a hand-renamed file whose
  name and content disagree is no longer returned on either transport. The first page is read before the response starts, so a refusal is
  still a 400. A failure on a later page (the control-plane check, a read
  error) or the dispatch ending mid-reply closes the body without its trailer,
  which the worker reports as a cut-off reply; the reason is in serve's log.
  Paging is not a snapshot: a version written while a query reply streams
  sorts after the cursor and appears, so a latest-only read can carry an
  item's older and newer version, and `latestRun()` and `model()` are resolved
  again for each page. The order trusts each row's `createdAt`, which the
  writer's clock sets: a version replicated in from a host with a slow clock
  can sort before the cursor, and if the version it replaces was not yet sent,
  that item is missing from the reply. An output list is fixed when its files
  are listed.

Request deadlines (`src/worker/data_plane_client.ts`): unary reads give up after
60 s (`DATA_PLANE_TIMEOUT_MS`), and unary writes (resource write and delete,
writer open, line append, finalize) after 15 minutes
(`DATA_PLANE_WRITE_TIMEOUT_MS`). Bulk content uploads and bundle fetches are
unbounded. Writes wait longer because serve saves a write it has accepted even
after the worker stops waiting: giving up on a briefly stalled serve would fail a
step whose data was saved (swamp-club#3519). The write routes are not idempotent
(each creates a version or appends a line), so a write is sent again only under a
write number; see "Requests on a dead connection". A request that passes its deadline fails with a message
naming the route, and for a write that serve may still have saved it. Dispatch
cancel aborts any request at once. A proxy in front of serve with its own,
shorter upstream timeout can still end a write the same way; the client deadline
does not cover that.

Implementation note: Deno negotiates HTTP/2 only via ALPN over TLS. The data
plane runs h2 under `wss://`/`https://` deployments and HTTP/1.1 over plain
TCP; the handlers are identical, and one listener serves both the control
socket and the data plane. The worker derives the data-plane base URL from its
connect URL (`ws → http`, `wss → https`) unless a dispatch overrides it for
split deployments.

Both connections are **outbound from the worker**, so NAT is not a problem.
Ideally they would be one connection: a WebSocket over an HTTP/2 stream via
extended `CONNECT` (RFC 8441). But Deno's WebSocket is HTTP/1.1-based on both
the server-upgrade and outbound-client sides and does not implement RFC 8441
today. So v1 uses two worker-initiated connections that can share one port via
ALPN, and can merge them if Deno gains RFC 8441 support. Versioned-immutable
data suits h2: `GET /data/{type}/{modelId}/{dataName}/{version}` is an
immutable, strongly-`ETag`'d resource that the worker and any intermediary can
cache.

### Authenticating the data plane

The two transports share one identity. At enrollment (over the control socket)
the orchestrator issues a short-lived **bearer token** as the session
credential, and the worker presents it on every HTTP/2 request. The worker
refreshes it over the control socket a set interval before it expires, so the
window **slides** forward and an active worker never hits a hard cutoff. A
control-socket reconnect also re-issues it.

Authorization on top is thin to start. It mirrors single-host
semantics and needs almost no new code:

- **Writes are limited to the step's declared output specs.** The data writer
  already enforces this: `createResourceWriter` / `createFileWriter` throw on an
  undeclared spec (`Undeclared resource spec '<name>'`, `data_writer.ts`).
  Schema validation in the writer is warn-only today (it emits a
  `schema_validation_warning` event), so spec names, not schemas, scope writes.
  The orchestrator persists a worker's `POST` through that same writer, so a
  worker can only write specs its behavior declares, with no new authorization
  layer.
- **Reads are dispatch-scoped.** `getData` is refused for a behavior type
  outside the active dispatch's scope (`#assertDispatchScope` in
  `src/serve/capability_service.ts`), and the data plane's bytes route
  (`GET /data/{type}/{id}/{name}/{v}`) repeats that check on the `ModelType`
  normalized form before its lookup and ETag branch, answering 403
  (`#readArtifact` in `src/serve/data_plane.ts`); a worker with no resolvable
  dispatch is refused there too. `queryData` caps predicate length and
  post-filters results, rejecting outright any query that touches access-control
  or infrastructure behavior data. `listVersions`, `readDefinition`,
  `readOutput` and `resolveModel` assert no type scope, only the control-plane
  exclusion. Every capability read, like every data-plane route, is refused for
  a worker with no active dispatch, or with several and no `dispatchId`, and
  that refusal is audited (see [serve-audit](serve-audit.md#worker-secret-loads)).
  `POST /data/query` and `POST /data/outputs` apply the same checks as those
  methods, run the control-plane post-filter on
  every page before it is sent, re-check before each later page that the
  dispatch is still registered, and take the dispatch from the credential, not
  from the request body; their body is capped at `MAX_WORKER_READ_BODY_BYTES`
  before it is parsed.

An event source's credential belongs to a run, not to a worker session, and is
checked before every other route; see
[Event sources on a worker](#event-sources-on-a-worker).

## Scheduling, fan-out, and provisioning

The orchestrator owns the DAG (`WorkflowExecutionService`,
`src/domain/workflows/execution_service.ts`) and the worker pool, whose state is
swamp data ([above](#worker-state-is-swamp-data)). Logical provisioning
(admitting workers into the pool) is in v1 scope: token issuance, enrollment,
the data-backed pool and label dispatch.

Dispatch matches a ready step against the pool:

1. **Direct target (optional)**: a step may pin to a worker by token name or
   `instanceUuid`. The scheduler routes only there, queuing until that worker
   is free or failing if it is not connected.
2. **Label selectors**: otherwise, does the worker match the step's required
   labels (`region=us-east`, `gpu`, a container/sandbox tag, etc.)? Isolation
   and environment requirements go here, since there is no runtime axis.
3. **Platform/arch**: does the worker meet any platform constraint?
4. **Tiebreak**: among matching workers, most free slots, then worker name
   (`src/domain/remote/scheduler.ts`; there is no round-robin). If all are
   busy, queue for up to `queueTimeout` (default `DEFAULT_QUEUE_TIMEOUT_MS` =
   600 s, `src/serve/dispatch_service.ts`).

### Disconnected-worker early warning

If a step targets a worker by name that is in the live pool but disconnected
(within the grace window), the dispatch service emits a `target_disconnected`
event before entering the queue loop (`src/serve/dispatch_service.ts`). Run
consumers see it as `step_target_disconnected`
(`src/domain/models/method_execution_service.ts`). This is a backstop. The main
guard is `workers.connected()` (see
[expressions.md](./expressions.md#workers-namespace)), which drops disconnected
workers at query time so fleet fan-out workflows never create steps for them.
The warning only covers workers still in the in-memory grace window; workers
already removed from the pool are not checked.

Label + platform matching, direct targeting and **worker affinity** cover
placement and co-location. Data-locality affinity is not pursued. Every
capability goes to the orchestrator, so compute location and state location are
decoupled. A step's data lives at the orchestrator whichever worker runs it. v1
dispatches per **step**, which is what gives fan-out across workers. Sending a
whole workflow to one worker is the single-worker special case.

#### Worker affinity

`affinity: true` at the **workflow** or **job** level pins all remote steps in
that scope to one worker. The first step picks a worker through normal
label/platform matching, and later steps in the group are bound to it.
Workflow-level affinity covers the whole run; job-level covers the job, and only
forms its own group when the workflow sets no affinity. A job that sets
`affinity: false` opts out of workflow-level affinity and its steps are placed
independently. `resolveAffinityKey` in `src/domain/workflows/placement.ts` holds
this precedence.

The pin narrows where a step may run but does not replace the step's own
placement. A later step whose own `target`, `labels` or `platform` the pinned
worker does not meet fails with an `AffinityPlacementMismatchError` naming the
unmet requirement. As in scheduling, a step's `target` stands in for its labels
and platform. It is never sent to another worker, which would break
co-location, and never run on a worker it does not match. Which step dispatches
first can vary between runs, so validation warns when the placed steps of one
group declare different placement.

If the pinned worker disconnects or starts draining mid-group, between steps or
during a dispatch, the step fails with a `WorkerAffinityLostError` rather than
re-dispatching. Silent re-dispatch to another worker would break the
co-location the author opted into. The check is repeated while the step is
queued, so a step waiting on a pinned worker fails as soon as that worker
drains instead of at its `queueTimeout`. A worker run with `--max-dispatches`
or `--idle-timeout` drains too, and fails the rest of its group the same way.

The pin binds when the first step of the group completes. Until then no step
of the group has run anywhere, so a first step that loses its worker without
having written re-dispatches like an unpinned step, and the group pins to the
worker that completes it.

A first step that fails for any other reason does not fail the rest of its
group (swamp-club#4113). One that failed on its worker, whether the method threw
or its arguments were refused, still binds the group to that worker, so steps
waiting on it, later steps and retries run there. If that worker leaves or
drains afterwards, they fail as they would after a first step that succeeded.
One that ended before an attempt of its own failed (a queue timeout,
cancellation, or a worker that refused it) leaves the group unbound, and the
next step of the group picks a worker in its place. Only a lost worker fails the
waiting steps, with a `WorkerAffinityLostError` naming that worker: the first
step's own worker, or the explicit `target` it named when that worker is
disconnected. A group released while its first step runs is not bound again.

The dispatch service keeps pins in an in-memory `affinityKey → worker` map,
keyed by `runId` (workflow-level) or `runId:jobName` (job-level). Pins are
released when the group completes.

A step declares its requirements in workflow YAML with four placement fields
(`PlacementFieldsSchema` in `src/domain/workflows/placement.ts`): `target:`
(worker name or `instanceUuid`), `labels:` (selector map), `platform:`, and
`queueTimeout:` (seconds to wait for a matching worker). They can be set at the
**workflow**, **job** or **step** level. Workflow-level placement is the default
for all steps, job-level overrides workflow, step-level overrides job, and an
omitted field inherits from the parent. An explicit `labels: {}` clears the
inherited labels; the step then runs locally only if no `target` or `platform`
remains in effect (`src/serve/dispatch_service.ts`). A `target`, `platform` or
label value that is, or resolves to, the empty string clears that field too
(`clearEmptyPlacement` in `src/domain/workflows/placement.ts`), checked both
before and after the step's expressions resolve, so an empty input default
means local rather than a selector no worker can match. On a remote-only serve
such a step is refused at once, and the refusal names the field that was
empty. `workflow validate` warns when a placement field is exactly a string
input a caller could set to the empty string: one without `default: ''`, an
`enum`, a `const`, `minLength: 1` or a `pattern` that refuses it. A non-empty
default does not count, since it only fills an omitted input. This turns what
used to be a step queued until `queueTimeout` into a step that runs on the
orchestrator, so on a serve that allows local execution anyone who may run such
a workflow can steer an unconstrained worker input onto the orchestrator;
remote-only mode is the serve-wide guard. The run logs each cleared field, at
warning level when the step is left with no placement.

Inheritance crosses into nested workflows: a child workflow's steps start from
the placement and affinity key of the step that called it, unless that step
says `placement: own` or the child places itself. The rules are in "Placement
of a nested run" in `design/primitives/workflows.md`.

**`forEach` spreads a list across workers.** It expands one step template
into N parallel instances (`ForEachExpansionService`), and each instance
dispatches to any matching worker. It does not run once per worker: an offline
worker is missed and a resume re-runs passed instances. Running a job once on
every matching worker is `fanOut` ("Fan-out jobs and lanes" below). The
step-level `concurrency` field caps in-flight dispatches rather than in-process
method runs.

v1 dispatch fits the existing execution loop. Jobs and steps already run
concurrently within each topological level (`mergeWithConcurrency` from
`src/infrastructure/stream/merge.ts`, used by
`src/domain/workflows/execution_service.ts`). A step executor that awaits a
worker instead of running in-process therefore fans out naturally: N ready
steps in a level become N concurrent dispatches, which queue (not fail) when no
matching worker is free. As a result, fan-out breadth at any moment is bounded
by the steps ready in the current level and their concurrency caps. A
free-running ready-step queue that dispatches across level boundaries is future
work.

### Fan-out jobs and lanes

A job with `fanOut` runs once per matching worker, as a lane pinned to that
worker (swamp-club#3824). "Fan-out Jobs" in `design/primitives/workflows.md`
holds the job field and its validation, lanes in the run record, rollouts,
gates, resume, the glossary of fan-out terms used here, and the operational
notes on the environment, workspaces and hosts that restart. This section is
the scheduling side. Planning is pure domain code apart from one port, and the
lane engine in `execution_service.ts` uses it at job start.

- **`WorkerPoolReader`** (`src/domain/remote/worker_pool.ts`) returns the pool
  a plan is made from. Serve's implementation
  (`src/serve/worker_pool_reader.ts`) returns the gateway's live workers,
  including those inside the reconnection grace window, plus workers in this
  namespace's `swamp/worker` records that have left the pool while their
  enrollment token still holds. A token holds when
  `enrollmentTokenBindingVerdict` keeps it and its `expiresAt` is still ahead.
  The worker record's `tokenCreatedAt` is the mint serve last enrolled or
  reconnected it on, taken from serve's token record: a token created after it
  is a re-mint. Records written before that field have only `enrolledAt`,
  which stands in for the mint. Pool reads stay inside serve; expressions
  still cannot see control-plane records.
- **`planFanOut(selector, policy, pool)`** (`src/domain/remote/scheduler.ts`)
  matches labels and platform exactly as `eligibleWorkers` does and gives every
  match one disposition, in name order: `waiting`, `skipped` or `failed` by
  `offline` for a connected unverified worker whose probe is pending (reason
  `unverified`, read through `PoolWorker.verificationPending`, which the serve
  pool reader takes from the gateway) and for a disconnected one, pending or
  not (reason `disconnected`); `excluded` for a draining worker or an
  unverified one whose probe failed (whatever their connection); and
  `dispatch` for the rest. Only `dispatch` and `waiting` members get a lane. With fewer lanes than `minWorkers`
  (default 1, never 0), the plan is refused and holds no members.
- **`planBatches`** and **`nextBatch`** (`src/domain/remote/rollout.ts`).
  Batches take `dispatch` lanes in name order, then `waiting` lanes, so the
  canary is a host that is up. A batch percentage rounds up and the last batch
  (`100%`) takes the rest. The failure budget `maxFailures` is a count, or a
  percentage of planned lanes rounded down when the plan is made. `nextBatch`
  is the one place the budget is decided. The lane engine consults it before
  every lane start, so once more lanes have failed than the budget allows, no
  lane starts, even inside a batch. Lanes already running finish, and the lanes
  that never started are held. Plan-time `failed`, `skipped` and `excluded`
  members are not lanes and never count toward the budget.
- **`fanOut.jitter`** spreads each batch's first dispatches over a random
  window, so a fan-out's lanes do not dispatch, and fetch their step bundles
  from serve, in the same second. The lane engine applies it per lane, from the
  batch's start; "Lane start jitter" in `design/primitives/workflows.md` holds
  the rules.

The value objects (`FanOutPolicy`, `RolloutPolicy`, `FanOutPlan`,
`FanOutMember`) live in `src/domain/remote/fan_out.ts`, not with the workflow
placement fields: workflows already depends on remote, and the reverse import
would make the two contexts depend on each other.

**Registering the pool.** Serve registers its reader with
`setWorkerPoolReader` (`src/domain/remote/worker_pool.ts`) beside
`setRemoteStepDispatcher`, and clears it on shutdown. The setter is
module-level for the same reason as the dispatcher's: a nested workflow runs on
a fresh execution service, and a child holding a fan-out job must still reach
the pool. With no reader registered (a local run), a fan-out run is refused
before anything runs.

**Pinning a lane.** Each lane step's placement is a fixed target, the planned
worker's name, carried as `StepPlacement.lane`. The name is the member's
identity: its token binds it to one machine, so a restarted worker process (a
new instance UUID) is still the planned member, and a re-minted token takes
the worker out of the pool. It
does not use the affinity pin map: `assertPinHeld` fails a step at once when
its pinned worker is disconnected, which would fail every `offline: wait` lane
on its first dispatch, and an affinity group binds on its first step rather
than at plan time. The lane pin gives the same guarantee, since a lane never
moves, with nothing to release when the job ends.

**Eligibility at dispatch.** Before every attempt of a lane step,
`laneDispatchVerdict` (`src/domain/remote/scheduler.ts`) reads the worker's
live snapshot, and the gateway's `verificationPending` for it:

- draining, or unverified with a failed probe: the step fails with
  `WorkerIneligibleError` (`worker_ineligible`) and nothing is sent. This holds
  for every lane step, not only the first, as a draining pinned worker already
  fails an affinity group today.
- unverified with a probe running or owed (an enrollment or reconnect under
  verify-on-enroll whose probe has not finished, or a probe refused for
  capacity): the step queues, as the scheduler never offers an unverified
  worker. It is sent once the probe passes, and fails `worker_ineligible` as
  soon as it fails, since the gateway's `onWorkerVerifyFailed` wakes the
  waiting lanes. Pending is tracked, never inferred from a missing failure
  reason, so an unverified worker no probe is coming for stays ineligible.
- disconnected or absent: the step queues on its target until the worker
  reconnects, or fails at `queueTimeout` with the usual "Timed out waiting for
  a worker matching target" error.
- a worker lost mid-dispatch follows the plain lost-worker rules: a step that
  had not written is re-dispatched, to the same target only, and one that had
  written fails.

**Resuming a lane.** A resume reuses the stored plan and the same pin. Under
`offline: wait`, a lane whose worker is disconnected or absent waits as above,
and the run reports `job_fanout_waiting` with the job's queue timeout, or
serve's (`WorkerPoolReader.queueTimeoutMs`). Under `offline: skip` or `fail`,
`resumedLaneVerdict` fails such a lane before anything is sent. A lane whose
worker left the pool binds `self.worker` from the scope the plan recorded.

**Run-record integrity.** Lane steps are ordinary steps of the job, and the
v3 run-record judge freezes the plan, its snapshot, halts and gates; see
"Run-record fields and what the judge freezes" in
`design/primitives/workflows.md`.

### Host launching is a swamp workflow

Launching worker hosts is a swamp workflow, not a custom provider plugin. This
is why it matters that worker state lives in swamp data. There are two pieces:

- **Token minting is a built-in behavior.** Its `mint` method records the
  enrollment-token data and writes the token secret into a vault, returning a
  vault reference (not the secret). A provisioning workflow calls it and passes
  the reference downstream.
- **Worker-launch behaviors are ordinary user extensions**, such as a behavior
  wrapping a k8s Job or a cloud VM API. It reads the token with a
  `${{ vault.get(...) }}` expression and boots the swamp binary with the token
  and orchestrator URL. The worker then connects back. swamp ships the
  mechanism; cloud and k8s integrations are written as extension behaviors.

The token's plaintext lives only in the vault, so it never lands in stored
workflow run data. A provisioning workflow can `data.query` the pool, decide how
many workers to add, mint that many tokens and fan out launch steps; an
autoscaler is that workflow on a schedule. Bootstrapping works because the
provisioning workflow runs on the orchestrator's **loopback executor**, so
the first workers launch with an empty pool. Once they enroll, later
provisioning can fan out across them.

## Failure, reconnection, and retry

**A serve with no worker.** A remote-only serve whose workers are all gone
still answers `/ready` 200, by design: workers enroll through the listener a
load balancer routes by `/ready`, so a `/ready` that failed for want of
workers would keep them out for good. The admin health snapshot carries an
unhealthy `workers` component instead, and with `--min-workers` set,
`GET /ready/workers` answers 503 `too_few_workers` for monitors and updaters.
Point a load balancer at `/ready`, never at `/ready/workers`. See "Worker
readiness" in `design/primitives/serve.md`.

Immediate writes make naive retry unsafe. Writes are **not idempotent**:
`dataId` is a fresh UUID and each save bumps a version counter, so re-running a
step that already wrote creates duplicate versions and orphaned artifacts. This
one constraint governs both reconnection and retry.

Liveness is the **control socket**. A failed data-plane HTTP/2 request affects
only that request: a failed read is retried (reads are idempotent), and a failed
write is the ambiguous case below. If the control socket drops with a step in
flight, the orchestrator holds the step lease through a **reconnection grace
window** (`DEFAULT_GRACE_WINDOW_MS` = 60 s, `src/serve/worker_gateway.ts`)
before giving up. This stops reconnection and re-dispatch from racing into
double execution. A worker whose token loses its authority gets no grace
window, since it can never re-enroll (see "Cutting off a token's workers"
below).

- **Worker reconnects within the window** (same process, by `instanceUuid`): it
  stays the same pool member, with a fresh session credential, and its **held
  dispatches** resume; see below. The step is never started again.
- **The dispatch is lost:** the worker does not reconnect within the window,
  comes back as a new process, or cannot hold a dispatch.
  A **no-write** step re-dispatches to another matching worker. A
  **write-bearing** step fails the run and surfaces the partial state, as a
  local mid-method crash does today. swamp does not auto-retry crashed methods
  locally either, so this is not a regression.
- **The dispatch never reached the worker:** a worker can leave, drop or start
  draining between the scheduler choosing it and the gateway sending the
  dispatch. The gateway refuses with a `WorkerNotDispatchableError`
  (`src/serve/worker_gateway.ts`), and the worker itself can refuse with
  `worker_busy` or `worker_draining`. Nothing ran, so the step goes back to the
  scheduler whatever it declares about writes, and is still bound by its
  `queueTimeout`. A fleet probe names one worker and fails instead.

### Held dispatches

A worker that declares `dispatch.resume` keeps its dispatches in
`RunningDispatches` (`src/worker/running_dispatches.ts`), which lives as long as
the process, not the socket. On a drop the runner keeps going. It still reaches
the data plane, since its dispatch credential does not depend on the socket. On
serve, `WorkerGateway.dispatch` keeps waiting, so the slot, lease, lent locks and
credential all stay as they were.

1. The worker reconnects. It pings such a serve every 15 s and gives an answer
   30 s, so it also leaves a connection that died without closing in time to
   come back within the window. The enroll reply's `resumableDispatchIds` names the
   dispatches serve still waits for, and the worker stops every other one. A
   serve that cannot resume sends no list, so the worker holds nothing for it.
2. Serve calls `worker.dispatch.resume` with the last event sequence it has. The
   worker replays the later events and answers with the result, which it may
   have had since before the reconnect. It buffers 1 MiB of events and says in
   the step's output if some were lost.
3. Serve sends `worker.dispatch.settled` once it is done with a dispatch, however
   it ended. Until then the worker keeps the result, as a reply sent on a dying
   socket may never have arrived.

Neither side can run a step twice this way: the worker starts a dispatch id once,
and serve re-dispatches only after it stops waiting for the first attempt.
Neither waits past the window. The two clocks start when each side sees the
drop, so on a total network loss a cut-off runner can outlive serve's wait by up
to a window; `writes: true` covers steps whose side effects make that matter.

**A credential that ends, ends the hold.** Only a drop and the 8-hour close leave
a dispatch held. While it is, serve keeps the session listed
(`registerHeldSession`), so a revoke, rotation, expiry or deprovisioning loses
the dispatch and its credential at once, as it would with the socket open. The
run reports it once the worker returns or its window ends, as for any lost
worker.

**What a drop still breaks:**

- `deleteData`, `putSecret` and `runModel` calls in flight. Whether they took
  effect is unknown, so they are not sent again and the method gets an error;
  serve cancels the nested run. Reads are sent again.

  A call made while disconnected waits for the reconnect. The worker therefore
  limits each attempt (`RESUMABLE_CALL_TIMEOUT_MS`, longer than its pings take to
  find a dead connection), and the runner's own limit covers an attempt, the hold
  and another attempt.
- A data-plane request whose connection was reset fails at once. One whose
  connection died without closing is recovered; see below.
- The rest of an affinity group: a step pinned to a worker that is disconnected
  when it starts still fails.
- An enrollment probe, which the reconnect starts afresh.

### Requests on a dead connection

When a leader is lost to its follower, the follower ends the sockets it opened
to it as soon as it leads, or reads another serve named as the leader
(`LeaderLink.leaderNamed`). It does not wait for them to close: a frozen leader
never closes one. A client waiting on a run there gets the refusal it gets when a
leader dies, and a relayed worker reconnects. A client connected straight to a
frozen leader finds out from its own pings, which the leader does not answer, and
reattaches.

A connection that dies without closing leaves the runner's data-plane requests
waiting on it, with nothing to say so. The worker's pings find it out for the
control socket, so on every resume the supervisor sends the runner
`runner.reconnected`, and `DataPlaneClient` stops relying on its old connections:

- It takes a new HTTP client, as a pooled connection may be dead and HTTP/2 puts
  every request on one. A follower does the same for its leader when a relayed
  worker leaves (`LeaderLink.renewClients`).
- It sends every request still without a reply again. The first reply wins. The
  original is kept, since after an ordinary drop its connection may be healthy.
  The request's own deadline still covers all attempts.

**A write takes effect once.** The runner numbers its unary writes within the
dispatch (`WRITE_SEQ_HEADER`), and serve's `DispatchWrites`
(`src/serve/dispatch_writes.ts`) runs each number once. A repeat waits for the
first one's reply or is given it, so a stalled serve is still waited out. Serve
takes a number only once the whole body is in, so an original stuck half-way
cannot block its repeat. `WRITE_OPEN_FROM_HEADER` names the lowest number still
unanswered, which lets serve drop older replies and refuse a late original. Past
its limits serve forgets the oldest replies, and a repeat of one is refused, never
run. The register lives in memory and ends with the dispatch.

**Silence is doubted too,** since the data connection can die while the control
socket stays healthy. A numbered write with no reply for 30 s is sent again on a
new HTTP client, and every 60 s after that. A slow write is therefore received
twice in ordinary use, and only its number keeps it from being saved twice. Reads
are not repeated on silence; they fail at their own 60 s deadline.

**A file's content cannot be sent twice,** so after a resume, or 30 s without a
reply, the runner asks serve about the upload every 10 s (`GET /data/writers/<id>`). It takes the saved file if
there is one, and waits while bytes move, serve is saving, or the method has
nothing to send yet. When neither end has moved for 40 s of answered checks, it
discards the upload (`DELETE`), which rolls it back, and the step fails saying the
file was not saved.

A serve without the `data.writeOnce` capability gets no write twice, so there a
write on a dead connection still waits out its deadline. A reply cut off after its
headers is not asked for again.

An upload serve has not seen at all gets 5 minutes instead of 40 s when no
reconnect explains it, as it may be queued behind a busy follower.

### Write-bearing classification

Two mechanisms decide whether a dispatch is write-bearing:

- **Runtime inference (default):** the `DispatchService` records whether a
  dispatch made any durable data-plane write, via `recordFirstWrite`. This is
  automatic; workflow authors do nothing. The data plane marks the dispatch on
  `POST /data/resource` and on a file writer's `line`, `content` and `finalize`
  requests (`src/serve/data_plane.ts`). Merely opening a writer
  (`POST /data/writers`) does not mark it.

- **Declared at the step level (`writes: true`):** a step, job or workflow may
  set `writes: true` in the workflow YAML. The dispatch is then marked
  write-bearing **before the method body runs**, so a worker disconnect fails
  the run instead of re-dispatching once the dispatch is lost, even with no
  data-plane write.
  Steps that change external systems (API calls, `kubectl apply`, SSH commands)
  without calling `writeResource` need this, because the orchestrator cannot
  observe those side effects. Inheritance is child-wins: step overrides job, job
  overrides workflow.

A nested run a worker asks for marks the dispatch before the run starts, in the
same way as a data-plane write.

With both `writes: true` and runtime writes, `recordFirstWrite` is a no-op on
the already-marked dispatch.

Transparent re-dispatch of a write-bearing step is a later feature that must
first solve write idempotency. v1 does not promise it. Resuming a held dispatch
does not need it, since the step runs once.

### Pre-enrollment failure handling

If the control socket closes before enrollment completes (e.g. HTTP 401/403
from token auth, or a network-level rejection), the worker treats it as a
connection error with two guards:

- **Permanent failure detection.** `isPermanentEnrollmentFailure`
  (`src/worker/connect.ts`) decides a coded rejection by its code. The gateway
  codes redeem failures (`token_revoked`, `token_expired`, `token_mismatch`,
  `token_not_found`, `enrollment_allowance_exhausted`, `label_conflict`), and
  these plus `protocol_mismatch` and `invalid_token` make up
  `PERMANENT_ENROLLMENT_ERROR_CODES` (`src/domain/remote/protocol.ts`). Any
  other coded rejection, such as `token_unreadable` or `token_not_synced`, is
  retried. The gateway looks up the token's definition before `redeem` and runs
  it pinned to that id, so enrollment never creates a token definition. Without
  a definition it answers `token_not_synced` when the token's record is already
  in the local cache (an HA peer minted it and this replica has not pulled the
  definition yet), and `token_not_found` otherwise (swamp-club#3074). An uncoded
  error (from an orchestrator that predates the codes, or the transport) is
  matched against seven phrases (`revoked`, `expired`, `does not match`,
  `already bound`, `protocol version`, `does not exist` and
  `allowance exhausted`) with quoted names removed first, so a token named
  like `expired-runners` cannot make a retryable failure permanent. On a
  permanent failure the worker stops at once with a clear error.

- **Retry budget.** After a failed connect, `probeServe` tells four cases
  apart: serve is `restarting` (a refused connection, or a 502, 503 or 504 at
  the upgrade), it is `unreachable` (no HTTP answer: a reset, a DNS failure, no
  route, a TLS failure, a timeout), something is `limited` (a 429), or something
  `answered` (any other status, such as a 401 or 403). A restarting serve is
  retried with exponential backoff (1 s doubling to 30 s) until 5 minutes
  (`PRE_ENROLL_RETRY_BUDGET_MS`) have passed since the first failure of the
  current streak; the last sleep is shortened so one final attempt lands at the
  budget. An unreachable or limited one gets the same budget once this process
  has enrolled, since the address has then proved right. Before that, and
  whenever something answered, the worker gives up after 3 consecutive attempts
  (`MAX_PRE_ENROLL_FAILURES`). Behind a serve host the same rule holds, since
  its router passes on the workspace's status at the upgrade. The streak resets
  whenever a `connectOnce` attempt returns normally (after an enrolled session
  ends), so blips during an established session do not accumulate. This lets an
  enrolled worker ride out a `swamp serve` restart or a network cut of several
  seconds or minutes.

- **A 429** is waited out for as long as its `Retry-After` asks, plus as much
  again at random, or for at most 10 s and with nothing added while a dispatch
  is held. It neither adds to the 3 refusals nor clears them: serve itself
  answers 429 to a server token it keeps refusing, and a worker with such a
  token must still stop. `Retry-After` comes from the probe, which sends no
  token, so serve's own 429 is retried with the normal backoff. Over `wss://`
  the socket error can hide the status and the probe gets a 401 there, so
  serve's own 429 counts as a refusal; a proxy's 429 is seen either way.

- **Retrying inside the hold.** While the worker holds a dispatch
  (`RunningDispatches.holding`), it waits at most 10 s between attempts
  (`HELD_RECONNECT_MAX_DELAY_MS`) instead of 30 s, and leaves an attempt that
  has not opened after 10 s (`HELD_CONNECT_TIMEOUT_MS`), since a network that
  drops packets would otherwise hold one attempt for longer than serve waits.
  The next attempt follows 1 s after one it left. A cut of up to about 50 s
  therefore ends inside the 60 s grace window. The window starts when each side
  sees the drop: a worker whose connection dies without closing sees it 30 to 45
  s in, through its pings. With nothing held there is no such limit, because a
  proxy that first starts serve may take longer. The delay a busy serve asks for
  (`enroll_busy`) is kept.

A brief network interruption during a session therefore ends neither the worker
nor its steps. A serve restart loses the worker's in-flight dispatches whatever
its length, since the new process waits for none of them, and so does a drop
longer than the 60 s window.

## Security and trust

The orchestrator's own-namespace datastore is trusted server state, as in
[typed-secrets Section 6.1](typed-secrets.md#61-structured-accessors). Resource
claims authorize against records that server-side writers produced there.
The content must match the checksum in the authorizing metadata before any
references are admitted or cached. This binds the bytes to that record even
when a concurrent ephemeral write changes which store supplies a content read;
a mismatch refuses the claim.
Worker-supplied values, tags, names and claims are untrusted: resource writes
pass through `createResourceWriter`, which refuses reserved tags and vaults
reference-looking text as a value. Workers have no raw metadata write API or
datastore credentials. Foreign-namespace records cannot establish authority
over the orchestrator's vaults. The writer-version tag distinguishes storage
contracts; it does not authenticate a record against an actor who can directly
rewrite trusted server storage. Authenticated storage provenance is outside
this issue's scope.

A worker can also ask serve to run another behavior's method. Those runs hold
the step's vault scope and step grants, and cannot target swamp's own types or
`command/shell` (see [Nested runs from a worker](#nested-runs-from-a-worker)).

Proxying everything and shipping code is a net security gain over provisioning
credentials and extensions onto workers:

- A worker holds **no datastore or vault credentials, no datastore config and
  no pre-installed extensions**. It touches only what the orchestrator hands it
  and runs only the dispatched bundle. The one exception is the
  per-dispatch environment snapshot (see
  [The execution environment](#the-execution-environment)), held in memory
  only while its step runs. The orchestrator sees every capability call and
  authorizes every data-plane request against the step lease, so it is the
  single point for authorization and audit. Per-step secret
  scoping is the orchestrator refusing a `resolveSecret` outside the step's
  allowed set (the references its secret bag holds, or a verified claim on
  one of its own tagged resources), or outside the dispatching run's vault
  scope. Secrets are resolved on the orchestrator and sent only for the
  step that needs them, as in the out-of-process resolution pattern of the
  removed execution-drivers design.

  **Secret delivery on the worker (protocols 6 and 7).** Serve loads nothing
  before it dispatches. The dispatch carries the step's global and method
  arguments with their sentinels in place (`execution.globalArgs`,
  `execution.methodArgs`) and one reference-only entry per sentinel they carry
  (`referenceBag`: sentinel, vault reference, encoding, data-origin flag,
  JSON-value mark and location, from `VaultSecretBag.referenceEntriesFor`). It
  carries no `secretValues`, no entry values and no resolved arguments, and
  the runner and the supervisor both refuse a frame that does
  (`plaintextFieldsOf`). The same computation gives serve the dispatch's bag
  (`ActiveDispatch.bagReferences`), so what serve admits is what the worker
  loads. The runner rebuilds the bag (`VaultSecretBag.fromReferenceEntries`)
  and runs the step through `DefaultMethodExecutionService.executeDispatched`,
  the delivery prelude a local run takes: it loads every reference the
  arguments carry once, through the protected load route below with the
  dispatch credential (`SecretLoader.fromSource` over
  `DataPlaneClient.loadSecrets`), then resolves and validates the global
  arguments, lays them under the merge a `command/shell` step fills from
  (swamp-club#3627), and parses the method arguments once. The arguments are
  validated in full only on the worker. The destination refusals ran on serve
  before scheduling and are not repeated, as did a check of every argument
  holding no sentinel, so a bad one fails the step without waiting for a worker
  (design/enablers/typed-secrets.md Section 9). When the parse passes, the
  runner reports it to the supervisor (`runner.argumentsValidated`), which
  streams an `arguments_validated` event to serve, outside any
  `method_event`; serve calls the caller's `onArgumentsValidated` on it, at
  most once per attempt and only before the result (swamp-club#3681). A
  re-dispatch after a lost worker builds the frame again for the new worker,
  so each attempt loads its own values. Because the frame is
  chosen per worker, serve picks the worker first and builds the frame after:
  `gateway.dispatch` refuses with `version_changed` and sends nothing when the
  worker re-enrolled at another version in between, and the step is
  scheduled again.

  `readResource` reads tagged sensitive fields through the load route with a
  resource claim. A method's direct vault reads and annotation reads use
  `resolveSecret`, subject to the dispatch allowlist. Serve refuses resource
  claims on that verb. Writes still use `putSecret`.

- **Data in a shell step's `run`** (swamp-club#3868) is placed by serve for the
  shell of the worker each attempt is dispatched to, by the platform it
  enrolled with: `DispatchService` calls the request's `placeArguments` while
  it builds the frame, so a re-dispatch after a lost worker is placed again for
  its replacement. The frame carries `run` with `__SWAMP_IN_N` references and
  the text in `env`. Placement happens while secret sentinels are intact.
  A worker whose platform swamp does not know is refused.

  **The protected load route (typed-secrets 5.1).** `POST /data/secrets`
  (`src/serve/dispatch_secret_loads.ts`) answers a list of vault references with
  their values, so each runner loads its step's bag itself and the
  dispatch carries references only
  (design/enablers/typed-secrets.md Section 9). It accepts the per-dispatch
  credential alone, with none of the sole-dispatch fallback the other data
  routes take. It answers only for references in the dispatch's bag
  (`ActiveDispatch.bagReferences`, the references the step's arguments carry),
  or for one a verified resource claim admits (`ResourceClaimVerifier` in
  `src/serve/dispatch_secret_authorization.ts`), at most 16 distinct resources
  per request. A claim is verified against tagged fields only: typed-secrets 5.2
  adds no schema fallback for a legacy untagged record on serve, so such a
  record's reference loads when the dispatch's bag holds it and is refused
  otherwise (design/enablers/typed-secrets.md Section 9). The reserved vaults
  and keys stay refused. A bad
  credential is `unauthenticated` (401) and an ended dispatch `access_ended`
  (410). The reads run under the dispatching run's vault access, each value
  joins the dispatch's redactor, and after the reads serve checks again that the
  credential and the registration still hold, so a read in flight when the
  dispatch ends gets 410 and no value. Every reply is `no-store`, and serve
  audit records one metadata-only event per request.

  **Secret redaction.** Vault-derived values must be scrubbed from logs, errors
  and workflow-run records before they reach durable storage or the WS event
  stream, and the ones marked secret from resource data too (**Expression
  Security** in [vaults](../primitives/vaults.md)). Two layers enforce this:

  1. **Worker-side (source redaction):** the runner keeps one
     `SecretRedactor` per dispatch, registered as an active process redactor
     from the first frame for the runner process's lifetime (including
     buffered tracing shutdown), and shares it with the method context.
     It starts empty and grows with each value returned by the load route
     or `resolveSecret` before the method receives it. The
     method's parse adds the sensitive values it delivers, so
     the streamed output events,
     the result frame (the console capture, swamp-club#3080, and the error
     message, swamp-club#3525) and the runner's own stderr (its LogTape sink
     and both console writers) are all masked before they leave the
     runner. The supervisor has no secret values to mask a second time.
     Output bypassing runner redaction, such as a fatal runtime error, can
     reach the supervisor's debug log unscrubbed.
  2. **Serve (defense in depth):** the orchestrator stores a per-dispatch
     `SecretRedactor` on the `ActiveDispatch` registration, seeded with the
     sensitive literals its arguments hold as authored, and grown with every
     value `resolveSecret` or the load route delivers to that dispatch; a step
     dispatched without secrets gets its redactor on the first delivery
     (swamp-club#3527). When the data plane persists a worker's
     `writeResource` call, it passes this redactor to `createResourceWriter`,
     which masks the marked values. The writer's `vault_value_stored_warning`
     returns in the reply (`vaultValueWarnings`) for the worker to raise. A
     failed dispatch's `result.error` goes through the same redactor before the
     step-lease fail record and the step's error (swamp-club#3525), so a worker
     that predates the runner-side scrub cannot put a value in a durable lease
     record.
     The output lines of streamed `method_event` events and the result's
     console capture go through it too before they reach the run log and the
     WS stream, with each event's type, stream and level left as sent. It is
     read as each line arrives, so it holds every value delivered so far: a
     remote step loads nothing on serve, so the run's own redactor never
     sees the step's values and this is the second scrub of that output.
     A file writer (`POST /data/writers`) asks for the dispatch's redactor when
     it saves, not when it opens, and masks the file as a local run does (see
     **Masking files** in [data](../primitives/data.md)). What a dispatch
     leaves unfinished is masked when it is released, before its step ends.
     Serve offers `data.maskFiles` at enrollment; a worker of a serve without
     it warns once per step that holds a marked value.

  Both layers use the same `SecretRedactor` class and
  `extractSensitiveFieldValues` utility that local execution has always used;
  the invariant is the same, extended across the dispatch boundary.
  A method's own `context.vaultService.get` is registered on both sides of it, by
  the worker's vault proxy and, for a local method, by the view of the vault
  service that `buildMethodContext` (`src/domain/models/method_context.ts`)
  gives it. Stored resource data keeps such a value on both.

- The **enrollment token** binds up to `maxEnrollments` machines by their
  durable `machineId`. The `{token, machineId}` pair is a bearer reconnection
  secret, not proof of possession. The client asserts the machine id, so the
  binding stops accidental reuse (one token pasted onto a second box) but not
  an attacker who holds the plaintext. That is acceptable because the pair travels
  over authenticated, encrypted `wss://`. Capturing it takes a TLS MITM or a
  compromised worker host, which already grants code execution there.

  TLS uses standard trust-anchor verification. `--ca-cert` / `SWAMP_CA_CERT`
  adds a PEM CA to trust (`src/cli/commands/worker_connect.ts`) for the control
  socket and each dispatch runner's data-plane requests, so `DENO_CERT` is not
  needed. The flag wins when both are set. Certificate **pinning is not
  implemented**.

  The data-plane **session credential** is short-lived and lease-scoped. Token
  lifetimes should be short too: a token leaked before enrollment is the main
  exposure, since an attacker could enroll first. The orchestrator disconnects
  a worker when its token lifetime ends, and `revoke` cuts a token off early,
  including workers already connected on it (see "Cutting off a token's
  workers").

- Conversely, a worker tricked into connecting to the wrong URL hands code
  execution on its host to that URL's owner, the same trust model as a
  self-hosted CI runner. Both channels are authenticated and encrypted under
  `wss://`. For a stronger binding than CA trust, front the orchestrator with a
  private CA supplied via `--ca-cert`.

## What is reused vs. new

| Concern                              | Status                                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Control protocol + multiplexing      | **Reuse** `src/serve/protocol.ts`, `connection.ts`, `serializer.ts`                                                                          |
| Serializable execution envelope      | **Reuse** `ExecutionRequest` / `ExecutionResult` (the envelope never carried driver fields)                                                  |
| Extension bundle + fingerprint       | **Reuse** `bundleSourceFactory` + inline `sha256Hex` fingerprint; fetched over h2 on a miss; co-located assets ship the same way (see below) |
| Checks and reports pipeline          | **Reuse** at the orchestrator: checks skipped for remote steps; reports run after the execution seam                                         |
| Pure injectable operations           | **Reuse** libswamp `*Deps` + `MethodContext` injection seam                                                                                  |
| Worker/token/lease persistence       | **Reuse** the datastore + catalog: built-in behaviors, not a private registry                                                                |
| Out-of-process secret resolution     | **Reuse** the resolve-before-dispatch pattern, plus the step's secret bag so the worker delivers values as a local run does                  |
| Run-event serialization              | **Reuse** `serializeEvent()`; worker → orchestrator events ride `rpc.stream` frames                                                          |
| Driver abstraction                   | **Remove** `ExecutionDriver`, raw/docker/custom drivers, registry, `driver:` fields                                                          |
| Role split (server ≠ executor)       | **New**: request-dispatch handling moves to the worker side; two handler registries                                                          |
| Enrollment handshake                 | **New**: token redemption, machine binding, label exchange, session-credential issue                                                         |
| Built-in worker-management behaviors | **New**: `worker`, `enrollment-token`, `step-lease`; `swamp worker token` + mint behavior                                                    |
| Remote `MethodContext` adapters      | **New**: proxy implementations of the repository/vault/data-writer ports                                                                     |
| Capability protocol verbs            | **New**: ten `capability.*` verbs over ws (metadata) plus the h2 data-plane routes (bytes)                                                  |
| Environment shipping                 | **New**: per-dispatch orchestrator env snapshot, worker-memory only                                                                          |
| Spool + append write modes           | **New**: worker-local spool for `getFilePath`; `POST /data/writers/{id}/line` for `writeLine`                                                |
| HTTP/2 data plane + auth             | **New**: worker-initiated bulk transfer; bearer-token auth, existing spec-write enforcement                                                  |
| Label scheduler + direct target      | **New**: data-backed pool, label/platform matching, target by name/uuid; step-level `target:`/`labels:`/`platform:` YAML fields              |
| Lease + reconnection + failure       | **New**: grace window, held dispatches, full re-dispatch of lost no-write steps, write-then-fail                                                      |
| `swamp worker connect` command       | **New**: the CLI command a worker runs to connect                                                                                            |

Report bundles do not ship: `reportBundleFingerprints` is always `[]`
(`src/serve/dispatch_service.ts`).

## v1 scope and non-goals

In scope:

- Enrollment over `wss://` with a named, time-boxed token that binds one or more
  machines. Each machine reconnects as `{token, machineId}` for the token's
  lifetime. `swamp worker token` commands and a mint behavior that writes the
  token to a vault.
- No drivers: isolation is a worker deployment property; the loopback executor
  covers single-host.
- One dispatch runner process per dispatch, for crash isolation and a clean
  environment; extension code fetched on a cache miss and loaded in the runner.
- Remote `MethodContext`: ten capability verbs plus data-plane routes,
  spool-on-finalize `getFilePath`, line appends that land per request. Checks
  skipped for remote steps; reports at the orchestrator.
- The orchestrator's full env snapshot per dispatch, in worker memory only,
  applied to the method and its subprocesses.
- A WebSocket control plane and a worker-initiated HTTP/2 data plane with
  native multiplexing and flow control.
- Worker/token/lease state as queryable swamp data with declared retention
  (`garbageCollection`/`lifetime`); token/lease transitions serialized in the
  orchestrator process, per record for leases and pending dispatches.
- Versioned-handle read caching on the worker.
- Label + platform scheduling and direct targeting by name/uuid over the
  data-backed pool; step-level `target:`/`labels:`/`platform:` fields; `forEach`
  fan-out within the existing level-parallel loop.
- Reconnection grace window, through which a running step is held; a step lost
  after a write fails the run.
- The mint behavior and connect contract, so host launching is a swamp workflow
  (mint behavior → vault → launch behavior → worker connects), bootstrapped on
  the loopback executor.

Non-goals for v1:

- **Remote datastore configuration for workers.** All data ends at the
  orchestrator. Revisit only if that limit becomes a problem.
- **Data-locality scheduler affinity.** Worker affinity (`affinity: true`)
  gives explicit co-location instead.
- **Shipping cloud/k8s launch integrations.** Launch behaviors are user-written
  extensions.

## Known limits

- **Latency amplification.** In-process capability calls take nanoseconds;
  over the wire each is a round-trip. Versioned-handle caching, the h2 data
  plane and concurrent control RPCs reduce this. The write path stays
  synchronous by contract.
- **Orchestrator as the data plane and SPOF.** All data, secrets, definitions,
  catalog lookups and worker bookkeeping go through the orchestrator and its one
  datastore, so total throughput and availability are bounded by it, not by
  worker count. This
  is the accepted cost of credential-free workers and one durable authority.
- **Two-transport correlation.** Until Deno supports RFC 8441, control (ws) and
  bulk (h2) are two worker-initiated connections sharing one identity via the
  session bearer token: a little new surface, in return for HTTP/2 framing.
- **Level-bounded dispatch.** Fan-out breadth at any moment is bounded by the
  steps ready in the current topological level and their concurrency caps, not
  by fleet size. A cross-level ready-step queue is future work.
- **Serve-wide dispatch environment.** Every dispatched step gets the
  orchestrator's environment snapshot, minus the denylist. A serve-wide
  allowlist (`dispatch-env-allow`) narrows it; per-label or per-token scoping
  does not exist. A fan-out job sends the snapshot to every matching host.
- **Bookkeeping method outputs are not reaped by serve.** `WorkerGcService`
  reaps ended lease and dispatch records (see "Worker, token and bookkeeping
  reaping"), but each lease or dispatch transition also writes a method output
  record and run log under `.swamp/outputs/`. Only a manual `swamp run gc`
  removes those.
- **Control-socket replies are capped below 64 MiB.** A reply still on the
  socket that exceeds `MAX_RPC_FRAME_BYTES` (a single `readOutput`, a
  `worker.dispatch` result, or `queryData` from a version 6 worker) fails
  that call with `frame_too_large`. The data-plane read routes load their whole
  result in serve's memory before streaming it; they do not page, and the
  worker's unary read deadline (`DATA_PLANE_TIMEOUT_MS`, 60 s) covers the whole
  streamed reply.
- **A dispatch is held only so long.** A drop past the grace window, or a
  restart of the worker or serve, loses it: it is re-dispatched from scratch if
  no write had landed (`src/serve/dispatch_service.ts`), and partial progress on
  the worker is lost. See [Held dispatches](#held-dispatches).
- **No certificate pinning.** Worker TLS trust is CA-based (`--ca-cert`).
- **Report bundles do not ship.** Reports run at the orchestrator only.
- **A nested run's method runs on serve's host.** `runModel` from a worker is not
  placed. Work that must run on a worker is a workflow step.
- **`continueCondition` is dropped for remote steps** (see
  [The capability protocol](#the-capability-protocol)).
- **HTTP/2 is whatever Deno negotiates.** The listener passes no
  `alpnProtocols`; h2 on the data plane relies on Deno's TLS defaults.

## Hot-Reload for Pulled Extension Bundles

`swamp serve` loads extension bundles at startup and keeps pulled ones for the
process lifetime. The `--hot-reload` flag enables SIGHUP-based hot-reload,
following the nginx pattern. Repo-local models are checked for edits before
every run instead; see
[Refresh of Edited Local Models](#refresh-of-edited-local-models).

### User Flow

1. Start serve with `swamp serve --hot-reload`
2. Push updated extension code, then pull it
   (`swamp extension pull @name --force`)
3. A pull, update, install or rm made through serve (`--server`) reloads
   serve's extensions itself once the change is on disk (swamp-club#3594): the
   response carries a `serveReload` outcome, and the CLI reports it. In
   `--json` mode it prints its own `{ "serveReload": … }` document, with
   `null` and the reload command when serve did not reload. A serve without
   `--hot-reload` still rescans extension workflow dirs and the schedule after
   such a change, so a pulled extension's workflows are found at once, while its
   behavior types keep the loaded code until a reload. A change made any other
   way, such as a pull on the host without `--server`, needs a reload:
   - **Local**: `swamp serve reload` reads `.swamp/serve.pid`, checks the
     process start time recorded beside it, and sends SIGHUP
   - **Remote**: `swamp serve reload --server wss://host:port` sends a
     `serve.reload` WebSocket request (requires admin authorization)
4. Serve reloads all pulled extension types. In-flight requests finish on the
   old code; new requests use the new code.

### Mechanism

The SIGHUP handler and the `serve.reload` WebSocket handler both call the
shared `performServeReload()` function in `src/serve/extension_reload.ts`. A module-level reloading guard (`isReloading()`) rejects a concurrent reload from
either trigger. `serve.reload` works on every serve, with or without
`--hot-reload`, and is admin-only (`src/serve/handlers/admin_handlers.ts`); see
serve's PID file and reload notes for when SIGHUP reloads.
Besides extension types, a reload re-reads the trigger overrides from the config
file serve was started with (`--config`, or `.swamp/serve.yaml`) and refreshes
the extension trust list. It also finishes the serialized refresh of repo-local
behavior types before acknowledging success. This refresh replaces the loaded
definitions and their worker bundle factories, including when only an imported
helper changed (swamp-club#4214). It is forced past the unchanged-files check
the per-run refresh makes, so it runs even when serve's last pass saw the same
files (swamp-club#4309). A failed local refresh is reported only after
the rest of the reload has refreshed pulled extensions and serve configuration.
`reloadedCount` counts the repo-local behavior types this refresh replaced with
changed code, as well as the pulled and newly discovered extension types
(swamp-club#4306). A type that only kept its previous bundle, because the edit
failed to bundle, is not counted.

The reload after an extension change made through serve is narrower. The
admin extension handlers call `ConnectionContext.extensionChangeReloader`, which
`serve.ts` sets only with `--hot-reload`, after the lockfile transaction has
committed. It runs `reloadAfterExtensionChange()` with the config poller's
scope: pulled types, newly pulled extensions, extension workflows and the trust
list, but not `serve.yaml`, so a pull never applies unrelated pending config
edits. Unlike `performServeReload()` it never answers busy: while a reload runs,
it waits for that one and then reloads again, since the running reload may have
read the files before the change. Callers that arrive while a reload is queued
share it. A failed reload does not fail the request, which already changed the
extension; its errors reach the client through `sanitizeErrorForClient`.

`reloadPulledExtensions()`:

1. Opens a fresh `ExtensionCatalogStore` (reads `_extension_catalog.db`)
2. Reads the lockfile via `LockfileRepository` for extension names/versions
3. Catalogues lockfile entries that have no catalog rows, via
   `ReconcileFromDiskService.reconcileUncataloguedPulled()`. Their files
   reached disk without an install, for example through a managed-config
   sync into a running serve. Without rows, the steps below would never
   re-register them, so a later version would not hot-reload
   (swamp-club#2355). Each extension is saved separately, and a failure is
   logged and does not stop the reload.
4. Queries `catalog.findBySourcePathPrefix(sourcePrefix)` for type rows
5. Re-bundles any source whose fingerprint changed, writing the new bundle
   file and recording the fingerprint with `catalog.updateSourceFingerprint()`
6. For each type across all five kinds (behavior, vault, datastore, report,
   webhook):
   - `invalidateType()` removes it from the registry's loaded and lazy maps
   - `registerLazy()` re-adds it with the updated `source_fingerprint`
   - `ensureTypeLoaded()` triggers `loadSingleType()` →
     `importBundleByPath()`, which imports
     `bundle?fp=<fingerprint>&h=<sha256 of bundle>` (`bundleImportUrl` in
     `src/domain/extensions/extension_loader.ts`). An unchanged bundle maps
     to the same URL and reuses its cached module; a re-bundled one maps to a
     new URL and its new code runs

SIGHUP and the config poller then run the extension discoverer
(`createExtensionDiscoverer`), which loads the pulled extension dirs to find
types the steps above did not register. Before reading, bundling or importing
a source, it skips any source that has a catalog row of that kind whose type
is already registered: step 6 has just re-registered exactly those. Only
sources without such a row, and behavior add-on (`extension`) files, take the
full load. A reload with nothing new therefore does no bundle I/O in the
discovery pass.

### Catalog Safety Constraint

The reload path never calls `ExtensionCatalogStore.invalidate()`,
`ExtensionLoader.buildIndex()`, or `ensureLoaded()`. Only the per-type path
(`loadSingleType` and its sub-calls) is allowed. Its writes are the re-bundled
bundle file and `catalog.updateSourceFingerprint()`, so later reloads skip
unchanged sources. If a type does not fully load, it also calls
`catalog.removeBySourcePath()` (`src/domain/extensions/extension_loader.ts`).

The one other write is step 3's scoped reconcile. It creates Extension
aggregates only for pulled lockfile entries that have none, and does not
reconcile any existing aggregate. It saves each extension with its own
`ExtensionRepository.saveAll()` transaction. That save still runs the I-Repo-1
duplicate-type check and origin-conflict resolution across the whole repo, as
every `extension pull` save does. The latter can clear the type on another
extension's pulled row when a local or source-mounted row claims the same
type. It passes
`pruneUnreachable: false`, so it skips the prune of rows whose source is outside
the repo root. That prune deletes every such row the save does not include,
except rows of live sources under the repository's `mountedSourceDirs`
(swamp-club#2563). The reload resolves those directories from
`.swamp-sources.yaml` on each pass; a sources file it cannot read logs a warning
and counts as no mounts, so a reload never fails on one.

### Concurrency

During the reload window, a type is briefly in `lazyTypes` (not yet imported).
Serve execution paths resolve types through
`resolveModelType()`/`resolveVaultType()`/`resolveDatastoreType()`, or call
`ensureTypeLoaded()` directly (e.g. `src/cli/repo_context.ts`,
`src/cli/resolve_datastore.ts`, the datastore health check in
`src/cli/commands/serve.ts`) before `get()`. Concurrent callers share one load
promise via `typeLoadPromises` and wait rather than fail.

### Replaced bundle versions

A bundle carries its own copy of what it imports, so one edit to a shared file
loads a new version of every extension that imports it. `import()` keeps each
version for the life of the process, which filled serve's heap
(swamp-club#6385). Serve therefore calls `releaseReplacedBundles()` as it
starts, and `loadBundleModule` (`src/domain/extensions/bundle_module.ts`) then
evaluates a bundle as a `node:vm` `SourceTextModule`. That is the same realm,
with the same permissions, Zod instance and module semantics, but the module is
an ordinary object that is garbage collected once nothing refers to it.

- URLs stay content-addressed: one URL is one module, an unchanged bundle is
  never evaluated again, and only the latest version of a bundle is held.
- A run in flight holds the version it started with and finishes on it. So does
  an instance built from a version, such as an open datastore or vault
  provider, until it is replaced.
- Freed means at V8's next major collection, so heap in use climbs between
  collections and falls back.
- Dynamic imports use `vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER`. A function
  there keeps every module that has it in memory;
  `integration/bundle_module_rules_test.ts` refuses one.
- The CLI and remote workers load each version once and keep `import()`. The
  tests in `bundle_module_test.ts` hold both loaders to one contract. Two
  differences remain: serve evaluates a bundle again after a load that failed,
  where `import()` repeats the failure, and it copies a builtin's exports when
  the bundle loads.
- `integration/extension_version_release_test.ts` fails if a Deno upgrade, or a
  registry, starts keeping old versions of any extension kind.

### Known Limitations

- **SIGHUP carries no payload**: a single extension cannot be targeted; all
  pulled extensions are reloaded, at a cost proportional to their number.
- **Windows**: SIGHUP is not available. `--hot-reload` fails with a clear
  message on Windows.
- **An extension can keep its own old version**: a replaced version is freed
  once nothing uses it (see
  [Replaced bundle versions](#replaced-bundle-versions)), so one that leaves a
  timer running, or puts something on `globalThis`, stays in memory.

## Refresh of Edited Local Models

A model under the repo's models dir, or under a directory
`.swamp-sources.yaml` mounts, is often edited while `swamp serve` runs. Serve
picks the edit up on the next run, with no reload or restart (swamp-club#3284).
Before this, serve ran the code it loaded at startup, and shipped that bundle
to workers under its old fingerprint, so a worker's content-addressed cache
was right to keep serving it.

`createWorkflowRunDeps` and `createModelMethodRunDeps` (`src/serve/deps.ts`)
call `refreshLocalModelsForRun()` (`src/serve/local_model_refresh.ts`) before a
run resolves its models. Every serve run path builds one of these: WebSocket
workflow and method runs, resumed runs, webhooks and schedules. Serve's own
bookkeeping runs use `createWorkerModelRunDeps` and skip the check.

The check calls `modelRegistry.refreshSources()`. Its refresher is wired where
the model loader is (`loadUserModels` in `src/cli/mod.ts`) by
`createLocalModelRefresher()` (`src/domain/extensions/local_model_refresh.ts`).
It first walks the models dir, the behaviors dir (`extensions/behaviors`,
watched even before it exists) and the mounted dirs, and stats every file,
`_`-prefixed helper dirs included: path, size, mtime, ctime and inode. When
that snapshot matches the one taken before its last pass, nothing was edited and
the check ends there, at about 1 ms for 200 models. Otherwise it runs
`refreshLocalModels()`:

1. `ExtensionLoader.refreshStaleSources()` runs the warm pass of
   `buildIndex()`, the same pass a CLI command runs at startup: the freshness
   scan, a rebundle of each stale source, the type-conflict settle, the
   typeless-row heal and the add-on attach. It walks the same dirs a fresh
   index would: the models dir, the behaviors dir when it exists, the mounted
   dirs and the pulled dirs, all resolved again on every pass. The scan drops
   the rows of every source it does not see, so a narrower walk would delete
   the rows of pulled extensions and behaviors. It never invalidates the catalog or runs the cold index, which
   the [Catalog Safety Constraint](#catalog-safety-constraint) rules out for
   a running serve; its catalog writes are the ones every CLI command's warm
   start makes. It returns the sources it rebundled, the ones that failed, and
   the rows it dropped. The loader compares the catalog's local source rows with
   the rows this process last applied. A separate CLI can already have rebundled
   and indexed the edit; an up-to-date shared row does not prove serve replaced
   its own registered definition. Such previously indexed changes join the same
   reconcile pass, including helper-only edits, deletion, type renames and
   add-on changes (swamp-club#4214).
2. For each repo-local change, the type the source claimed or claims, and the
   type an edited add-on extends, is swapped: `invalidateType`,
   `removeAttachedExtensionsForType`, re-registered from its catalog row, then
   `ensureTypeLoaded`. The new definition carries a new `bundleSourceFactory`,
   so `DispatchService` hashes the new bundle and ships a new fingerprint to
   workers. A built-in type is never swapped.

Failures behave as in a fresh CLI process. A `deno bundle` that fails keeps the
previous bundle with a warning. A source that bundles but no longer imports or
validates has no loadable row, so its type stays unregistered and runs fail as
`swamp behavior run` would, until the edit is fixed. Serve warns once, when
the pass meets the broken edit; the broken-bundle warning startup gives is not
repeated on every pass. A deleted source's type goes, and a deleted add-on's
members leave the type it extended; a new source's type appears. An edited or
deleted local add-on of a built-in type is the exception: built-ins are never
swapped, so members it no longer declares stay until serve restarts. Pulled
sources that changed are rebundled by the same pass but not swapped: they still
reload through `swamp serve reload`.

Unlike a CLI command, serve does not retry a failed source on every run: the
snapshot is recorded once the pass ends, so the next pass waits for another
edit. A pass that throws (a lockfile caught mid-write, a busy catalog) records
nothing, so the next run tries again. An explicit `swamp serve reload` is the
operator asking serve to catch up, so it forces the pass past the snapshot
check: it retries a source whose bundle failed and reconciles rows another
process indexed, even when no file changed since serve's last pass
(swamp-club#4309). When runs and a reload share one queued pass, it is forced.

Serve takes the first snapshot at startup, right after it indexes the
registries, so the first run does not pay for a full pass.

Passes never overlap. A run that asks while a pass runs waits for the next
pass, which starts after it asked; runs that ask during the same pass share
it. Each pass takes its turn with a hot-reload through `withExtensionMutation`
(`src/serve/extension_reload.ts`). A failed check is logged and the run goes
on with what is registered. While a pass rebundles an edited model, every run
that starts meanwhile waits for it, about a second per edited source.

A swap applies to every run from then on, including runs already under way:
a step that resolves its model after the swap runs the new code, though the
run's earlier steps ran the old. Edit models between runs when a run must use
one version throughout.

Repo-local vaults, datastores, reports and webhooks are not refreshed: a running
serve keeps the code it loaded for them.
