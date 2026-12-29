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
  type AuthMode,
  type Connection,
  createConnection,
  type SocketHandlers,
  type SocketLike,
  type Timers,
} from "../client/connection.ts";
import type { ProbeResult } from "../client/reconnect.ts";
import {
  type HttpReadOutcome,
  type HttpReadRequest,
  HttpReads,
} from "../client/http_request.ts";
import {
  RequestError,
  settleRequest,
  type WireFrame,
} from "../client/stream.ts";
import { endsRequest } from "../../../client/stream.ts";
import { randomId } from "../../../client/random_id.ts";

export interface AppSocket extends SocketLike {
  send(data: string): void;
}

export interface AppConnectionDeps extends Timers {
  createSocket(
    protocols: string[] | undefined,
    handlers: SocketHandlers,
  ): AppSocket;
  probe(token: string | null, signal: AbortSignal): Promise<ProbeResult>;
  fetchAuthInfo(signal: AbortSignal): Promise<AuthInfo | null>;
  readOverHttp(
    request: HttpReadRequest,
    signal: AbortSignal,
  ): Promise<HttpReadOutcome>;
  newId?(): string;
}

export interface AppConnectionAuth {
  readonly token: string | null;
  readonly authMode: AuthMode | null;
  readonly sessionReady: boolean;
}

/** What the dashboard's own connection would start with, or null to stay closed. */
export function appConnectionStart(
  auth: AppConnectionAuth,
): { token: string | null; authMode: AuthMode } | null {
  if (auth.authMode === "none") return { token: null, authMode: "none" };
  if (auth.sessionReady && auth.authMode !== null && auth.token !== null) {
    return { token: auth.token, authMode: auth.authMode };
  }
  return null;
}

/** How long a request an app sends before its socket opens waits for it. */
export const APP_REQUEST_HOLD_MS = 30_000;

/** Serve's per-socket request limit, so a flush never meets a refusal the app could not cause. */
export const APP_REQUEST_HOLD_LIMIT = 100;

interface HeldRequest {
  readonly timer: number;
  send(): void;
  fail(code: string, message: string): void;
}

const disconnected = (id: string): WireFrame => ({
  type: "error",
  id,
  error: { code: "disconnected", message: "WebSocket closed" },
});

/** Its own socket, so serve's per-socket limits bound this app alone. */
export class AppConnection {
  readonly #deps: AppConnectionDeps;
  readonly #connection: Connection;
  readonly #routes = new Map<string, (frame: WireFrame) => void>();
  readonly #httpReads = new HttpReads();
  readonly #onConnection: (connected: boolean) => void;
  /** In the order sent; flushed in that order when the socket opens. */
  readonly #held = new Map<string, HeldRequest>();
  #socket: AppSocket | null = null;
  #closed = false;
  #credentials: { token: string | null; authMode: AuthMode } | null = null;
  #everStarted = false;
  #waits = 0;

