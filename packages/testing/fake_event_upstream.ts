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

/** The external system behind an event source, as the conformance suite drives it. */
export interface EventUpstream {
  /** Makes one new event available to the source. */
  publish(): Promise<void> | void;
  /** How many events the source has acknowledged so far. */
  acknowledged(): Promise<number> | number;
  /** Makes every received but unacknowledged event available again. */
  redeliver(): Promise<void> | void;
}

/** A message a source received from {@link FakeEventUpstream}. */
export interface FakeUpstreamMessage {
  /** The same on every delivery of the message. */
  readonly key: number;
  readonly body: unknown;
  readonly attributes?: Readonly<Record<string, string>>;
}

/** An in-memory queue that keeps a message until it is acknowledged. */
export interface FakeEventUpstream extends EventUpstream {
  publish(body?: unknown, attributes?: Record<string, string>): void;
  acknowledged(): number;
  redeliver(): void;
  /** Waits for the next message; rejects when `signal` is aborted. */
  receive(signal?: AbortSignal): Promise<FakeUpstreamMessage>;
  acknowledge(message: FakeUpstreamMessage): void;
}

/**
 * Creates an in-memory upstream that can deliver an unacknowledged message
 * again.
 *
 * ```typescript
 * import { createFakeEventUpstream } from "@swamp-club/swamp-testing";
 *
 * const upstream = createFakeEventUpstream();
 * upstream.publish({ total: 3 });
 * const message = await upstream.receive();
 * upstream.redeliver(); // never acknowledged, so it is delivered again
 * ```
 */
export function createFakeEventUpstream(): FakeEventUpstream {
  let nextKey = 1;
  let waiting: FakeUpstreamMessage[] = [];
  const received = new Map<number, FakeUpstreamMessage>();
  const acknowledged = new Set<number>();
  const wakers = new Set<() => void>();
  const wakeAll = () => {
    for (const wake of [...wakers]) wake();
  };

  return {
    publish(body = {}, attributes) {
      waiting.push({
        key: nextKey++,
        body,
        ...(attributes ? { attributes } : {}),
      });
      wakeAll();
    },
    async receive(signal) {
      while (true) {
        signal?.throwIfAborted();
        const message = waiting.shift();
        if (message) {
          received.set(message.key, message);
          return message;
        }
        await new Promise<void>((resolve) => {
          const wake = () => {
            wakers.delete(wake);
            signal?.removeEventListener("abort", wake);
            resolve();
          };
          wakers.add(wake);
          signal?.addEventListener("abort", wake);
        });
      }
    },
    acknowledge({ key }) {
      received.delete(key);
      acknowledged.add(key);
    },
    acknowledged: () => acknowledged.size,
    redeliver() {
      waiting = [...received.values(), ...waiting];
      received.clear();
      wakeAll();
    },
  };
}
