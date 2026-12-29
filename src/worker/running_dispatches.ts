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
  ChannelClosedError,
  type RpcChannel,
  RpcError,
  type RpcHandlerContext,
} from "../domain/remote/rpc_channel.ts";
import {
  ARGUMENTS_VALIDATED_EVENT,
  DISPATCH_UNKNOWN,
  type DispatchResult,
  type RpcStreamEvent,
} from "../domain/remote/protocol.ts";

/** serve's own grace window: past it, serve has given the dispatch up */
export const DISPATCH_HOLD_MS = 60_000;

export const MAX_BUFFERED_EVENT_BYTES = 1024 * 1024;

/** one control socket; `resumable` once a serve that can resume has enrolled it */
export interface WorkerConnection {
  readonly channel: RpcChannel;
  resumable: boolean;
}

/** what a dispatch may use while it runs, whichever connection it is on */
export interface RunningDispatch {
  readonly signal: AbortSignal;
  stream(event: RpcStreamEvent): void;
  /** the channel serve listens on, waiting out a drop; rejects once abandoned */
  orchestrator(signal: AbortSignal): Promise<RpcChannel>;
  /** whether a call cut off by a drop may be sent again */
  readonly resumable: boolean;
  /** called each time serve resumes the dispatch on a new connection */
  onResumed(listener: () => void): void;
}

interface BufferedEvent {
  readonly seq: number;
  readonly event: RpcStreamEvent;
  readonly bytes: number;
}

interface DispatchRecord {
  readonly id: string;
  readonly abort: AbortController;
  connection: WorkerConnection | null;
  resumable: boolean;
  send: ((event: RpcStreamEvent) => void) | null;
  outcome: Promise<DispatchResult>;
  running: boolean;
  seq: number;
  events: BufferedEvent[];
  bufferedBytes: number;
  validatedSeq: number | null;
  holdTimer?: ReturnType<typeof setTimeout>;
  waiters: Set<() => void>;
  readonly resumed: (() => void)[];
}

export interface RunningDispatchesOptions {
  holdMs?: number;
  maxBufferedBytes?: number;
  /** a dispatch is settled or abandoned and its runner has ended */
  onReleased?: () => void;
}

/**
 * The worker's dispatches, kept for the life of the process so a dropped socket
 * does not end them. A dispatch is started once: a reconnect re-attaches it.
 */
export class RunningDispatches {
  readonly #records = new Map<string, DispatchRecord>();
  readonly #holdMs: number;
  readonly #maxBufferedBytes: number;
  readonly #onReleased?: () => void;
  #running = 0;
  #emptyWaiters: (() => void)[] = [];

  constructor(options: RunningDispatchesOptions = {}) {
    this.#holdMs = options.holdMs ?? DISPATCH_HOLD_MS;
    this.#maxBufferedBytes = options.maxBufferedBytes ??
      MAX_BUFFERED_EVENT_BYTES;
    this.#onReleased = options.onReleased;
  }

