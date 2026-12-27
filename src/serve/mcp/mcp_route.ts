// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import {
  type AuthInfo,
  createMcpHandler,
  McpServer,
} from "@modelcontextprotocol/server";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import type { handleMessage } from "../connection.ts";
import type { ConnectionContext } from "../handlers/shared.ts";
import {
  authenticateHttpCaller,
  type HttpCaller,
} from "../http_caller_auth.ts";
import { followerHttpForward } from "../follower_requests.ts";
import type { ServerTokenAuthResult } from "../token_auth.ts";
import { MCP_PATH } from "../protocol.ts";
import {
  dispatchServeRequest,
  SERVER_FAILURE_TEXT,
  withDeadline,
} from "../request_dispatch.ts";
import { readBodyWithLimit } from "../webhook.ts";
import {
  forwardedServeBase,
  OAUTH_ISSUER_HEADER,
  resourceMetadataChallenge,
  type ServeBase,
} from "./oauth/oauth_metadata.ts";
import {
  mcpCallerRefusal,
  type McpOriginPolicy,
  mcpOriginRefusal,
  type McpReadPrincipal,
  mcpReadPrincipal,
  withMcpChallenge,
} from "./mcp_auth.ts";
import {
  MCP_INSTRUCTIONS,
  MCP_TOOLS,
  MCP_WRITE_REQUEST_TYPES,
  type McpToolDeps,
  toolError,
} from "./tools.ts";

const logger = getSwampLogger(["serve", "mcp"]);

export { MCP_PATH };

const MAX_MCP_BODY_BYTES = 1024 * 1024;

/** a forwarded write waits this long for this node's copy to hold its effect */
const FORWARDED_BARRIER_MS = 2_000;

const WRITE_TOOLS: ReadonlySet<string> = new Set(
  MCP_TOOLS.filter((tool) => !tool.annotations.readOnlyHint).map((tool) =>
    tool.name
  ),
);

export interface McpRouteDeps {
  readonly ctx: ConnectionContext;
  /** read per request, so a reload turns /mcp on and off */
  readonly enabled: () => boolean;
  readonly authenticate: (
    token: string,
    sourceIp: string,
    audience?: string,
  ) => Promise<ServerTokenAuthResult>;
  /** this request's OAuth issuer and resource, or null when sign-in is not offered */
  readonly oauthBase?: (req: Request) => ServeBase | null;
  /** read per request, since a reload can change the trusted hosts */
  readonly origin: () => McpOriginPolicy;
  readonly readHealth: (principal: McpReadPrincipal) => Promise<unknown>;
  readonly workspace?: string;
  readonly hostAddress?: string;
  readonly now?: () => number;
  /** handleMessage unless a test stands in for the request path */
  readonly dispatch?: typeof handleMessage;
  /** ACTION_DEADLINE_MS unless a test shortens it */
  readonly deadlineMs?: number;
}

export interface McpRoute {
  handle(
    req: Request,
    sourceIp: string,
    context?: { readonly fromTeamPeer?: boolean },
  ): Promise<Response>;
}

interface McpCall {
  readonly caller: HttpCaller;
  readonly sourceIp: string;
  readonly signal: AbortSignal;
}

