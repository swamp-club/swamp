---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-11-30 @ HEAD
---

# MCP

**Status:** Built for read-only tools, with serve tokens or OAuth sign-in.

A serve can answer MCP clients (Claude, ChatGPT, Gemini, Claude Code, Codex,
the MCP Inspector) at `/mcp`, over Streamable HTTP. A member connects as
themselves, with a serve token they already have, and sees only what their
grants let them read.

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

A token's client says how it was issued, not what presents it, so a CLI token
used over MCP still reads `direct:cli`. MCP shows in audit as the `mcp` ingress
on `auth.token.used`; a tool call's own audit event is the handler's, with the
token's client.

## Tools

| Tool | Serve request | Answers |
| --- | --- | --- |
| `health` | `/api/v1/health`'s read (`readHealthFor`) | The health snapshot narrowed to what the token may read |
| `workflow_search` | `workflow.search` | Readable workflows matching `query`, 50 by default, 200 at most |
| `workflow_get` | `workflow.get` | One readable workflow's definition |

Every tool is marked `readOnlyHint: true` and `openWorldHint: false`. The
workflow tools run their request in process through the same path as
`/api/v1/request` (`createCallerReplySocket` and `handleMessage`), so grants,
ceilings, audit and follower handling are the handlers' own. A refusal is a
tool error with serve's code and message. A server failure's message is
replaced with a generic one, and an exception in a tool never reaches the
client; both go to serve's log.

Every tool takes an optional `workspace`. Left out, it means this serve's own
workspace. A hosted workspace's serve also accepts its own name. Any other name
is a tool error; under a serve host it names `<host>/w/<name>/mcp`, and a bare
serve, which has no host, names no address. A root does not yet carry a call
on to another workspace, because each workspace mints and checks its own tokens
([serve workspaces](./serve-workspaces.md#sign-in)).

## Code

`src/serve/mcp/` holds the route (`mcp_route.ts`), the gate (`mcp_auth.ts`),
the tool list (`tools.ts`), the setting check (`mcp_setting.ts`) and the OAuth
authorization server (`oauth/`). Only that
folder imports the SDK, and it reaches serve's requests only through
`handleMessage` and `readHealthFor`
(`integration/mcp_boundary_rules_test.ts`).
