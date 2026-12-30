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
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  assertEventSourceExportConformance,
  type EventSourceExport,
} from "./event_source_conformance.ts";
import type { EventSourceRunContext } from "./event_source_types.ts";
import {
  createFakeEventUpstream,
  type FakeEventUpstream,
  type FakeUpstreamMessage,
} from "./fake_event_upstream.ts";

const FAST = { settleMs: 20, timeoutMs: 400 };

type Run = (
  upstream: FakeEventUpstream,
  context: EventSourceRunContext,
) => Promise<void>;

const toEvent = ({ key, body }: FakeUpstreamMessage) => ({
  id: `orders:${key}`,
  body,
  attributes: { kind: "created" },
});

const correct: Run = async (upstream, { emit, signal }) => {
  while (!signal.aborted) {
    const message = await upstream.receive(signal);
    await emit(toEvent(message));
    upstream.acknowledge(message);
  }
};

function sourceOf(run: Run) {
  const upstream = createFakeEventUpstream();
  const source: EventSourceExport = {
    type: "@test/queue",
    name: "Queue",
    description: "Emits each message of a queue",
    create: () => ({ run: (context) => run(upstream, context) }),
  };
  return { source, options: { upstream, ...FAST } };
}

async function assertRefused(run: Run, message: string): Promise<void> {
  const { source, options } = sourceOf(run);
  await assertRejects(
    () => assertEventSourceExportConformance(source, options),
    Error,
    message,
  );
}

Deno.test("assertEventSourceExportConformance: passes for a correct source", async () => {
  const { source, options } = sourceOf(correct);
  await assertEventSourceExportConformance(source, options);
});

Deno.test("assertEventSourceExportConformance: passes for a source that ends its run after each event", async () => {
  const { source, options } = sourceOf(async (upstream, { emit, signal }) => {
    const message = await upstream.receive(signal);
    await emit(toEvent(message));
    upstream.acknowledge(message);
  });
  await assertEventSourceExportConformance(source, options);
});

Deno.test("assertEventSourceExportConformance: fails when an event is acknowledged before emit is called", async () => {
  await assertRefused(async (upstream, { emit, signal }) => {
    while (!signal.aborted) {
      const message = await upstream.receive(signal);
      upstream.acknowledge(message);
      await emit(toEvent(message));
    }
  }, "before its emit resolves");
});

Deno.test("assertEventSourceExportConformance: fails when an event is acknowledged a little later, while emit is pending", async () => {
  await assertRefused(async (upstream, { emit, signal }) => {
    while (!signal.aborted) {
      const message = await upstream.receive(signal);
      const emitted = emit(toEvent(message));
      const acknowledged = new Promise<void>((resolve) =>
        setTimeout(() => {
          upstream.acknowledge(message);
          resolve();
        }, 5)
      );
      await Promise.all([emitted, acknowledged]);
    }
  }, "before its emit resolves");
});

Deno.test("assertEventSourceExportConformance: fails when an event is acknowledged after emit rejected", async () => {
  await assertRefused(async (upstream, { emit, signal }) => {
    while (!signal.aborted) {
      const message = await upstream.receive(signal);
      try {
        await emit(toEvent(message));
      } finally {
        upstream.acknowledge(message);
      }
    }
  }, "when its emit was rejected");
});

Deno.test("assertEventSourceExportConformance: fails when a redelivered event has another id", async () => {
  await assertRefused(async (upstream, { emit, signal }) => {
    while (!signal.aborted) {
      const message = await upstream.receive(signal);
      await emit({ ...toEvent(message), id: crypto.randomUUID() });
      upstream.acknowledge(message);
    }
  }, "must keep its id");
});

Deno.test("assertEventSourceExportConformance: fails when run ignores signal", async () => {
  await assertRefused(async (upstream, { emit }) => {
    while (true) {
      const message = await upstream.receive();
      await emit(toEvent(message));
      upstream.acknowledge(message);
    }
  }, "run must return soon after signal is aborted");
});

Deno.test("assertEventSourceExportConformance: fails when a second emit starts while one is pending", async () => {
  await assertRefused(async (upstream, { emit, signal }) => {
    const send = async () => {
      const message = await upstream.receive(signal);
      await emit(toEvent(message));
      upstream.acknowledge(message);
    };
    while (!signal.aborted) await Promise.all([send(), send()]);
  }, "while another emit is pending");
});

Deno.test("assertEventSourceExportConformance: fails with the source's own error when it cannot start", async () => {
  await assertRefused(
    () => Promise.reject(new Error("no broker")),
    "no broker",
  );
});

Deno.test("assertEventSourceExportConformance: fails when a source asks not to be started again, also after an event", async () => {
  await assertRefused(async (upstream, { emit, signal }) => {
    const message = await upstream.receive(signal);
    await emit(toEvent(message));
    upstream.acknowledge(message);
    throw Object.assign(new Error("a stream"), { stopSource: true });
  }, "run asked not to be started again: it threw: a stream");
});

Deno.test("assertEventSourceExportConformance: fails for events that are not plain JSON, or have no id", async () => {
  const emitting = (change: Record<string, unknown>): Run =>
  async (
    upstream,
    { emit, signal },
  ) => {
    while (!signal.aborted) {
      const message = await upstream.receive(signal);
      await emit({ ...toEvent(message), ...change });
      upstream.acknowledge(message);
    }
  };
  await assertRefused(emitting({ body: new Date(0) }), "plain JSON");
  await assertRefused(emitting({ body: undefined }), "plain JSON");
  await assertRefused(emitting({ id: "" }), "non-empty string");
  await assertRefused(
    emitting({ attributes: { n: 1 } }),
    "must all be strings",
  );
});

Deno.test("assertEventSourceExportConformance: fails for a type without a collective", async () => {
  const { source, options } = sourceOf(correct);
  await assertRejects(
    () =>
      assertEventSourceExportConformance({ ...source, type: "queue" }, options),
    Error,
    "@collective/name",
  );
});

Deno.test("assertEventSourceExportConformance: passes schema-parsed config to create", async () => {
  const { source, options } = sourceOf(correct);
  let received: unknown;
  await assertEventSourceExportConformance({
    ...source,
    configSchema: {
      safeParse: (v) => ({
        success: true,
        data: { group: "swamp", ...(v as Record<string, unknown>) },
      }),
    },
    create: (config) => {
      received = config;
      return source.create(config);
    },
  }, { ...options, config: { topic: "orders" } });
  assertEquals(received, { group: "swamp", topic: "orders" });
});

Deno.test("createFakeEventUpstream: delivers an unacknowledged message again, before newer ones", async () => {
  const upstream = createFakeEventUpstream();
  upstream.publish("a");
  upstream.publish("b");
  const a = await upstream.receive();
  upstream.publish("c");
  upstream.redeliver();
  assertEquals(await upstream.receive(), a);
  upstream.acknowledge(a);
  upstream.redeliver();
  assertEquals((await upstream.receive()).body, "b");
  assertEquals(upstream.acknowledged(), 1);
});

Deno.test("createFakeEventUpstream: receive rejects when its signal is aborted", async () => {
  const upstream = createFakeEventUpstream();
  const controller = new AbortController();
  const waiting = upstream.receive(controller.signal);
  controller.abort(new Error("stopped"));
  await assertRejects(() => waiting, Error, "stopped");
});
