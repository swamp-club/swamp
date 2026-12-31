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

import type { z } from "zod";
import { errorPaths, markErrorPaths, UserError } from "../domain/errors.ts";
import {
  extraHeadersFor,
  requestTimeoutMsFor,
} from "../infrastructure/profile/serve_settings.ts";
import { sanitizeFieldText } from "../domain/vaults/vault_config_fields.ts";
import { PromotionRefusedError } from "../libswamp/workspace/promotion_server.ts";
import {
  classifyConnectionError,
  createSocket,
  delay,
  describeServerClose,
  gunzipFrame,
  MalformedServerReplyError,
  READ_REQUEST_TYPES,
  readReplyFrame,
  RESTART_REFUSAL_CODES,
  RESTART_RETRY_BUDGET_MS,
  restartNotifier,
  restartRefusal,
  type RetryTiming,
  RetryWindow,
  ServerResponseError,
  toWebSocketUrl,
  withCompressionOptIn,
  withRetriedFor,
  writeRemoteIndicator,
} from "./remote_run.ts";

export const CONNECTION_LOST_CODE = "connection_lost";

const MAX_MESSAGE_LENGTH = 2_000;
const MAX_CODE_LENGTH = 100;

export interface PromotionSessionOptions extends RetryTiming {
  server: string;
  /** asked each time the session opens */
  resolveToken: () => Promise<string | undefined>;
  headers?: Record<string, string>;
  caCerts?: string[];
  createSocket?: (url: string, headers?: Record<string, string>) => WebSocket;
  timeoutMs?: number;
}

export interface PromotionRequest {
  type: string;
  payload?: unknown;
}

export function printableText(text: string): string {
  return sanitizeFieldText(text, MAX_MESSAGE_LENGTH);
}

/** the request may already have run, so this is not a refusal */
class InFlightError extends UserError {
  readonly inFlight = true;
}

function isInFlight(details: unknown): boolean {
  return typeof details === "object" && details !== null &&
    (details as { inFlight?: unknown }).inFlight === true;
}

function printableError(error: unknown): unknown {
  if (error instanceof ServerResponseError) {
    const code = sanitizeFieldText(error.code ?? "", MAX_CODE_LENGTH) ||
      "unknown";
    const message = `Server reported ${code}: ${
      printableText(error.serverMessage)
    }`;
    return isInFlight(error.details)
      ? new InFlightError(message, code)
      : new PromotionRefusedError(message, code);
  }
  if (!(error instanceof UserError)) return error;
  const message = printableText(error.message);
  return message === error.message
    ? error
    : markErrorPaths(new UserError(message, error.code), errorPaths(error));
}

function mayHaveLanded(requestType: string): string {
  return READ_REQUEST_TYPES.has(requestType)
    ? ""
    : " The request may have taken effect.";
}

function lostError(detail: string, requestType?: string): UserError {
  return new UserError(
    `The connection to the server was lost${detail}.${
      requestType === undefined ? "" : mayHaveLanded(requestType)
    }`,
    CONNECTION_LOST_CODE,
  );
}

interface Pending {
  readonly id: string;
  readonly type: string;
  readonly resolve: (payload: unknown) => void;
  readonly reject: (error: unknown) => void;
}

/** one open socket; a loss it did not ask for is reported once to onLost */
class Connection {
  #pending: Pending | undefined;
  #frames: Promise<void> = Promise.resolve();
  #closed = false;
  #lostDetail = "";

  private constructor(
    private readonly socket: WebSocket,
    private readonly server: string,
    private readonly onLost: (detail: string) => void,
  ) {}

