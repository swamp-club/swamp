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

// deno-lint-ignore-file no-import-prefix
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import type {
  EventSource,
  SourceEvent,
  StopSourceError,
} from "./event_source_types.ts";
import type { EventUpstream } from "./fake_event_upstream.ts";
import { waitFor } from "./wait_for.ts";

/**
 * The event source export shape that extension authors must produce.
 * Matches the `export const eventSource = { ... }` pattern.
 */
export interface EventSourceExport {
  type: string;
  name: string;
  description: string;
  configSchema?: {
    safeParse: (v: unknown) => { success: boolean; data?: unknown };
  };
  create: (
    config: Record<string, unknown>,
  ) => EventSource | Promise<EventSource>;
}

/** Options for event source export conformance. */
export interface EventSourceExportConformanceOptions {
  /** Config passed to `create`. Defaults to `{}`. */
  config?: Record<string, unknown>;
  /** Configs that should fail schema validation. */
  invalidConfigs?: Record<string, unknown>[];
  /** The system the source reads, holding no events yet. */
  upstream: EventUpstream;
  /**
   * How long an `emit` is held to see whether the source acknowledges or emits
   * again too early. A source slower than this goes unnoticed, so raise it when
   * acknowledging upstream is slow. Defaults to 100 ms.
   */
  settleMs?: number;
  /** How long to wait for an event, or for `run` to return. Defaults to 5 s. */
  timeoutMs?: number;
}

/** How the host treats the emits of one run. */
interface HostRun {
  readonly emitted: SourceEvent[];
  readonly problems: string[];
  /** Waits the settle time, then fails if an event was acknowledged too early. */
  settle(): Promise<void>;
  /** Aborts the signal and waits for `run` to settle. */
  stop(): Promise<void>;
  /** Waits for `condition`, and fails on the first broken rule. */
  until(condition: () => boolean | Promise<boolean>, what: string): Promise<
    void
  >;
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function problemWith(event: SourceEvent): string | undefined {
  if (typeof event?.id !== "string" || event.id.length === 0) {
    return "an event's id must be a non-empty string";
  }
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(event.body));
    assertEquals(copy, event.body);
  } catch {
    return `the body of event "${event.id}" must be plain JSON`;
  }
  const attributes = event.attributes;
  if (attributes === undefined) return undefined;
  if (
    typeof attributes !== "object" || attributes === null ||
    Object.values(attributes).some((v) => typeof v !== "string")
  ) {
    return `the attributes of event "${event.id}" must all be strings`;
  }
  return undefined;
}

