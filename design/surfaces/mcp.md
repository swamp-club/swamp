---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-05 @ HEAD
---

# MCP

**Status:** Built for workflow tools that read, run, follow and steer runs,
data tools that search, query and read data, and behavior tools that find,
describe and run methods, with serve tokens or OAuth sign-in.

A serve can answer MCP clients (Claude, ChatGPT, Gemini, Claude Code, Codex, the
MCP Inspector) at `/mcp`, over Streamable HTTP. A member connects as themselves,
with a serve token or an OAuth sign-in, and reads and acts only as their grants
and the client's ceiling allow. A ceiling can name data reads and behaviors as
well as workflows; see "Integrations and ceilings" in
[access control](../enablers/access-control.md).

## Turning it on

`/mcp` is off unless the operator turns it on: `--mcp`, `SWAMP_MCP=true` or
`mcp: true` in `.swamp/serve.yaml`. A reload turns it on or off. While it is
off, `/mcp` answers 404. Serve refuses to start with it under
`--auth-mode none`, and a reload that turns it on under `none` leaves it off
with a warning, since that mode checks no token. With it on, the text log says
`MCP endpoint enabled at <address>/mcp` and the `--json` listening line carries
`mcp: true`. `serve daemon` passes the flag through.

Each serve has its own `/mcp`. Behind a serve host the router reaches the
root's at `<host>/mcp` and a workspace's at `<host>/w/<name>/mcp`, each turned
on in that workspace's own `serve.yaml`. `host.yaml` has no key for it.

## Protocol

One endpoint serves both MCP 2025-11-25 (with `initialize`) and the stateless
2026-07-28 (with `server/discover`), through the official TypeScript SDK
(`@modelcontextprotocol/server`). No session is kept: GET answers 405, a body
over 1 MiB answers 413, and the tool list never changes (`listChanged: false`).
A 2026-07-28 reply is one JSON body; a 2025-11-25 reply comes as a one-message
SSE stream, which the SDK chooses.

## Who may call

Each request, in order:

1. **Origin and Host.** Serve's WebSocket rule (`validateWebSocketOrigin`): a
   browser `Origin` must be loopback, the TLS host or a `--trusted-hosts`
   entry, and Host is checked when bound off loopback. A request with no Origin
   passes, as native clients send none. A refused one gets 403 with a JSON-RPC
   error. A page served from localhost passes this check but still needs the
   token, since `/mcp` takes no cookie.
2. **Bearer token.** Only `Authorization: Bearer`, never a cookie or a query
   token, checked by `authenticateHttpCaller` and `authenticateServerToken`
   with ingress `mcp`. That brings serve's failed-attempt lockout, IP burst and
   per-principal rate. Login, minted and delegated access tokens all pass. A
   delegated token keeps its integration's ceiling on every decision. A worker
   or service principal gets 403.
3. **401.** Every refusal of a credential is serve's usual 401 body plus
   `WWW-Authenticate: Bearer`, written in one place, `withMcpChallenge`
   (`src/serve/mcp/mcp_auth.ts`). Where OAuth sign-in is offered it adds
   `resource_metadata` and `scope="mcp"`.

## Signing in with OAuth

