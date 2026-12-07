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
import {
  actionReplyForEnd,
  actionReplyForFrame,
  DETACHED_ACTION_TYPES,
} from "../http_action_reply.ts";
import { parseActionRequest } from "../http_action_request.ts";
import { ACTION_DEADLINE_MS } from "../http_action_route.ts";
import { followerHttpForward } from "../follower_requests.ts";
import type { ServerTokenAuthResult } from "../token_auth.ts";
import { HTTP_ACTION_TYPES, MCP_PATH } from "../protocol.ts";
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
      dispatchServeRequest(deps, call, caller, type, payload),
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

async function withDeadline<T>(
  work: Promise<T>,
  deadlineMs: number,
): Promise<T | "deadline"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface Frame {
  readonly type?: string;
  readonly id?: string;
  readonly payload?: unknown;
  readonly error?: { code?: string; message?: string; details?: unknown };
  readonly event?: Record<string, unknown>;
}

/** the request's id and text, built by the action route's rules where it has them */
function requestFrame(
  type: McpRequestType,
  payload: Record<string, unknown>,
): { id: string; text: string } | ServeReply {
  if (HTTP_ACTION_TYPES.has(type)) {
    const parsed = parseActionRequest({ type, payload }, { anonymous: false });
    if (!parsed.ok) {
      return {
        ok: false,
        code: "invalid_request",
        message: parsed.reason === "invalid_request"
          ? parsed.message
          : "Invalid request",
      };
    }
    return { id: parsed.requestId, text: parsed.frame };
  }
  const id = crypto.randomUUID();
  return { id, text: JSON.stringify({ type, id, payload }) };
}

/** an action type answers as the action route would; any other, with its reply */
function settledBy(
  type: McpRequestType,
  id: string,
  frame: Frame,
): ServeReply | undefined {
  if (frame.id !== id) return undefined;
  if (HTTP_ACTION_TYPES.has(type)) {
    const reply = actionReplyForFrame(
      type,
      frame as Parameters<typeof actionReplyForFrame>[1],
      id,
    );
    return reply === undefined ? undefined : fromActionReply(reply);
  }
  if (frame.type === "error") {
    return {
      ok: false,
      code: frame.error?.code ?? "internal_error",
      message: frame.error?.message ?? "",
    };
  }
  if (type === "model.method.run") {
    // the run is registered and carries on; its id is all a caller needs
    const event = frame.type === "event" ? frame.event : undefined;
    return event?.kind === "run.accepted" && typeof event.runId === "string"
      ? { ok: true, payload: { runId: event.runId } }
      : undefined;
  }
  return frame.type === type ? { ok: true, payload: frame.payload } : undefined;
}

/** answered once the run starts, which carries on after the call */
const MCP_DETACHED_TYPES: ReadonlySet<string> = new Set([
  ...DETACHED_ACTION_TYPES,
  "model.method.run",
]);

function fromActionReply(
  reply: ReturnType<typeof actionReplyForEnd>,
): ServeReply {
  const body = reply.body;
  if (reply.status < 300) {
    return { ok: true, payload: body.data };
  }
  return {
    ok: false,
    code: String(body.code ?? "action_failed"),
    message: String(body.message ?? ""),
    details: body,
  };
}

async function dispatchServeRequest(
  deps: McpRouteDeps,
  call: McpCall,
  caller: HttpCaller,
  type: McpRequestType,
  payload: Record<string, unknown>,
): Promise<ServeReply> {
  const request = requestFrame(type, payload);
  if ("ok" in request) return request;
  const detached = MCP_DETACHED_TYPES.has(type);
  if (detached && !deps.ctx.activeRunRegistry) {
    return {
      ok: false,
      code: "runs_unavailable",
      message: "This server can't keep a run going after the request ends",
    };
  }
  const writes = (MCP_WRITE_REQUEST_TYPES as readonly string[]).includes(type);
  const { reply, socket, activeRequests } = createCallerReplySocket(
    caller,
    call.sourceIp,
  );
  let settle!: (answer: ServeReply) => void;
  const answer = new Promise<ServeReply>((resolve) => {
    settle = resolve;
  });
  reply.onFrame = (text) => {
    const settled = settledBy(type, request.id, JSON.parse(text) as Frame);
    if (settled === undefined) return;
    settle(settled);
    // a detached run carries on: closing only stops listening, as --detach does
    if (detached) queueMicrotask(() => reply.close());
  };
  // a write carries on past a disconnect, as on the action route
  const abandon = () => reply.close(1001, "client disconnected");
  if (!writes) call.signal.addEventListener("abort", abandon, { once: true });
  // never awaited: its finally always settles the answer, and the deadline bounds the wait
  void (async () =>
    await (deps.dispatch ?? handleMessage)(
      socket,
      deps.ctx,
      activeRequests,
      new MessageEvent("message", { data: request.text }),
      caller.access.principal,
    ))().catch((error: unknown) => {
      logger.error("MCP request {type} failed: {error}", {
        type,
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      settle(
        HTTP_ACTION_TYPES.has(type)
          ? fromActionReply(actionReplyForEnd(request.id))
          : { ok: false, code: "internal_error", message: SERVER_FAILURE_TEXT },
      );
      call.signal.removeEventListener("abort", abandon);
      reply.close();
    });
  const settled = await withDeadline(
    answer,
    deps.deadlineMs ?? ACTION_DEADLINE_MS,
  );
  if (settled !== "deadline") return settled;
  // a read has no effect worth finishing; a write's work carries on
  if (!writes) reply.close(1001, "deadline");
  return {
    ok: false,
    code: "still_working",
    message: writes
      ? "The action may have taken effect; read its status before retrying"
      : "The read took too long; try again",
  };
}
