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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { WriterFencedError } from "../../domain/datastore_v3/writer_lease.ts";
import {
  eventIdempotencyKey,
  EventSignalMapping,
} from "../../domain/event_sources/event_signal_mapping.ts";
import { RefusedEvent } from "../../domain/event_sources/source_event.ts";
import type { SourceEvent } from "../../domain/event_sources/event_source.ts";
import { vaultlessRefusingEvaluate } from "../../domain/expressions/expression_evaluation_service.ts";
import type {
  SignalSender,
  SignalSendOutcome,
} from "../../domain/models/signal_sender.ts";
import {
  EventSignalEmitter,
  type EventSignalEmitterDeps,
  type EventStop,
  type EventWait,
  UNRECORDED_LIMIT_MS,
} from "./event_signal_emitter.ts";
import type { EventSignalMappingData } from "../../domain/event_sources/event_signal_mapping.ts";
import {
  orderEvent,
  refusedWith,
  ScriptedSender,
  SkippingClock,
  sourceEntry,
} from "./event_source_test_helpers.ts";

function fixture(
  sender: SignalSender = new ScriptedSender(),
  overrides: Partial<EventSignalEmitterDeps> = {},
  signalConfig: Partial<EventSignalMappingData> = {},
) {
  const run = new AbortController();
  const clock = new SkippingClock();
  const stops: EventStop[] = [];
  const waits: EventWait[] = [];
  const told = { delivered: 0, fenced: 0 };
  const emitter = new EventSignalEmitter({
    source: "orders",
    mapping: EventSignalMapping.create({
      ...sourceEntry().signal,
      ...signalConfig,
    }),
    sender,
    evaluate: vaultlessRefusingEvaluate(),
    leads: () => true,
    untrusted: () => undefined,
    publisher: () => Promise.resolve(undefined),
    signal: run.signal,
    clock,
    onDelivered: () => told.delivered++,
    onWait: (wait) => {
      if (wait !== undefined) waits.push(wait);
    },
    onStop: (stop) => {
      stops.push(stop);
      run.abort();
    },
    onFenced: () => {
      told.fenced++;
      run.abort();
    },
    ...overrides,
  });
  return { emitter, run, clock, stops, waits, told };
}

const STARTED: SignalSendOutcome = { outcome: "started", recorded: true };
const LAUNCHED: SignalSendOutcome = { outcome: "started", recorded: false };

Deno.test("EventSignalEmitter: an accepted event is sent once, as service:event-source, with no chain", async () => {
  const sender = new ScriptedSender();
  const f = fixture(sender);
  await f.emitter.emit(orderEvent());
  assertEquals(sender.sent, [{
    workflow: "fulfil-order",
    key: "order-event",
    payload: { total: 1 },
    idempotencyKey: eventIdempotencyKey("orders", "e-1"),
    sender: { kind: "service", id: "event-source" },
  }]);
  assertEquals(f.told, { delivered: 1, fenced: 0 });
});

Deno.test("EventSignalEmitter: every outcome that stored the signal resolves", async () => {
  for (
    const outcome of [
      { outcome: "accepted" },
      { outcome: "held" },
      { outcome: "duplicate" },
      { outcome: "duplicate", recorded: true },
      STARTED,
    ] as SignalSendOutcome[]
  ) {
    const f = fixture(new ScriptedSender(outcome));
    await f.emitter.emit(orderEvent());
    assertEquals(f.told.delivered, 1);
    assertEquals(f.stops, []);
  }
});

Deno.test("EventSignalEmitter: an event the filter excludes resolves and is not sent", async () => {
  const sender = new ScriptedSender();
  const f = fixture(sender, {}, { filter: '${{ event.id == "other" }}' });
  await f.emitter.emit(orderEvent());
  assertEquals(sender.sent, []);
  assertEquals(f.told.delivered, 1);
});

