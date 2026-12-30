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

/**
 * the watch is only a wake-up: each frame with commits runs the checkout's own
 * catch-up, so filtering, base loads and gap handling stay in one place; a
 * dropped socket reopens with backoff
 */

import { maxOf } from "../../domain/array_extrema.ts";
import {
  type ConnectionLiveness,
  type ConnectionLivenessOptions,
  type LivenessTimers,
  watchConnection,
} from "../http/connection_liveness.ts";
import { getSwampLogger } from "../logging/logger.ts";
import type { ServeUpstreamTarget } from "../../domain/datastore_v3/serve_upstream.ts";

const logger = getSwampLogger(["datastore", "v3", "serve-feed"]);

const MAX_BACKOFF_MS = 30_000;
/** a catch-up still writing when the command ends is left to the next one */
const STOP_WAIT_MS = 500;

/** a watch never keeps its command alive */
const unreferencedTimers: LivenessTimers = {
  setTimer: (fn, ms) => {
    const timer = Number(setTimeout(fn, ms));
    Deno.unrefTimer(timer);
    return timer;
  },
  clearTimer: (timer) => clearTimeout(timer),
};

export interface ServeFeedWatch {
  stop(): Promise<void>;
}

export interface ServeFeedWatchOptions {
  readonly target: Pick<
    ServeUpstreamTarget,
    "serverUrl" | "token" | "caCerts" | "extraHeaders"
  >;
  /**
   * Runs the checkout's catch-up; called again only once it settled. Stopping
   * the watch aborts `signal`, so a command's exit never waits on it.
   */
  catchUp(signal: AbortSignal): Promise<unknown>;
  readonly appliedCursor?: () => number;
  readonly sentHere?: (txnId: string) => boolean;
  readonly catchUpLocally?: (signal: AbortSignal) => Promise<unknown>;
  /**
   * a serve catch-up waits for it, then runs only if the copy is still short
   * of the cursor that asked for it: the command's own catch-up is under way
   */
  readonly ready?: (signal: AbortSignal) => Promise<void>;
  readonly openSocket?: (url: string, headers: Headers) => WebSocket;
  readonly stopWaitMs?: number;
  readonly liveness?: Pick<
    ConnectionLivenessOptions,
    "pingAfterMs" | "answerWithinMs"
  >;
}

