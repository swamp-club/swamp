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

import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { handleMessage } from "./connection.ts";
import { type ConnectionContext, markDispatched } from "./handlers/shared.ts";
import {
  actionReplyForEnd,
  actionReplyForFrame,
  DETACHED_ACTION_TYPES,
} from "./http_action_reply.ts";
import { parseActionRequest } from "./http_action_request.ts";
import { ACTION_DEADLINE_MS } from "./http_action_route.ts";
import type { HttpCaller } from "./http_caller_auth.ts";
import { createCallerReplySocket } from "./http_request_route.ts";
import { HTTP_ACTION_TYPES, type ServerRequest } from "./protocol.ts";

const logger = getSwampLogger(["serve", "dispatch"]);

export type ServerRequestType = ServerRequest["type"];

export const SERVER_FAILURE_TEXT =
  "The server could not answer; its log has the cause.";

export type ServeReply =
  | { readonly ok: true; readonly payload: unknown }
  | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };

export interface ServeRequestDeps {
  readonly ctx: ConnectionContext;
  readonly dispatch?: typeof handleMessage;
  readonly deadlineMs?: number;
}

export interface ServeRequestCall {
  readonly sourceIp: string;
  readonly signal: AbortSignal;
  /** a write carries on past a disconnect or the deadline; a read is dropped */
  readonly writes: boolean;
  /** false to be answered as the socket would, even for a type the action route reshapes */
  readonly asAction?: boolean;
  /** absent, a failure is logged as this module's */
  readonly logFailure?: (type: ServerRequestType, error: string) => void;
  /** the agent runtime names its agent here, before anything is decided */
  readonly prepare?: (socket: WebSocket) => void;
}

export async function withDeadline<T>(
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
  type: ServerRequestType,
  payload: Record<string, unknown>,
  asAction: boolean,
): { id: string; text: string } | ServeReply {
  if (asAction) {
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
  type: ServerRequestType,
  id: string,
  frame: Frame,
  asAction: boolean,
): ServeReply | undefined {
  if (frame.id !== id) return undefined;
  if (asAction) {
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
const DETACHED_TYPES: ReadonlySet<string> = new Set([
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

/** one request through the socket's own path, so its checks and audit are the handlers' */
export async function dispatchServeRequest(
  deps: ServeRequestDeps,
  call: ServeRequestCall,
  caller: HttpCaller,
  type: ServerRequestType,
  payload: Record<string, unknown>,
): Promise<ServeReply> {
  const asAction = call.asAction !== false && HTTP_ACTION_TYPES.has(type);
  const request = requestFrame(type, payload, asAction);
  if ("ok" in request) return request;
  const detached = DETACHED_TYPES.has(type);
  if (detached && !deps.ctx.activeRunRegistry) {
    return {
      ok: false,
      code: "runs_unavailable",
      message: "This server can't keep a run going after the request ends",
    };
  }
  const { reply, socket, activeRequests } = createCallerReplySocket(
    caller,
    call.sourceIp,
  );
  markDispatched(socket);
  call.prepare?.(socket);
  let settle!: (answer: ServeReply) => void;
  const answer = new Promise<ServeReply>((resolve) => {
    settle = resolve;
  });
  reply.onFrame = (text) => {
    const settled = settledBy(
      type,
      request.id,
      JSON.parse(text) as Frame,
      asAction,
    );
    if (settled === undefined) return;
    settle(settled);
    // a detached run carries on: closing only stops listening, as --detach does
    if (detached) queueMicrotask(() => reply.close());
  };
  // a write carries on past a disconnect, as on the action route
  const abandon = () => reply.close(1001, "client disconnected");
  if (!call.writes) {
    call.signal.addEventListener("abort", abandon, { once: true });
  }
  // never awaited: its finally always settles the answer, and the deadline bounds the wait
  void (async () =>
    await (deps.dispatch ?? handleMessage)(
      socket,
      deps.ctx,
      activeRequests,
      new MessageEvent("message", { data: request.text }),
      caller.access.principal,
    ))().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (call.logFailure) call.logFailure(type, message);
      else {
        logger.error("Request {type} failed: {error}", {
          type,
          error: message,
        });
      }
    }).finally(() => {
      settle(
        asAction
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
  if (!call.writes) reply.close(1001, "deadline");
  return {
    ok: false,
    code: "still_working",
    message: call.writes
      ? "The action may have taken effect; read its status before retrying"
      : "The read took too long; try again",
  };
}
