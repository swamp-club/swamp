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

/** A frame from serve, addressed to one request by its id. */
export interface WireFrame {
  type: string;
  id: string;
  payload?: unknown;
  error?: { code: string; message: string; details?: unknown };
  event?: unknown;
}

/** What a pending request does with a frame addressed to it. */
export type FrameOutcome =
  | { kind: "ignore" }
  | { kind: "resolve"; value: unknown; detach: boolean }
  | { kind: "reject"; message: string; code: string; details?: unknown };

function rejectFrom(
  error: NonNullable<WireFrame["error"]>,
): FrameOutcome {
  return {
    kind: "reject",
    message: error.message,
    code: error.code,
    ...(error.details !== undefined && { details: error.details }),
  };
}

/**
 * Settles a plain request: it resolves on the frame that carries a payload.
 */
export function settleRequest(frame: WireFrame): FrameOutcome {
  if (frame.type === "error" && frame.error) {
    return rejectFrom(frame.error);
  }
  if (frame.payload !== undefined) {
    return { kind: "resolve", value: frame.payload, detach: false };
  }
  return { kind: "ignore" };
}

/**
 * Settles a detached request, such as `workflow.resume`, whose run serve
 * drives itself. Its frames are `event`s ending in `done`; none carries a
 * payload. It resolves on the first event, which means the run has started,
 * and the caller then detaches. It resolves on `done` with nothing left to
 * detach from.
 */
export function settleDetached(frame: WireFrame): FrameOutcome {
  if (frame.type === "error" && frame.error) {
    return rejectFrom(frame.error);
  }
  if (frame.type === "event") {
    return { kind: "resolve", value: undefined, detach: true };
  }
  if (frame.type === "done") {
    return { kind: "resolve", value: undefined, detach: false };
  }
  return { kind: "ignore" };
}

/**
 * The frame that stops a client following a request without stopping the
 * run. Serve treats a `cancel` whose id is a live request as a detach, but a
 * `cancel` whose id is a run id cancels that run, so this only ever carries
 * the request id.
 */
export function detachFrame(requestId: string): { type: "cancel"; id: string } {
  return { type: "cancel", id: requestId };
}

/**
 * A rejected request, keeping serve's error code and the machine-readable
 * reason and entity type serve attaches to data and history errors, so a
 * view can tell an expired version from a missing model or a denial.
 */
export class RequestError extends Error {
  readonly code: string;
  readonly reason?: string;
  readonly entityType?: string;
  /** On a not_found: items before this ISO time were reaped by retention. */
  readonly reapedBefore?: string;

  constructor(message: string, code: string, details?: unknown) {
    super(message);
    this.name = "RequestError";
    this.code = code;
    if (details !== null && typeof details === "object") {
      const { reason, entityType, reapedBefore } = details as Record<
        string,
        unknown
      >;
      if (typeof reason === "string") this.reason = reason;
      if (typeof entityType === "string") this.entityType = entityType;
      if (typeof reapedBefore === "string") this.reapedBefore = reapedBefore;
    }
  }
}

/** The structured parts of a failed request a view branches on. */
export interface RequestErrorInfo {
  code: string;
  reason?: string;
  entityType?: string;
  reapedBefore?: string;
}

/** Reads the structured parts of an error thrown by a request. */
export function requestErrorInfo(error: unknown): RequestErrorInfo | null {
  if (!(error instanceof RequestError)) return null;
  return {
    code: error.code,
    ...(error.reason !== undefined && { reason: error.reason }),
    ...(error.entityType !== undefined && { entityType: error.entityType }),
    ...(error.reapedBefore !== undefined &&
      { reapedBefore: error.reapedBefore }),
  };
}

/** What a follow does with a frame addressed to it. */
export type FollowOutcome =
  | { kind: "ignore" }
  | { kind: "next"; value: unknown }
  | { kind: "end"; message: string; code: string; details?: unknown };

/**
 * Settles a follow, such as `workspace.log` with `follow`: every frame that
 * carries a payload is the next reply, and an error ends it.
 */
export function settleFollow(frame: WireFrame): FollowOutcome {
  if (frame.type === "error" && frame.error) {
    return {
      kind: "end",
      message: frame.error.message,
      code: frame.error.code,
      ...(frame.error.details !== undefined &&
        { details: frame.error.details }),
    };
  }
  if (frame.payload !== undefined) {
    return { kind: "next", value: frame.payload };
  }
  return { kind: "ignore" };
}

export interface FollowHandlers {
  onReply: (payload: unknown) => void;
  /** called once, with a RequestError, or a plain Error when the socket closed */
  onEnd: (error: Error) => void;
}

/** The follows open on one socket, by request id. */
export interface FollowTable {
  /**
   * Sends the request and holds the follow, returning its stop. A send the
   * socket refuses or that throws ends the follow at once.
   */
  open: (
    request: { type: string; id: string; payload: Record<string, unknown> },
    handlers: FollowHandlers,
  ) => () => void;
  /** false when the frame is for no follow this table holds */
  dispatch: (frame: WireFrame) => boolean;
  /** ends every follow, as when the socket closed */
  closeAll: () => void;
}

export const FOLLOW_CLOSED_MESSAGE = "WebSocket closed";
export const FOLLOW_NOT_CONNECTED_MESSAGE = "Not connected";

/** send returns false when the socket is not open */
export function createFollowTable(
  send: (frame: { type: string; id: string; payload?: unknown }) => boolean,
): FollowTable {
  const follows = new Map<string, FollowHandlers>();
  const stop = (id: string) => {
    // a follow serve ended is no longer live there, so it gets no cancel
    if (!follows.delete(id)) return;
    send(detachFrame(id));
  };
  return {
    open(request, handlers) {
      let sent: boolean;
      try {
        sent = send(request);
      } catch {
        sent = false;
      }
      if (!sent) {
        handlers.onEnd(new Error(FOLLOW_NOT_CONNECTED_MESSAGE));
        return () => {};
      }
      follows.set(request.id, handlers);
      return () => stop(request.id);
    },
    dispatch(frame) {
      const handlers = follows.get(frame.id);
      if (handlers === undefined) return false;
      const outcome = settleFollow(frame);
      if (outcome.kind === "next") handlers.onReply(outcome.value);
      else if (outcome.kind === "end") {
        follows.delete(frame.id);
        handlers.onEnd(
          new RequestError(outcome.message, outcome.code, outcome.details),
        );
      }
      return true;
    },
    closeAll() {
      const ended = [...follows.values()];
      follows.clear();
      for (const handlers of ended) {
        handlers.onEnd(new Error(FOLLOW_CLOSED_MESSAGE));
      }
    },
  };
}