  constructor(
    deps: AppConnectionDeps,
    onConnection: (connected: boolean) => void,
  ) {
    this.#deps = deps;
    this.#onConnection = onConnection;
    this.#connection = createConnection<AppSocket>({
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
      createSocket: deps.createSocket,
      probe: deps.probe,
      fetchAuthAnswer: async (signal) => {
        const info = await deps.fetchAuthInfo(signal);
        return info === null ? null : { kind: "info", info };
      },
      onOpen: (socket) => {
        this.#socket = socket;
        this.#flush();
        this.#onConnection(true);
      },
      onMessage: (_socket, text) => this.#receive(text),
      onDisconnect: () => this.#lost(),
      // the dashboard's connection asks the viewer to sign in again, and its new session restarts this one
      onReauth: () => {},
      onAuthModeChanged: () => {},
    });
  }

  get connected(): boolean {
    return this.#socket !== null;
  }

  /** Connects, or reconnects with new credentials; null closes the socket. */
  start(options: { token: string | null; authMode: AuthMode } | null): void {
    if (this.#closed) return;
    const previous = this.#credentials;
    // cookie sessions all present an empty token, so a later session may be
    // another viewer: what was held for this one must never run as them
    if (options === null && this.#everStarted) {
      this.#failHeld("disconnected", "Signed out before swamp connected");
    } else if (
      options !== null && previous !== null &&
      (previous.token !== options.token ||
        previous.authMode !== options.authMode)
    ) {
      this.#failHeld(
        "disconnected",
        "Signed in again before swamp connected",
      );
    }
    this.#credentials = options;
    if (options === null) {
      this.#connection.stop();
      return;
    }
    this.#everStarted = true;
    this.#connection.start(options);
  }

  /** Sends a frame as is and hands back every frame addressed to its id. */
  sendFrame(frame: WireFrame, onFrame: (frame: WireFrame) => void): void {
    const socket = this.#socket;
    if (socket === null) {
      if (frame.type === "cancel") {
        this.#drop(frame.id);
        return;
      }
      this.#hold(
        frame.id,
        () => this.sendFrame(frame, onFrame),
        (code, message) =>
          onFrame({ type: "error", id: frame.id, error: { code, message } }),
      );
      return;
    }
    if (frame.type === "cancel") this.#routes.delete(frame.id);
    else this.#routes.set(frame.id, onFrame);
    socket.send(JSON.stringify(frame));
  }

  /** A read on serve's HTTP route, answered on this socket when serve says so. */
  async request(
    type: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.connected) await this.#untilOpen();
    const outcome = await this.#httpReads.run(
      this.connected,
      (signal) =>
        this.#deps.readOverHttp(
          {
            type,
            id: this.#newId(),
            ...(payload !== undefined && { payload }),
          },
          signal,
        ),
    );
    if (outcome.kind === "payload") return outcome.value;
    if (outcome.kind === "signed_out") throw new Error(outcome.message);
    return await this.#overSocket(type, payload);
  }

  close(): void {
    this.#closed = true;
    this.#failHeld("disconnected", "WebSocket closed");
    this.#connection.stop();
    this.#httpReads.abortAll();
    this.#routes.clear();
  }

  /** Before the first session, or while one connects; a signed-out viewer's requests are refused. */
  #mayHold(): boolean {
    return !this.#closed && (this.#credentials !== null || !this.#everStarted);
  }

  #hold(
    key: string,
    send: () => void,
    fail: (code: string, message: string) => void,
  ): void {
    if (!this.#mayHold()) {
      fail("disconnected", "Not connected");
      return;
    }
    if (this.#held.size >= APP_REQUEST_HOLD_LIMIT) {
      fail(
        "too_many_requests",
        `Too many requests waiting for swamp to connect (limit: ${APP_REQUEST_HOLD_LIMIT})`,
      );
      return;
    }
    const timer = this.#deps.setTimer(() => {
      if (this.#held.get(key)?.timer !== timer) return;
      this.#held.delete(key);
      fail(
        "disconnected",
        `Not connected: swamp did not connect within ${
          APP_REQUEST_HOLD_MS / 1000
        } s`,
      );
    }, APP_REQUEST_HOLD_MS);
    this.#held.set(key, { timer, send, fail });
  }

  #untilOpen(): Promise<void> {
    return new Promise((resolve, reject) =>
      this.#hold(
        `http:${++this.#waits}`,
        resolve,
        (_code, message) => reject(new Error(message)),
      )
    );
  }

  #drop(key: string): void {
    const held = this.#held.get(key);
    if (held === undefined) return;
    this.#deps.clearTimer(held.timer);
    this.#held.delete(key);
  }

  #flush(): void {
    const held = [...this.#held.values()];
    this.#held.clear();
    for (const request of held) {
      this.#deps.clearTimer(request.timer);
      request.send();
    }
  }

  #failHeld(code: string, message: string): void {
    const held = [...this.#held.values()];
    this.#held.clear();
    for (const request of held) {
      this.#deps.clearTimer(request.timer);
      request.fail(code, message);
    }
  }

  #newId(): string {
    return this.#deps.newId?.() ?? randomId();
  }

  #overSocket(
    type: string,
    payload: Record<string, unknown> | undefined,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.sendFrame(
        {
          type,
          id: this.#newId(),
          ...(payload !== undefined && { payload }),
        },
        (frame) => {
          const outcome = settleRequest(frame);
          if (outcome.kind === "ignore") return;
          if (outcome.kind === "reject") {
            reject(
              new RequestError(outcome.message, outcome.code, outcome.details),
            );
            return;
          }
          resolve(outcome.value);
        },
      );
    });
  }

  #receive(text: string): void {
    let frame: WireFrame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof frame !== "object" || frame === null) return;
    const route = this.#routes.get(frame.id);
    if (route === undefined) return;
    if (endsRequest(frame)) this.#routes.delete(frame.id);
    route(frame);
  }

  /** The socket went: every request on it ends, as the dashboard's do. */
  #lost(): void {
    // an attempt that never opened reports a close too; telling the broker
    // would fail requests still held here, which would then run unseen
    const wasOpen = this.#socket !== null;
    this.#socket = null;
    this.#httpReads.abortAll();
    const routes = [...this.#routes];
    this.#routes.clear();
    for (const [id, route] of routes) route(disconnected(id));
    if (wasOpen && !this.#closed) this.#onConnection(false);
  }
}