export function createMcpRoute(deps: McpRouteDeps): McpRoute {
  // keyed by the AuthInfo object each request hands the SDK, so a caller is
  // only ever read back by the request that authenticated it
  const calls = new WeakMap<AuthInfo, McpCall>();
  const tools = [...MCP_TOOLS].sort((a, b) => a.name.localeCompare(b.name));

  const handler = createMcpHandler((request) => {
    const call = request.authInfo === undefined
      ? undefined
      : calls.get(request.authInfo);
    const server = new McpServer(
      { name: "swamp", version: VERSION },
      {
        capabilities: { tools: { listChanged: false } },
        instructions: MCP_INSTRUCTIONS,
      },
    );
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { ...tool.annotations },
        },
        async (args: Record<string, unknown>) => {
          if (call === undefined) return toolError(SERVER_FAILURE_TEXT);
          try {
            return await tool.run(args, call.caller, toolDeps(call));
          } catch (error) {
            logger.error("MCP tool {tool} failed: {error}", {
              tool: tool.name,
              error: error instanceof Error ? error.message : String(error),
            });
            return toolError(SERVER_FAILURE_TEXT);
          }
        },
      );
    }
    return server;
  }, {
    legacy: "stateless",
    maxRequestBodySize: MAX_MCP_BODY_BYTES,
    onerror: (error) =>
      logger.debug("MCP request refused: {error}", { error: error.message }),
  });

  const toolDeps = (call: McpCall): McpToolDeps => ({
    dispatch: (caller, type, payload) =>
      dispatchServeRequest(
        deps,
        {
          sourceIp: call.sourceIp,
          signal: call.signal,
          writes: (MCP_WRITE_REQUEST_TYPES as readonly string[]).includes(type),
        },
        caller,
        type,
        payload,
      ),
    health: (caller) => deps.readHealth(mcpReadPrincipal(caller)),
    ...(deps.workspace !== undefined && { workspace: deps.workspace }),
    ...(deps.hostAddress !== undefined && { hostAddress: deps.hostAddress }),
  });

  return {
    async handle(req, sourceIp, context = {}) {
      if (!deps.enabled() || deps.ctx.authConfig.mode === "none") {
        return Response.json(
          { code: "not_found", message: "Not found" },
          { status: 404 },
        );
      }
      const forbidden = mcpOriginRefusal(req, deps.origin());
      if (forbidden !== null) {
        logger.warn("MCP request refused: {reason} from {ip}", {
          reason: forbidden.reason,
          ip: sourceIp,
        });
        return forbidden.response;
      }
      const base =
        (context.fromTeamPeer === true ? forwardedServeBase(req) : null) ??
          deps.oauthBase?.(req) ?? null;
      const caller = await authenticateHttpCaller(req, sourceIp, {
        authMode: deps.ctx.authConfig.mode,
        authenticate: (token, ip) =>
          deps.authenticate(token, ip, base?.resource),
        now: deps.now,
        authorizes: () => deps.ctx.admission?.authorizes() !== false,
        notReadyCause: () => deps.ctx.admission?.notReadyCause() ?? "starting",
        limitPrincipalRate: true,
      });
      if (caller instanceof Response) {
        return withMcpChallenge(
          caller,
          base === null ? undefined : resourceMetadataChallenge(base),
        );
      }
      const notPerson = mcpCallerRefusal(caller);
      if (notPerson !== null) return notPerson;
      // only a caller this node authenticated reaches the leader through it
      const forwarded = await forwardWriteToLeader(deps, req, base, sourceIp);
      if (forwarded instanceof Response) return forwarded;
      req = forwarded;

      const authInfo: AuthInfo = {
        token: "",
        clientId: caller.access.client ?? "",
        scopes: [],
      };
      calls.set(authInfo, { caller, sourceIp, signal: req.signal });
      return await handler.fetch(req, { authInfo });
    },
  };
}

async function forwardWriteToLeader(
  deps: McpRouteDeps,
  req: Request,
  base: ServeBase | null,
  sourceIp: string,
): Promise<Request | Response> {
  const { ctx } = deps;
  // with no leader to reach, the local path refuses the write
  if (
    ctx.followerGate?.role !== "follower" || ctx.leaderLink === undefined ||
    req.method !== "POST"
  ) {
    return req;
  }
  const read = await readBodyWithLimit(req, MAX_MCP_BODY_BYTES);
  const bytes = read === null ? null : new Uint8Array(read);
  // an oversized body is replaced by one just over the limit, for the SDK's 413
  const replay = new Request(req, {
    body: bytes ?? new Uint8Array(MAX_MCP_BODY_BYTES + 1),
  });
  const tool = bytes === null ? undefined : writeToolCalled(bytes);
  if (tool === undefined) return replay;
  const headers = new Headers(req.headers);
  // the leader trusts this header on a team forward, so a caller's own never goes on
  headers.delete(OAUTH_ISSUER_HEADER);
  // this node checked the Origin against its own policy; the leader's differs
  headers.delete("origin");
  if (base !== null) headers.set(OAUTH_ISSUER_HEADER, base.issuer);
  const forwarding = followerHttpForward(
    // any write type: only that a follower does not answer it matters here
    MCP_WRITE_REQUEST_TYPES[0],
    new Request(req.url, { method: "POST", headers, body: bytes }),
    { followerGate: ctx.followerGate, leaderLink: ctx.leaderLink },
    { clientIp: sourceIp, body: bytes!, nameLeader: false },
  );
  if (forwarding === undefined) return replay;
  const response = await forwarding;
  if (!response.ok || !ctx.feedBarrier) return response;
  // an SSE reply starts before the tool runs, so the barrier waits for its end
  const body = await response.arrayBuffer();
  // a JSON-RPC 200 may carry a refusal, so no write waits on it unbounded
  await withDeadline(ctx.feedBarrier().catch(() => {}), FORWARDED_BARRIER_MS);
  return new Response(body, {
    status: response.status,
    headers: response.headers,
  });
}

function writeToolCalled(bytes: Uint8Array): string | undefined {
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (message === null || typeof message !== "object") return undefined;
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (
    method !== "tools/call" || params === null || typeof params !== "object"
  ) {
    return undefined;
  }
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" && WRITE_TOOLS.has(name) ? name : undefined;
}