In auth mode `oauth`, a hosted app adds the serve by its `/mcp` URL and its
member signs in and consents on swamp-club as themselves; see
[OAuth for MCP clients](../enablers/access-control.md#oauth-for-mcp-clients).
Only a serve at its own origin offers it, the root workspace of a host
included; another workspace keeps serve tokens.
Only the apps the operator lists under `mcp-oauth.clients` may sign in; with
no list none may, and serve logs `No app can sign in to /mcp` with the fix at
startup and at a reload that changes `mcp` or `mcp-oauth`. A built-in whose redirect names a tenant (Gemini, a
ChatGPT connector) takes the operator's exact redirects, never a wildcard; see
[what each built-in trusts](../enablers/access-control.md#oauth-for-mcp-clients).
Narrowing or removing an app on the allowlist reaches its existing sign-ins
at their next request; see
[Changing an entry](../enablers/access-control.md#oauth-for-mcp-clients).
The two metadata documents name the issuer from the request's host, so they
are `private, max-age=300` and `Vary` on `Host`, the `X-Forwarded-*` headers
and `x-swamp-oauth-issuer`: no shared cache hands one host's issuer to another.

A token's client says how it was issued, not what presents it, so a CLI token
used over MCP still reads `direct:cli`. MCP shows in audit as the `mcp` ingress
on `auth.token.used`; a tool call's own audit event is the handler's, with the
token's client.

## Instructions

Every reply to `initialize` (2025-11-25) and `server/discover` (2026-07-28)
carries fixed server `instructions`, `MCP_INSTRUCTIONS` in
`src/serve/mcp/tools.ts`:

> This swamp server runs workflows and behaviors and reads data for the member.
> For data, find items with data_search, filter with CEL in data_query, read one
> with data_get. For tasks, call workflow_search and offer the workflows that
> fit; on first use call workflow_get for inputs and guidance, and follow it
> unless it conflicts with the ask. Run with workflow_run, follow with
> workflow_run_get. Behaviors: behavior_search, behavior_get, behavior_run,
> behavior_run_get.

The text names no workflow, so it is the same for every caller and needs no
grant check, and an operator cannot add to it. It stays under 512 characters,
the part Codex weighs; Claude Code takes up to 4,096. Clients that read server
instructions per their docs: Claude Code, Codex, ChatGPT and Gemini CLI. It asks
for `workflow_get` on first use or when unsure, not before every run.

The guidance it points at is the workflow's own `guidance` field, written by
whoever may write the workflow and returned only to callers who may read it
(see [Workflows § Guidance](../primitives/workflows.md#guidance)).

## Tools

| Tool | Serve request | Answers |
| --- | --- | --- |
| `health` | `/api/v1/health`'s read (`readHealthFor`) | The health snapshot narrowed to what the token may read |
| `workflow_search` | `workflow.search` | Readable workflows matching `query`, 50 by default, 200 at most; each with guidance carries `guidance: { description }` |
| `workflow_get` | `workflow.get` | One readable workflow's definition, with its `guidance` when it has one, and its file's `path` within the repo |
| `workflow_run` | `workflow.run` | The run id, once the run has started |
| `workflow_run_get` | `workflow.history.get` (`exactRun`) | One run's status, jobs and steps, without its file's path |
| `workflow_run_logs` | `workflow.history.logs` | The log's last lines: 200 by default, 1000 and 64 KiB at most |
| `workflow_run_list` | `workflow.run.search` | Readable runs, 20 by default, 100 at most |
| `workflow_approval_list` | `workflow.approvals` | Gates waiting for a decision, optionally for one run |
| `workflow_approve`, `workflow_reject` | `workflow.approve`, `workflow.reject` | The decision, and whether the run resumed |
| `workflow_resume` | `workflow.resume` (`suspendedOnly`) | The run id, once the run has resumed |
| `workflow_cancel` | `workflow.cancel` | Whether the run was cancelled or its cancel requested |
| `workflow_wait_list` | `workflow.waits` | Open signal waits, optionally for one run |
| `workflow_signal` | `workflow.signal` | The delivered or held signal |
| `data_search` | `data.search` | Readable data items matching text and filters, latest version of each, metadata only: 50 by default, 200 at most |
| `data_query` | `data.query` | Readable data matching a CEL predicate, or a CEL `select` of each: 50 by default, 200 at most, paged by sort and `nextCursor` |
| `data_get` | `data.get` (`behaviorType` as `modelType`) | One readable item's metadata and text content |
| `behavior_search` | `model.search` | Readable behaviors matching `query`: 50 by default, 200 at most, paged here |
| `behavior_get` | `model.get` | One readable behavior's type, global arguments and methods with their argument schemas, sensitive values masked |
| `behavior_type_search` | `model.type.search` | Behavior types matching `query`, filtered and paged here |
| `behavior_run` | `model.method.run` (`literalInputs`) | The run id, once the run has started |
| `behavior_run_get` | `model.output.get` | A method run's status, artifacts and error, by run id or a behavior's latest |
| `behavior_run_logs` | `model.method.history.logs` | What the run printed, secrets masked: 200 lines by default, 1000 and 64 KiB at most |

Read tools carry `readOnlyHint` and `idempotentHint`; the seven write tools carry
`destructiveHint` and are not idempotent, so a client asks the member first. All
carry `openWorldHint: false`. Nothing beyond the grants and the client's
confirmation guards a write: serve has no rule against a member deciding a gate
of their own run.

Every request runs in process through the same path as `/api/v1/request`
(`createCallerReplySocket` and `handleMessage`), so grants, ceilings, client
conditions, audit and the run's initiator and client are the handlers' own. The
seven types the action route takes (`HTTP_ACTION_TYPES`) are built by its parser
(`parseActionRequest`), so fields serve sets itself match it and fields a caller
must never set cannot come from a tool, and they settle as it settles them
(`actionReplyForFrame`): run and resume answer once the run starts and the run
carries on, and a refusal is the action route's fixed text. Inputs and signal
payloads are held to its 128 KiB body limit. Every call settles within its 30 s
deadline: a read past it is abandoned, a write carries on and answers
`still_working`, and `workflow_run` names the idempotency key that reads the
same run back. No tool waits for a run to change state.

A tool naming a run or wait by id answers one text for a missing one and one the
caller may not see, so another member's run cannot be told from none; run and
wait ids must be full UUIDs. A tool naming only a workflow keeps the action
route's `forbidden` and `not_found`. Any other refusal is a tool error with
serve's code; a server failure's message is replaced with a generic one, and an
exception in a tool never reaches the client; both go to serve's log.

On a follower, a `tools/call` of a write tool, once the caller is authenticated
here, is forwarded whole to the leader's `/mcp`. It carries the issuer this node
bound the token to (`x-swamp-oauth-issuer`, honoured only on a team peer's
forward; a caller's own is dropped) and no `Origin`, which this node already
checked. The follower reads the leader's reply to its end, then waits up to 2 s
for the leader's commits to reach it, so a status read here sees the run. With
no leader link the write is refused here. Reads are answered locally.

Every tool takes an optional `workspace`. Left out, it means this serve's own
workspace. A hosted workspace's serve also accepts its own name. Any other name
is a tool error; under a serve host it names `<host>/w/<name>/mcp`, and a bare
serve, which has no host, names no address. A root does not yet carry a call
on to another workspace, because each workspace mints and checks its own tokens
([serve workspaces](./serve-workspaces.md#sign-in)).

### Data

The data tools send serve's own data reads, so the handlers decide what the
caller may read: a `data` read on the item's owner, held to the client's ceiling.
A delegated token reaches data only when its integration's ceiling names a
`data:` read ([integration ceilings](../enablers/access-control.md)); the MCP
default ceiling names only workflows, so an operator opts sign-ins in.

Replies are sized for an agent. A data reply over 256 KiB keeps whole items,
says `truncated: true` and how many it `kept`; one item over the limit alone
keeps its identity and drops its attributes and content. `data_get` cuts text
content at 256 KiB on a character boundary, marks it truncated and gives its
full `contentLength`; binary content is not returned. Server paths
(`contentPath`, a record's `path`) and the CLI's hints (deprecation warnings,
replacement queries) are dropped. `data_search` applies its limit before
unreadable items are removed and has no offset, so a page can come back short;
`data_query` with `sortBy` and `cursor` pages. A read past the 30 s deadline is
abandoned here but finishes on serve, which checks cancellation only once a read
is done.

A sensitive field is stored as its vault reference and read back as stored, as
on every other surface; no data tool resolves it.

`data_get` answers one text for an item that is missing and one the caller may
not read. `data_search` and `data_query` refused outright mean the caller may
read no data at all, which names nothing. A data handler's own failure, such as
a CEL error, keeps its message, already stripped of server paths, so the agent
can fix the call; `consent_required` keeps its text.

Saving a behavior or a workflow is not offered: it needs `write`, which a
ceiling never allows, so no MCP sign-in could use it.

### Behaviors

The behavior tools send serve's own behavior requests, so a `model` read
describes and lists, and a `model` run starts a method, each held to the
client's ceiling; a delegated token reaches behaviors only when its
integration's ceiling names them. A ceiling's run reaches every method, so
`behavior_run` carries `destructiveHint` whatever the method does.

`behavior_run` sends its inputs as literal values, so no expression in them is
evaluated, and holds them to the 128 KiB body limit. It answers once serve
accepts the run (`run.accepted`) with the run id and leaves the run going, as
`workflow_run` does. Serve gives the run's output the same id, so
`behavior_run_get` reads the result by the id `behavior_run` answered. An output
is written when the run ends; until then `behavior_run_get` answers `running`
with the behavior and method from this node's active runs, narrowed to what the
caller may read, so on a follower a run the leader holds reads as not found
until its output arrives.
A run that fails before its output exists cannot be read back once it ends.
A failed run's reply keeps its error message and drops the stack, which names
files inside serve's own binary.
`behavior_run` has no idempotency key: a retry starts another run, so its
`still_working` text points at the behavior's latest run first. Read by
behavior, `behavior_run_get` answers the newest run of that behavior still going
on this node before the last finished one (an id is resolved to the name active
runs carry); a behavior that is missing, refused or
has never finished a run answers one "no finished run" text.

`behavior_run_get` and `behavior_run_logs` need `read` on the behavior;
`run` alone starts a run but does not read it back, and the hidden-run text says
so. A run's data artifacts are read with `data_get`, which needs a `data` read
too. `behavior_run_logs` returns what the method printed, never the log's
server path. As with data, a behavior handler's own failure keeps its message,
already stripped of server paths.

## Code

`src/serve/mcp/` holds the route (`mcp_route.ts`), the gate (`mcp_auth.ts`),
the tool list (`tools.ts`), the setting check (`mcp_setting.ts`) and the OAuth
authorization server (`oauth/`). Only that
folder imports the SDK, and it reaches serve's requests only through
`handleMessage` and `readHealthFor`
(`integration/mcp_boundary_rules_test.ts`).