Deno.test("EventSignalEmitter: a refusal that can pass is sent again under the same key, waiting longer each time", async () => {
  const codes = [
    "busy",
    "already_pending",
    "too_many_pending",
    "failed",
    "no_open_wait",
    "expired",
    "already_settled",
    "closed",
    "busy",
  ];
  const sender = new ScriptedSender(
    ...codes.map(refusedWith),
    { outcome: "accepted" },
  );
  const f = fixture(sender);
  await f.emitter.emit(orderEvent());
  assertEquals(sender.sent.length, codes.length + 1);
  assertEquals(new Set(sender.sent.map((r) => r.idempotencyKey)).size, 1);
  assertEquals(
    f.clock.slept,
    [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
  );
  assertEquals(f.waits.map((wait) => wait.code), codes);
  assertEquals(f.stops, []);
});

Deno.test("EventSignalEmitter: a refusal that cannot pass stops the source and never resolves", async () => {
  for (
    const code of [
      "invalid_payload",
      "forbidden",
      "not_found",
      "start_denied",
      "scope_mismatch",
      "unsupported",
      "unreadable",
      "invalid_request",
      "never_heard_of",
    ]
  ) {
    const sender = new ScriptedSender(refusedWith(code));
    const f = fixture(sender);
    await assertRejects(() => f.emitter.emit(orderEvent()));
    assertEquals(sender.sent.length, 1);
    assertEquals(f.stops.map((stop) => stop.code), [code]);
    assertEquals(f.stops[0].event, '"e-1"');
    assertEquals(f.told.delivered, 0);
    assert(!JSON.stringify(f.stops).includes("zq"), f.stops[0].message);
  }
});

Deno.test("EventSignalEmitter: a run not recorded yet is asked about until it is", async () => {
  const sender = new ScriptedSender(LAUNCHED, {
    outcome: "duplicate",
    recorded: false,
  }, { outcome: "duplicate", recorded: true });
  const f = fixture(sender);
  await f.emitter.emit(orderEvent());
  assertEquals(sender.sent.length, 3);
  assertEquals(f.told.delivered, 1);
});

Deno.test("EventSignalEmitter: a run that is never recorded stops the source after the limit", async () => {
  const f = fixture(new ScriptedSender(LAUNCHED));
  await assertRejects(() => f.emitter.emit(orderEvent()));
  assertEquals(f.stops[0].code, "run_not_recorded");
  assert(f.clock.time >= UNRECORDED_LIMIT_MS);
  assert(f.clock.time < UNRECORDED_LIMIT_MS + 60_000);
});

Deno.test("EventSignalEmitter: a started run is acknowledged only once it is published", async () => {
  const published = Promise.withResolvers<void>();
  const asked: string[] = [];
  const sender = new ScriptedSender(STARTED);
  const f = fixture(sender, {
    publisher: () => {
      asked.push(`built after ${sender.sent.length} sends`);
      return Promise.resolve({
        published: () => {
          asked.push("published");
          return published.promise;
        },
      });
    },
  });
  let resolved = false;
  const emitted = f.emitter.emit(orderEvent()).then(() => resolved = true);
  await waitFor(() => asked.length === 2, "the publish to be asked for");
  assertEquals(asked, ["built after 0 sends", "published"]);
  assertEquals(resolved, false);
  published.resolve();
  await emitted;
  assertEquals(f.told.delivered, 1);
});

Deno.test("EventSignalEmitter: a signal that started no run is not held for a publish", async () => {
  const f = fixture(new ScriptedSender({ outcome: "held" }), {
    publisher: () =>
      Promise.resolve({ published: () => Promise.reject(new Error("no")) }),
  });
  await f.emitter.emit(orderEvent());
  assertEquals(f.told.delivered, 1);
});

Deno.test("EventSignalEmitter: a lease lost while the run is published rejects and stands the source down", async () => {
  const f = fixture(new ScriptedSender(STARTED), {
    publisher: () =>
      Promise.resolve({
        published: () => Promise.reject(new WriterFencedError(1, 2)),
      }),
  });
  await assertRejects(() => f.emitter.emit(orderEvent()));
  assertEquals(f.told, { delivered: 0, fenced: 1 });
  assertEquals(f.stops, []);
});

Deno.test("EventSignalEmitter: a lease already lost before the send stands the source down and sends nothing", async () => {
  const sender = new ScriptedSender();
  const f = fixture(sender, {
    publisher: () => Promise.reject(new WriterFencedError(1, 2)),
  });
  await assertRejects(() => f.emitter.emit(orderEvent()));
  assertEquals(f.told, { delivered: 0, fenced: 1 });
  assertEquals([sender.sent, f.waits, f.stops], [[], [], []]);
});

Deno.test("EventSignalEmitter: an instance that does not lead sends nothing, and one that lost the lead meanwhile does not resolve", async () => {
  const idle = new ScriptedSender();
  const follower = fixture(idle, { leads: () => false });
  await assertRejects(() => follower.emitter.emit(orderEvent()));
  assertEquals(idle.sent, []);
  assertEquals(follower.told.fenced, 1);

  let leads = true;
  const f = fixture({
    send: () => {
      leads = false;
      return Promise.resolve({ outcome: "accepted" });
    },
  }, { leads: () => leads });
  await assertRejects(() => f.emitter.emit(orderEvent()));
  assertEquals(f.told, { delivered: 0, fenced: 1 });
});

Deno.test("EventSignalEmitter: trust is read for every event", async () => {
  const trust: { refused?: string } = {};
  const sender = new ScriptedSender();
  const f = fixture(sender, { untrusted: () => trust.refused });
  await f.emitter.emit(orderEvent("a"));
  trust.refused = "collective acme is not trusted";
  await assertRejects(() => f.emitter.emit(orderEvent("b")));
  assertEquals(sender.sent.length, 1);
  assertEquals(f.stops[0].code, "untrusted");
});

Deno.test("EventSignalEmitter: a second emit rejects while one is pending, and the first is unharmed", async () => {
  const answer = Promise.withResolvers<SignalSendOutcome>();
  const f = fixture({ send: () => answer.promise });
  const first = f.emitter.emit(orderEvent("a"));
  await assertRejects(
    () => f.emitter.emit(orderEvent("b")),
    Error,
    "still pending",
  );
  answer.resolve({ outcome: "accepted" });
  await first;
  await f.emitter.settled();
  await f.emitter.emit(orderEvent("c"));
});

Deno.test("EventSignalEmitter: an abort rejects at once, and settled waits for the send already begun", async () => {
  const answer = Promise.withResolvers<SignalSendOutcome>();
  const begun = Promise.withResolvers<void>();
  const f = fixture({
    send: () => {
      begun.resolve();
      return answer.promise;
    },
  });
  const emitted = f.emitter.emit(orderEvent());
  await begun.promise;
  f.run.abort();
  await assertRejects(() => emitted);
  let settled = false;
  const settling = f.emitter.settled().then(() => settled = true);
  await assertRejects(() => f.emitter.emit(orderEvent("later")));
  assertEquals(settled, false);
  answer.resolve({ outcome: "accepted" });
  await settling;
  assertEquals(f.told.delivered, 0);
});

Deno.test("EventSignalEmitter: a refusal that arrives after the abort does not count as a stop", async () => {
  const answer = Promise.withResolvers<SignalSendOutcome>();
  const begun = Promise.withResolvers<void>();
  const f = fixture({
    send: () => {
      begun.resolve();
      return answer.promise;
    },
  });
  const emitted = f.emitter.emit(orderEvent());
  await begun.promise;
  f.run.abort();
  await assertRejects(() => emitted);
  answer.resolve(refusedWith("forbidden"));
  await f.emitter.settled();
  assertEquals(f.stops, []);
});

Deno.test("EventSignalEmitter: a mapping that fails after the abort does not count as a stop", async () => {
  const f = fixture(new ScriptedSender(), {
    evaluate: () => {
      f.run.abort();
      return Promise.reject(new Error("no such key"));
    },
  });
  await assertRejects(() => f.emitter.emit(orderEvent()));
  await f.emitter.settled();
  assertEquals(f.stops, []);
});

Deno.test("EventSignalEmitter: an event out of form or that the mapping cannot read stops the source without repeating it", async () => {
  const cases: [SourceEvent, Partial<EventSignalMappingData>, string][] = [
    [{ id: "", body: "zq" }, {}, "invalid_event"],
    [{ id: "e-1", body: undefined }, {}, "invalid_event"],
    [new RefusedEvent("e-1", "the event is too large"), {}, "invalid_event"],
    [
      orderEvent(),
      { payload: { a: "${{ int(event.body.note) }}" } },
      "mapping_failed",
    ],
    [orderEvent(), { scope: "${{ event.body.total }}" }, "mapping_failed"],
    [orderEvent(), { filter: "${{ event.body.note }}" }, "mapping_failed"],
  ];
  for (const [event, signal, code] of cases) {
    const sender = new ScriptedSender();
    const f = fixture(sender, {}, signal);
    await assertRejects(() => f.emitter.emit(event));
    assertEquals(sender.sent, []);
    assertEquals(f.stops[0].code, code);
    assert(!JSON.stringify(f.stops).includes("zq"), f.stops[0].message);
  }
});

Deno.test("EventSignalEmitter: a send that throws is tried again, and its text goes nowhere", async () => {
  let calls = 0;
  const f = fixture({
    send: () =>
      ++calls === 1
        ? Promise.reject(new Error("zq"))
        : Promise.resolve({ outcome: "accepted" }),
  });
  await f.emitter.emit(orderEvent());
  assertEquals(f.waits.map((wait) => wait.code), ["failed"]);
});

Deno.test("EventSignalEmitter: a workflow that does not take the key is not said to be missing only", async () => {
  const f = fixture(new ScriptedSender(refusedWith("unknown")));
  await assertRejects(() => f.emitter.emit(orderEvent()));
  assertEquals(f.stops.map(({ message }) => message), [
    "workflow fulfil-order does not exist, or takes the key order-event neither on a wait_for_signal step nor as trigger.signal",
  ]);
});