  /** slots in use; an abandoned runner still being stopped holds none */
  get active(): number {
    let active = 0;
    for (const record of this.#records.values()) if (record.running) active++;
    return active;
  }

  /** every runner not yet ended, plus each result serve has not confirmed */
  get size(): number {
    return this.#records.size + this.#running - this.active;
  }

  /** a dispatch is waiting for this worker to come back within its hold */
  get holding(): boolean {
    for (const record of this.#records.values()) {
      if (record.holdTimer !== undefined) return true;
    }
    return false;
  }

  async start(
    id: string,
    connection: WorkerConnection,
    ctx: Pick<RpcHandlerContext, "signal" | "stream">,
    run: (dispatch: RunningDispatch) => Promise<DispatchResult>,
    options?: { readonly holdable: boolean },
  ): Promise<DispatchResult> {
    if (this.#records.has(id)) {
      throw new RpcError({
        code: "duplicate_id",
        message: `Dispatch '${id}' was already started`,
      });
    }
    const record: DispatchRecord = {
      id,
      abort: new AbortController(),
      connection,
      resumable: connection.resumable && options?.holdable !== false,
      send: ctx.stream,
      outcome: Promise.resolve(undefined as never),
      running: true,
      seq: 0,
      events: [],
      bufferedBytes: 0,
      validatedSeq: null,
      waiters: new Set(),
      resumed: [],
    };
    this.#records.set(id, record);
    this.#running++;
    record.outcome = (async () => {
      try {
        return await run(this.#handleOf(record));
      } finally {
        this.#running--;
        record.running = false;
        // nobody confirms a result to a serve that cannot resume
        if (!record.resumable) this.#records.delete(id);
        if (!this.#records.has(id)) this.#released();
      }
    })();
    record.outcome.catch(() => {});
    return await this.#follow(record, connection, ctx);
  }

  /** replays what serve missed, then answers with the dispatch's outcome */
  async resume(
    id: string,
    afterSeq: number,
    connection: WorkerConnection,
    ctx: Pick<RpcHandlerContext, "signal" | "stream">,
  ): Promise<DispatchResult> {
    const record = this.#records.get(id);
    if (record === undefined) {
      throw new RpcError({
        code: DISPATCH_UNKNOWN,
        message: "This worker holds no such dispatch",
      });
    }
    this.#stopHold(record);
    record.connection = connection;
    record.send = ctx.stream;
    this.#replay(record, afterSeq);
    this.#wake(record);
    if (record.running) { for (const listener of record.resumed) listener(); }
    return await this.#follow(record, connection, ctx);
  }

  /** serve has the outcome, or stopped waiting for it */
  settle(id: string): void {
    const record = this.#records.get(id);
    if (record !== undefined) this.#abandon(record);
  }

  /** `hold` false when the worker is stopping, so nothing will resume */
  connectionClosed(connection: WorkerConnection, hold: boolean): void {
    for (const record of [...this.#records.values()]) {
      if (record.connection !== connection) continue;
      record.connection = null;
      record.send = null;
      if (hold && record.resumable) this.#startHold(record);
      else this.#abandon(record);
    }
  }

  /** `ids` absent from a serve that cannot resume: everything held is stopped */
  reconnected(ids: readonly string[] | undefined): void {
    const kept = new Set(ids ?? []);
    for (const record of [...this.#records.values()]) {
      if (record.connection !== null) continue;
      if (kept.has(record.id)) this.#startHold(record);
      else this.#abandon(record);
    }
  }

  abandonHeld(): void {
    this.reconnected([]);
  }

  async empty(): Promise<void> {
    while (this.size > 0) {
      await new Promise<void>((resolve) => this.#emptyWaiters.push(resolve));
    }
  }

  #handleOf(record: DispatchRecord): RunningDispatch {
    return {
      signal: record.abort.signal,
      resumable: record.resumable,
      stream: (event) => this.#stream(record, event),
      orchestrator: (signal) => this.#orchestrator(record, signal),
      onResumed: (listener) => void record.resumed.push(listener),
    };
  }

  #follow(
    record: DispatchRecord,
    connection: WorkerConnection,
    ctx: Pick<RpcHandlerContext, "signal">,
  ): Promise<DispatchResult> {
    const onAbort = () => {
      // a drop, not a cancel: connectionClosed decides what happens to it
      if (connection.channel.closed && record.resumable) return;
      record.abort.abort();
    };
    if (ctx.signal.aborted) onAbort();
    else ctx.signal.addEventListener("abort", onAbort, { once: true });
    return record.outcome.finally(() =>
      ctx.signal.removeEventListener("abort", onAbort)
    );
  }

  #stream(record: DispatchRecord, event: RpcStreamEvent): void {
    if (!record.resumable) {
      record.send?.(event);
      return;
    }
    const seq = ++record.seq;
    const numbered = { ...event, seq };
    if (event.kind === ARGUMENTS_VALIDATED_EVENT) {
      record.validatedSeq = seq;
    }
    const bytes = JSON.stringify(numbered).length;
    record.events.push({ seq, event: numbered, bytes });
    record.bufferedBytes += bytes;
    while (record.bufferedBytes > this.#maxBufferedBytes) {
      record.bufferedBytes -= record.events.shift()!.bytes;
    }
    record.send?.(numbered);
  }

  #replay(record: DispatchRecord, afterSeq: number): void {
    const oldest = record.events[0]?.seq ?? record.seq + 1;
    if (oldest > afterSeq + 1) {
      if (record.validatedSeq !== null && record.validatedSeq > afterSeq) {
        record.send?.({ kind: ARGUMENTS_VALIDATED_EVENT });
      }
      record.send?.({
        kind: "method_event",
        event: {
          type: "output",
          line:
            "Some of this step's output was lost while its worker was disconnected",
          stream: "stderr",
          level: "warn",
        },
      });
    }
    for (const { seq, event } of record.events) {
      if (seq > afterSeq) record.send?.(event);
    }
  }

  async #orchestrator(
    record: DispatchRecord,
    signal: AbortSignal,
  ): Promise<RpcChannel> {
    while (true) {
      signal.throwIfAborted();
      const channel = record.connection?.channel;
      if (channel !== undefined && !channel.closed) return channel;
      if (!record.resumable || !this.#records.has(record.id)) {
        throw new ChannelClosedError("The worker lost its connection to serve");
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          record.waiters.delete(wake);
          resolve();
        };
        record.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  #wake(record: DispatchRecord): void {
    for (const wake of [...record.waiters]) wake();
  }

  #startHold(record: DispatchRecord): void {
    this.#stopHold(record);
    record.holdTimer = setTimeout(() => this.#abandon(record), this.#holdMs);
  }

  #stopHold(record: DispatchRecord): void {
    clearTimeout(record.holdTimer);
    record.holdTimer = undefined;
  }

  #abandon(record: DispatchRecord): void {
    this.#stopHold(record);
    if (!this.#records.delete(record.id)) return;
    this.#wake(record);
    if (record.running) record.abort.abort();
    else this.#released();
  }

  #released(): void {
    this.#onReleased?.();
    if (this.size > 0) return;
    for (const resolve of this.#emptyWaiters.splice(0)) resolve();
  }
}
