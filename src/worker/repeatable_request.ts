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

import type { DataPlaneUploadState } from "../domain/remote/protocol.ts";

/** how long after a reconnect a repeat that itself failed is tried again */
export const REPEAT_RETRY_WINDOW_MS = 60_000;
const REPEAT_RETRY_MS = 1_000;

export const UPLOAD_CHECK_MS = 10_000;
/** how long neither end of an upload may move before it is given up */
export const UPLOAD_STALL_MS = 40_000;
/** as UPLOAD_STALL_MS, for one serve has not seen and no reconnect explains */
export const UPLOAD_UNSEEN_MS = 5 * 60_000;
/** a body handed over whole shows no progress of its own, so it is given this rate */
const WHOLE_BODY_BYTES_PER_MS = 1024;

/** answers from a proxy or a follower, not from serve's data plane */
function neverReachedServe(response: Response): boolean {
  return response.status >= 502 && response.status <= 504;
}

/**
 * One request that may be sent more than once. The first reply wins and the
 * other attempts are aborted; it fails only when no attempt is left.
 */
export class RepeatableRequest {
  readonly #send: (signal: AbortSignal) => Promise<Response>;
  readonly #reply = Promise.withResolvers<Response>();
  readonly #attempts = new Set<AbortController>();
  readonly #retryMs: number;
  readonly #retryWindowMs: number;
  readonly #ended?: AbortSignal;
  #original: AbortController | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #retryUntil = 0;
  #lastFailure: (() => void) | undefined;
  #done = false;

  constructor(
    send: (signal: AbortSignal) => Promise<Response>,
    options: {
      /** the caller's cancel and deadline, after which nothing is retried */
      signal?: AbortSignal;
      retryMs?: number;
      retryWindowMs?: number;
    } = {},
  ) {
    this.#ended = options.signal;
    this.#send = send;
    this.#retryMs = options.retryMs ?? REPEAT_RETRY_MS;
    this.#retryWindowMs = options.retryWindowMs ?? REPEAT_RETRY_WINDOW_MS;
  }

  async start(): Promise<Response> {
    this.#original = this.#attempt(false);
    try {
      return await this.#reply.promise;
    } finally {
      clearTimeout(this.#retry);
    }
  }

  /** the original stays: after an ordinary drop its connection may be healthy */
  repeat(): void {
    if (this.#done) return;
    this.#retryUntil = performance.now() + this.#retryWindowMs;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    const newest = this.#attempt(true);
    for (const attempt of [...this.#attempts]) {
      if (attempt !== newest && attempt !== this.#original) attempt.abort();
    }
  }

  #attempt(isRepeat: boolean): AbortController {
    const attempt = new AbortController();
    this.#attempts.add(attempt);
    this.#send(attempt.signal).then(
      (response) => {
        if (this.#done) {
          response.body?.cancel().catch(() => {});
          return;
        }
        if (isRepeat && neverReachedServe(response)) {
          this.#failed(attempt, () => this.#win(attempt, response));
          return;
        }
        this.#win(attempt, response);
      },
      (error: unknown) =>
        this.#failed(attempt, () => {
          this.#done = true;
          this.#reply.reject(error);
        }, isRepeat),
    );
    return attempt;
  }

  #win(winner: AbortController, response: Response): void {
    this.#done = true;
    this.#reply.resolve(response);
    for (const attempt of this.#attempts) {
      if (attempt !== winner) attempt.abort();
    }
  }

  #failed(
    attempt: AbortController,
    giveUp: () => void,
    isRepeat = true,
  ): void {
    this.#attempts.delete(attempt);
    if (this.#done || attempt.signal.aborted) return;
    // the original's own failure says more than a repeat's
    if (!isRepeat || this.#lastFailure === undefined) {
      this.#lastFailure = giveUp;
    }
    if (this.#ended?.aborted) {
      clearTimeout(this.#retry);
      giveUp();
      return;
    }
    if (
      isRepeat && this.#retry === undefined &&
      performance.now() < this.#retryUntil
    ) {
      this.#retry = setTimeout(() => {
        this.#retry = undefined;
        if (!this.#done) this.#attempt(true);
      }, this.#retryMs);
    }
    if (this.#attempts.size === 0 && this.#retry === undefined) {
      this.#lastFailure();
    }
  }
}

/** counts a body as it is handed over, and knows when its source is the slow side */
export class SentBytes {
  #sent: number;
  readonly #stallMs: number;
  #waitingForSource = false;

  private constructor(sent: number, stallMs: number) {
    this.#sent = sent;
    this.#stallMs = stallMs;
  }

  static whole(bytes: number, stallMs = UPLOAD_STALL_MS): SentBytes {
    return new SentBytes(bytes, stallMs + bytes / WHOLE_BODY_BYTES_PER_MS);
  }

  static of(
    source: ReadableStream<Uint8Array>,
    stallMs = UPLOAD_STALL_MS,
  ): { body: ReadableStream<Uint8Array>; sent: SentBytes } {
    const sent = new SentBytes(0, stallMs);
    const reader = source.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        sent.#waitingForSource = true;
        try {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            return;
          }
          sent.#sent += next.value.byteLength;
          controller.enqueue(next.value);
        } finally {
          sent.#waitingForSource = false;
        }
      },
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
    return { body, sent };
  }

  get bytes(): number {
    return this.#sent;
  }

  get waitingForSource(): boolean {
    return this.#waitingForSource;
  }

  get stallMs(): number {
    return this.#stallMs;
  }
}

/**
 * Judges an upload whose connection may be dead. Only answered checks count, so
 * a stalled serve is waited out; so is a slow source, or bytes still moving.
 */
export class UploadWatch {
  readonly #sent: SentBytes;
  readonly #checkMs: number;
  readonly #unseenMs: number;
  #reconnected = false;
  #lastSent = -1;
  #lastReceived = -1;
  #stalledChecks = 0;

  constructor(
    sent: SentBytes,
    checkMs = UPLOAD_CHECK_MS,
    unseenMs = UPLOAD_UNSEEN_MS,
  ) {
    this.#sent = sent;
    this.#checkMs = checkMs;
    this.#unseenMs = unseenMs;
  }

  reconnected(): void {
    this.#reconnected = true;
  }

  observe(state: DataPlaneUploadState): "ended" | "wait" | "stalled" {
    if (state.state === "saved" || state.state === "failed") return "ended";
    const moved = this.#sent.bytes !== this.#lastSent ||
      state.receivedBytes !== this.#lastReceived;
    this.#lastSent = this.#sent.bytes;
    this.#lastReceived = state.receivedBytes;
    if (moved || state.state === "saving" || this.#sent.waitingForSource) {
      this.#stalledChecks = 0;
      return "wait";
    }
    this.#stalledChecks++;
    // it may be queued on a healthy path, as behind a busy follower
    const limitMs = state.state === "unknown" && !this.#reconnected
      ? Math.max(this.#unseenMs, this.#sent.stallMs)
      : this.#sent.stallMs;
    return this.#stalledChecks * this.#checkMs >= limitMs ? "stalled" : "wait";
  }
}
