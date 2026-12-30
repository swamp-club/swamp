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

import type {
  EventSource,
  EventSourceRunContext,
  SourceEvent,
} from "../../domain/event_sources/event_source.ts";
import type {
  SignalSender,
  SignalSendOutcome,
  SignalSendRequest,
} from "../../domain/models/signal_sender.ts";
import type { EventSourceClock } from "./event_signal_emitter.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";

export const refusedWith = (code: string): SignalSendOutcome => ({
  outcome: "refused",
  code,
  message: "zq-payload",
});

/** each sleep passes at once and moves the time on, so no test waits */
export class SkippingClock implements EventSourceClock {
  time = 0;
  readonly slept: number[] = [];
  readonly now = () => this.time;
  readonly sleep = async (ms: number, signal: AbortSignal) => {
    if (signal.aborted) return;
    this.slept.push(ms);
    this.time += ms;
    // a turn of the event loop, so a retrying loop never starves the test
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
}

/** answers the scripted outcomes in turn, then the last one for good */
export class ScriptedSender implements SignalSender {
  readonly sent: SignalSendRequest[] = [];
  #outcomes: SignalSendOutcome[];

  constructor(...outcomes: SignalSendOutcome[]) {
    this.#outcomes = outcomes.length > 0 ? outcomes : [{ outcome: "accepted" }];
  }

  send(request: SignalSendRequest): Promise<SignalSendOutcome> {
    this.sent.push(request);
    const next = this.#outcomes.length > 1
      ? this.#outcomes.shift()!
      : this.#outcomes[0];
    return Promise.resolve(next);
  }
}

export function sourceEntry(
  overrides: Partial<EventSourceConfigEntry> = {},
): EventSourceConfigEntry {
  return {
    name: "orders",
    type: "@acme/fake",
    signal: {
      workflow: "fulfil-order",
      key: "order-event",
      payload: { total: "${{ event.body.total }}" },
    },
    ...overrides,
  };
}

export const orderEvent = (id = "e-1"): SourceEvent => ({
  id,
  body: { total: 1, note: "zq-body" },
  attributes: { orderId: "o-1" },
});

/** a source the test emits through; it returns when told to, unless deaf */
export class HandSource implements EventSource {
  readonly #end = Promise.withResolvers<void>();
  readonly started = Promise.withResolvers<EventSourceRunContext>();
  running = false;

  constructor(readonly options: { deaf?: boolean } = {}) {}

  async run(context: EventSourceRunContext): Promise<void> {
    this.running = true;
    if (!this.options.deaf) {
      context.signal.addEventListener("abort", () => this.#end.resolve());
      if (context.signal.aborted) this.#end.resolve();
    }
    this.started.resolve(context);
    try {
      await this.#end.promise;
    } finally {
      this.running = false;
    }
  }

  finish(): void {
    this.#end.resolve();
  }

  fail(error: Error): void {
    this.#end.reject(error);
  }

  async emit(event: SourceEvent = orderEvent()): Promise<void> {
    await (await this.started.promise).emit(event);
  }
}

export const stopSourceError = (message: string): Error =>
  Object.assign(new Error(message), { stopSource: true });