export function watchServeFeed(options: ServeFeedWatchOptions): ServeFeedWatch {
  let stopped = false;
  let socket: WebSocket | undefined;
  let liveness: ConnectionLiveness | undefined;
  let backoff = 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<unknown> | undefined;
  let again: "serve" | "local" | undefined;
  const caCerts = options.target.caCerts;
  const httpClient = caCerts !== undefined && caCerts.length > 0
    ? Deno.createHttpClient({ caCerts: [...caCerts] })
    : undefined;

  const sentHere = (change: unknown): boolean => {
    if (options.sentHere === undefined) return false;
    const txnId = (change as { commit?: { txnId?: unknown } } | null)?.commit
      ?.txnId;
    return typeof txnId === "string" && options.sentHere(txnId);
  };

  const stopping = new AbortController();
  const serveCatchUp = async (wanted: number | undefined) => {
    if (options.ready !== undefined) {
      await options.ready(stopping.signal);
      if (
        wanted !== undefined && options.appliedCursor !== undefined &&
        options.appliedCursor() >= wanted
      ) {
        return;
      }
    }
    return await options.catchUp(stopping.signal);
  };
  // a serve catch-up includes the local one, so a pending one is never downgraded
  const catchUp = (kind: "serve" | "local" = "serve", wanted?: number) => {
    if (stopped) return;
    if (kind === "local" && options.catchUpLocally === undefined) return;
    if (running !== undefined) {
      if (again !== "serve") again = kind;
      return;
    }
    const run = kind === "serve"
      ? serveCatchUp(wanted)
      : options.catchUpLocally!(stopping.signal);
    running = run.catch((error) => {
      logger.debug`Catching up from serve's commit feed failed: ${error}`;
    }).finally(() => {
      running = undefined;
      const next = again;
      again = undefined;
      if (next !== undefined && !stopped) catchUp(next);
    });
  };

  const open = () => {
    if (stopped) return;
    const url = new URL(options.target.serverUrl);
    url.protocol = url.protocol === "https:" || url.protocol === "wss:"
      ? "wss:"
      : "ws:";
    const headers = new Headers(options.target.extraHeaders ?? {});
    if (options.target.token !== undefined) {
      headers.set("authorization", `Bearer ${options.target.token}`);
    }
    try {
      socket = options.openSocket !== undefined
        ? options.openSocket(url.toString(), headers)
        : new WebSocket(url, {
          headers,
          ...(httpClient !== undefined ? { client: httpClient } : {}),
        } as unknown as string[]);
    } catch (error) {
      logger.debug`Opening serve's commit feed failed: ${error}`;
      retry();
      return;
    }
    const current = socket;
    // a frame that arrived before close() is still dispatched, after the
    // command may have closed the state the handlers read
    current.onopen = () => {
      if (stopped) return;
      current.send(JSON.stringify({ type: "commits.head", id: "head" }));
      liveness = watchConnection({
        ...options.liveness,
        timers: unreferencedTimers,
        ping: () =>
          current.send(JSON.stringify({ type: "connection.ping", id: "ping" })),
        onSilent: () => {
          logger.debug`Serve's commit feed went silent, subscribing again`;
          // a dead path never answers the close, so its event is not waited for
          current.onmessage = null;
          current.onclose = null;
          current.close();
          closed();
        },
      });
    };
    const closed = () => {
      liveness?.stop();
      liveness = undefined;
      if (socket === current) socket = undefined;
      retry();
    };
    current.onmessage = (event) => {
      liveness?.received();
      if (stopped || typeof event.data !== "string") return;
      let frame: {
        type?: unknown;
        id?: unknown;
        payload?: { cursor?: unknown; changes?: unknown };
        error?: { code?: unknown; message?: unknown };
      };
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      if (frame.type === "commits.head" && frame.id === "head") {
        const cursor = frame.payload?.cursor;
        if (typeof cursor !== "number") return;
        current.send(JSON.stringify({
          type: "commits.subscribe",
          id: "feed",
          payload: { cursor },
        }));
        // Anything committed between the command's own catch-up and the
        // head just read is read now.
        if (
          options.appliedCursor === undefined ||
          cursor > options.appliedCursor()
        ) {
          catchUp("serve", cursor);
        }
        backoff = 1_000;
        return;
      }
      if (frame.id !== "feed") return;
      if (frame.type === "error") {
        logger.warn`Serve ended its commit feed (${
          String(frame.error?.code)
        }), subscribing again: ${String(frame.error?.message)}`;
        current.close(1000, "resubscribing");
        return;
      }
      const changes = frame.payload?.changes;
      if (!Array.isArray(changes) || changes.length === 0) return;
      // the copy holds this process's own commits already: only its read
      // model is brought up, without asking serve
      const wanted = maxOf(
        changes.map((change) =>
          typeof (change as { cursor?: unknown } | null)?.cursor === "number"
            ? (change as { cursor: number }).cursor
            : Number.POSITIVE_INFINITY
        ),
      );
      catchUp(
        changes.every((change) => sentHere(change)) ? "local" : "serve",
        wanted,
      );
    };
    current.onerror = () => {};
    current.onclose = closed;
  };

  const retry = () => {
    if (stopped) return;
    timer = setTimeout(open, backoff);
    Deno.unrefTimer(timer);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  };

  open();
  return {
    async stop() {
      stopped = true;
      stopping.abort();
      liveness?.stop();
      if (timer !== undefined) clearTimeout(timer);
      if (socket !== undefined) {
        socket.onopen = null;
        socket.onmessage = null;
      }
      if (socket !== undefined && socket.readyState <= WebSocket.OPEN) {
        try {
          socket.close(1000, "command finished");
        } catch {
          // Already closing.
        }
      }
      if (running !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const bound = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, options.stopWaitMs ?? STOP_WAIT_MS);
        });
        try {
          await Promise.race([running, bound]);
        } finally {
          clearTimeout(timer);
        }
      }
      httpClient?.close();
    },
  };
}