/** `accept` holds each emit for the settle time; `hold` never resolves one. */
function startHost(
  create: () => Promise<EventSource>,
  mode: "accept" | "hold",
  upstream: EventUpstream,
  acknowledgedBefore: number,
  settleMs: number,
  timeoutMs: number,
): HostRun {
  const controller = new AbortController();
  const { signal } = controller;
  const emitted: SourceEvent[] = [];
  const problems: string[] = [];
  let resolved = 0;
  let pending = false;

  const checkAcknowledged = async (when: string) => {
    if (await upstream.acknowledged() > acknowledgedBefore + resolved) {
      problems.push(`an event must not be acknowledged ${when}`);
    }
  };

  const emit = async (event: SourceEvent): Promise<void> => {
    signal.throwIfAborted();
    if (pending) {
      problems.push("emit must not be called while another emit is pending");
      throw new Error("another emit is pending");
    }
    pending = true;
    try {
      const problem = problemWith(event);
      if (problem) problems.push(problem);
      emitted.push(event);
      if (mode === "hold") {
        await new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      }
      await pause(settleMs);
      await checkAcknowledged("before its emit resolves");
      signal.throwIfAborted();
      resolved++;
    } finally {
      pending = false;
    }
  };

  const loop = (async () => {
    while (!signal.aborted) {
      const before = emitted.length;
      let ended = "returned";
      let gaveUp = false;
      try {
        await (await create()).run({ emit, signal });
      } catch (error: unknown) {
        ended = `threw: ${error instanceof Error ? error.message : error}`;
        gaveUp = (error as Partial<StopSourceError> | null | undefined)
          ?.stopSource === true;
      }
      if (!signal.aborted && gaveUp) {
        problems.push(`run asked not to be started again: it ${ended}`);
        return;
      }
      // a host restarts a run that ends early, but one that got nowhere won't
      if (!signal.aborted && emitted.length === before) {
        problems.push(`run ended without emitting an event: it ${ended}`);
        return;
      }
    }
  })();

  const until = async (
    condition: () => boolean | Promise<boolean>,
    what: string,
  ) => {
    await waitFor(
      async () => problems.length > 0 || await condition(),
      what,
      { timeoutMs },
    );
    assertEquals(problems, []);
  };

  return {
    emitted,
    problems,
    until,
    async settle() {
      await pause(settleMs);
      await checkAcknowledged("before its emit resolves");
      assertEquals(problems, []);
    },
    async stop() {
      controller.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const inTime = await Promise.race([
        loop.then(() => true),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      assert(inTime, "run must return soon after signal is aborted");
      await pause(settleMs);
      await checkAcknowledged("when its emit was rejected");
      assertEquals(problems, []);
    },
  };
}

/**
 * Asserts that an event source export has the correct shape, acknowledges an
 * event only after its `emit` resolved, gives an event the same `id` when it is
 * delivered again, and stops when `signal` is aborted.
 *
 * ```typescript
 * import {
 *   assertEventSourceExportConformance,
 *   createFakeEventUpstream,
 * } from "@swamp-club/swamp-testing";
 * import { createQueueSource } from "./my_source.ts";
 *
 * Deno.test("event source export conforms", async () => {
 *   const upstream = createFakeEventUpstream();
 *   await assertEventSourceExportConformance(
 *     createQueueSource(() => upstream),
 *     { config: { topic: "orders" }, upstream },
 *   );
 * });
 * ```
 */
export async function assertEventSourceExportConformance(
  eventSourceExport: EventSourceExport,
  options: EventSourceExportConformanceOptions,
): Promise<void> {
  assertEquals(
    /^@[a-z0-9_-]+\/[a-z0-9_-]+$/.test(eventSourceExport.type),
    true,
    `eventSource.type "${eventSourceExport.type}" must match @collective/name (lowercase)`,
  );
  assertEquals(
    eventSourceExport.name?.length > 0,
    true,
    "eventSource.name must be non-empty",
  );
  assertEquals(
    eventSourceExport.description?.length > 0,
    true,
    "eventSource.description must be non-empty",
  );

  let config = options.config ?? {};
  if (eventSourceExport.configSchema) {
    const parsed = eventSourceExport.configSchema.safeParse(config);
    assertEquals(parsed.success, true, "configSchema should accept config");
    // a host hands create the schema-parsed config (defaults, coercions,
    // transforms applied), so conformance must too.
    config = parsed.data as Record<string, unknown>;
    for (const [i, invalid] of (options.invalidConfigs ?? []).entries()) {
      assertEquals(
        eventSourceExport.configSchema.safeParse(invalid).success,
        false,
        `configSchema should reject invalidConfigs[${i}]`,
      );
    }
  }

  const { upstream, settleMs = 100, timeoutMs = 5_000 } = options;
  const start = async (mode: "accept" | "hold") =>
    startHost(
      async () => {
        const source = await eventSourceExport.create(config);
        assertEquals(
          typeof source?.run,
          "function",
          "create must return an object with a run function",
        );
        return source;
      },
      mode,
      upstream,
      await upstream.acknowledged(),
      settleMs,
      timeoutMs,
    );
  const idsOf = (host: HostRun) => new Set(host.emitted.map((e) => e.id));
  const first = await upstream.acknowledged();

  // two events are delivered and acknowledged, then the idle source is stopped
  const accepting = await start("accept");
  try {
    await upstream.publish();
    await upstream.publish();
    await accepting.until(
      () => idsOf(accepting).size >= 2,
      "two events with different ids",
    );
    await accepting.until(
      async () => await upstream.acknowledged() >= first + 2,
      "both events to be acknowledged",
    );
  } finally {
    await accepting.stop();
  }
  const delivered = idsOf(accepting);

  // an event swamp never took: stopped mid-emit, so it must stay upstream
  const holding = await start("hold");
  try {
    await upstream.publish();
    await holding.until(() => holding.emitted.length > 0, "a third event");
    await upstream.publish();
    await holding.settle();
  } finally {
    await holding.stop();
  }
  const refused = holding.emitted[0].id;
  assertEquals(
    delivered.has(refused),
    false,
    `different events must not share the id "${refused}"`,
  );

  await upstream.redeliver();
  const again = await start("accept");
  try {
    await again.until(
      async () => await upstream.acknowledged() >= first + 4,
      "the unacknowledged events to be delivered again and acknowledged",
    );
  } finally {
    await again.stop();
  }
  assertEquals(
    idsOf(again).has(refused),
    true,
    `an event delivered again must keep its id: "${refused}" came back as ` +
      [...idsOf(again)].map((id) => `"${id}"`).join(" and "),
  );
}