  static async open(
    options: PromotionSessionOptions,
    onLost: (detail: string) => void,
  ): Promise<Connection> {
    const token = await options.resolveToken();
    const baseUrl = toWebSocketUrl(options.server);
    const headers: Record<string, string> = {
      ...(options.headers ?? extraHeadersFor(options.server)),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const url = withCompressionOptIn(baseUrl);
    const socket = options.createSocket
      ? options.createSocket(url, headers)
      : createSocket(url, headers, options.caCerts);
    socket.binaryType = "arraybuffer";
    const timeoutMs = options.timeoutMs ?? requestTimeoutMsFor(options.server);
    const connection = new Connection(socket, options.server, onLost);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failure = await new Promise<string | undefined>((resolve) => {
      timer = setTimeout(
        () =>
          resolve(
            `Timed out connecting to ${baseUrl} after ${timeoutMs}ms — is 'swamp serve' running?`,
          ),
        timeoutMs,
      );
      socket.onopen = () => resolve(undefined);
      socket.onerror = (event) =>
        resolve(
          `Could not connect to ${baseUrl}${
            event instanceof ErrorEvent && event.message
              ? `: ${event.message}`
              : ""
          }`,
        );
      socket.onclose = (event) =>
        resolve(
          `Could not connect to ${baseUrl}${describeServerClose(event)}`,
        );
    }).finally(() => clearTimeout(timer));
    if (failure !== undefined) {
      connection.close();
      throw new UserError(
        await classifyConnectionError(
          baseUrl,
          failure,
          headers,
          options.caCerts,
        ),
      );
    }
    connection.listen();
    return connection;
  }

  private listen(): void {
    this.socket.onmessage = (event) => {
      const data: unknown = event.data;
      if (typeof data !== "string" && !(data instanceof ArrayBuffer)) return;
      this.#frames = this.#frames
        .then(async () =>
          this.handle(typeof data === "string" ? data : await gunzipFrame(data))
        )
        .catch(() => this.lose(": a reply could not be decoded"));
    };
    this.socket.onerror = (event) =>
      this.loseAfterFrames(
        event instanceof ErrorEvent && event.message
          ? `: ${event.message}`
          : "",
      );
    this.socket.onclose = (event) =>
      this.loseAfterFrames(describeServerClose(event));
  }

  // a reply still decoding arrived before the close, so it is handled first
  private loseAfterFrames(detail: string): void {
    this.#frames = this.#frames.then(() => this.lose(detail));
  }

  private handle(text: string): void {
    const pending = this.#pending;
    if (pending === undefined) return;
    let frame: ReturnType<typeof readReplyFrame<unknown>>;
    try {
      frame = readReplyFrame<unknown>(text, pending.id, pending.type);
    } catch {
      return this.settle(
        pending,
        () => pending.reject(this.unreadable(pending)),
      );
    }
    if (frame.kind === "payload") {
      const { payload } = frame;
      this.settle(pending, () => pending.resolve(payload));
    } else if (frame.kind === "error") {
      const { error } = frame;
      const readable = typeof error.code === "string" &&
        typeof error.serverMessage === "string";
      this.settle(
        pending,
        () => pending.reject(readable ? error : this.unreadable(pending)),
      );
    }
  }

  private unreadable(pending: Pending): UserError {
    return new MalformedServerReplyError(this.server, pending.type, {
      code: "custom",
      message: "Unreadable refusal",
      path: ["error"],
      input: undefined,
    });
  }

  private settle(pending: Pending, outcome: () => void): void {
    if (this.#pending === pending) this.#pending = undefined;
    outcome();
  }

  private lose(detail: string, pendingError?: UserError): void {
    if (this.#closed) return;
    this.close();
    this.#lostDetail = detail;
    this.onLost(detail);
    const pending = this.#pending;
    if (pending === undefined) return;
    this.settle(
      pending,
      () => pending.reject(pendingError ?? lostError(detail, pending.type)),
    );
  }

  async exchange(
    request: PromotionRequest,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      // a close frame can still be behind a reply that is decoding
      await this.#frames;
      this.lose("");
      throw lostError(this.#lostDetail);
    }
    const id = crypto.randomUUID();
    const frame = JSON.stringify({ ...request, id });
    let timer: ReturnType<typeof setTimeout> | undefined;
    return await new Promise<unknown>((resolve, reject) => {
      this.#pending = { id, type: request.type, resolve, reject };
      timer = setTimeout(() => {
        this.lose(
          ": a request timed out",
          new UserError(
            `Request timed out after ${timeoutMs}ms — if the server needs more time, set SWAMP_SERVE_TIMEOUT_MS to a higher value.${
              mayHaveLanded(request.type)
            }`,
            CONNECTION_LOST_CODE,
          ),
        );
      }, timeoutMs);
      try {
        this.socket.send(frame);
      } catch {
        this.lose("");
      }
    }).finally(() => clearTimeout(timer));
  }

  close(): void {
    this.#closed = true;
    try {
      this.socket.close();
    } catch { /* already closed */ }
  }
}

/** one socket for many requests: serve burst-limits authenticated upgrades per address */
export class PromotionSession {
  #connection: Connection | undefined;
  #lost: string | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #indicated = false;

  constructor(private readonly options: PromotionSessionOptions) {}

  get server(): string {
    return this.options.server;
  }

  request(
    request: PromotionRequest,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    const sent = this.#tail.then(async () => {
      try {
        return await this.send(request, options);
      } catch (error) {
        throw printableError(error);
      }
    });
    this.#tail = sent.catch(() => {});
    return sent;
  }

  /** waits for requests already queued */
  async close(): Promise<void> {
    await this.#tail;
    this.drop();
  }

  private drop(): void {
    this.#connection?.close();
    this.#connection = undefined;
  }

  private async open(): Promise<Connection> {
    if (!this.#indicated) {
      this.#indicated = true;
      writeRemoteIndicator(this.options.server);
    }
    return await Connection.open(this.options, (detail) => {
      this.#lost = detail;
      this.#connection = undefined;
    });
  }

  private async send(
    request: PromotionRequest,
    { timeoutMs }: { timeoutMs?: number },
  ): Promise<unknown> {
    if (this.#lost !== undefined) throw lostError(this.#lost);
    const limit = timeoutMs ?? this.options.timeoutMs ??
      requestTimeoutMsFor(this.options.server);
    if (this.#connection !== undefined) {
      return await this.#connection.exchange(request, limit);
    }
    const window = new RetryWindow(
      this.options.restartRetryBudgetMs ?? RESTART_RETRY_BUDGET_MS,
      this.options,
    );
    const notify = restartNotifier(this.options);
    while (true) {
      this.#connection = await this.open();
      try {
        return await this.#connection.exchange(request, limit);
      } catch (error) {
        const refusal = READ_REQUEST_TYPES.has(request.type)
          ? restartRefusal(error, RESTART_REFUSAL_CODES)
          : undefined;
        if (refusal === undefined) throw error;
        this.drop();
        // a close right behind the refusal is of the socket given up here
        this.#lost = undefined;
        const wait = window.nextWait(refusal.retryAfterSeconds);
        if (wait === undefined) {
          throw withRetriedFor(error as UserError, window);
        }
        notify(this.options.server, refusal.reason, window.budgetMs);
        await (this.options.sleep ?? delay)(wait);
      }
    }
  }
}

export async function sendPromotionRequest<S extends z.ZodType>(
  session: PromotionSession,
  request: PromotionRequest,
  schema: S,
  options: { timeoutMs?: number } = {},
): Promise<z.output<S>> {
  const payload = await session.request(request, options);
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw printableError(
      new MalformedServerReplyError(
        session.server,
        request.type,
        parsed.error.issues[0],
      ),
    );
  }
  // the reply itself, not zod's copy, which drops and reorders keys
  return payload as z.output<S>;
}
