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
import { handleMessage } from "../connection.ts";
import type { ConnectionContext } from "../handlers/shared.ts";
import {
  authenticateHttpCaller,
  type HttpCaller,
} from "../http_caller_auth.ts";
import { createCallerReplySocket } from "../http_request_route.ts";
import type { ServerTokenAuthResult } from "../token_auth.ts";
import { MCP_PATH } from "../protocol.ts";
import {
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
  MCP_TOOLS,
  type McpRequestType,
  type McpToolDeps,
  type ServeReply,
  toolError,
} from "./tools.ts";

const logger = getSwampLogger(["serve", "mcp"]);

export { MCP_PATH };

const MAX_MCP_BODY_BYTES = 1024 * 1024;

const SERVER_FAILURE_TEXT =
  "The server could not answer; its log has the cause.";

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
}

export interface McpRoute {
  handle(req: Request, sourceIp: string): Promise<Response>;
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
      { capabilities: { tools: { listChanged: false } } },
    );
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: true, openWorldHint: false },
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
      dispatchServeRequest(deps, call, caller, type, payload),
    health: (caller) => deps.readHealth(mcpReadPrincipal(caller)),
    ...(deps.workspace !== undefined && { workspace: deps.workspace }),
    ...(deps.hostAddress !== undefined && { hostAddress: deps.hostAddress }),
  });

  return {
    async handle(req, sourceIp) {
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
      const base = deps.oauthBase?.(req) ?? null;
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

async function dispatchServeRequest(
  deps: McpRouteDeps,
  call: McpCall,
  caller: HttpCaller,
  type: McpRequestType,
  payload: Record<string, unknown>,
): Promise<ServeReply> {
  const { reply, socket, activeRequests } = createCallerReplySocket(
    caller,
    call.sourceIp,
  );
  const id = crypto.randomUUID();
  let answer: ServeReply | undefined;
  reply.onFrame = (text) => {
    const frame = JSON.parse(text) as {
      type?: string;
      id?: string;
      payload?: unknown;
      error?: { code?: string; message?: string };
    };
    if (answer !== undefined || frame.id !== id) return;
    if (frame.type === "error") {
      answer = {
        ok: false,
        code: frame.error?.code ?? "internal_error",
        message: frame.error?.message ?? "",
      };
    } else if (frame.type === type) {
      answer = { ok: true, payload: frame.payload };
    }
  };
  const abandon = () => reply.close(1001, "client disconnected");
  call.signal.addEventListener("abort", abandon, { once: true });
  try {
    await (deps.dispatch ?? handleMessage)(
      socket,
      deps.ctx,
      activeRequests,
      new MessageEvent("message", {
        data: JSON.stringify({ type, id, payload }),
      }),
      caller.access.principal,
    );
  } finally {
    call.signal.removeEventListener("abort", abandon);
    reply.close();
  }
  return answer ??
    { ok: false, code: "internal_error", message: SERVER_FAILURE_TEXT };
}
