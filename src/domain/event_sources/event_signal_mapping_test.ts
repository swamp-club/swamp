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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { vaultlessRefusingEvaluate } from "../expressions/expression_evaluation_service.ts";
import { isIdempotencyKey } from "../workflows/signal_wait.ts";
import {
  eventIdempotencyKey,
  EventSignalMapping,
  type EventSignalMappingData,
  eventSignalMappingProblems,
} from "./event_signal_mapping.ts";

const EVENT = {
  id: "e-1",
  body: { total: 12, note: "zq-secret", list: [1, 2] },
  attributes: { kind: "created", orderId: "o-7" },
};

const base: EventSignalMappingData = {
  workflow: "fulfil-order",
  key: "order-event",
};

const map = (data: Partial<EventSignalMappingData>, event = EVENT) =>
  EventSignalMapping.create({ ...base, ...data })
    .map("orders", event, vaultlessRefusingEvaluate());

Deno.test("EventSignalMapping.map: reads the event's id, body, attributes and source", async () => {
  assertEquals(
    await map({
      filter: '${{ event.attributes.kind == "created" }}',
      scope: "${{ event.attributes.orderId }}",
      payload: {
        total: "${{ event.body.total }}",
        from: ["${{ event.source }}", "${{ event.id }}"],
        fixed: true,
      },
    }),
    {
      kind: "signal",
      scope: "o-7",
      payload: { total: 12, from: ["orders", "e-1"], fixed: true },
    },
  );
});

Deno.test("EventSignalMapping.map: without filter, scope or payload every event is an empty signal", async () => {
  assertEquals(await map({}), { kind: "signal", payload: {} });
});

Deno.test("EventSignalMapping.map: a false filter excludes the event before anything else is read", async () => {
  assertEquals(
    await map({
      filter: '${{ event.id != "e-1" }}',
      scope: "${{ event.body.missing }}",
    }),
    { kind: "excluded" },
  );
});

Deno.test("EventSignalMapping.map: a failure names the field and the operator's expression, never the event's values", async () => {
  const cases: [Partial<EventSignalMappingData>, string][] = [
    [{ filter: "${{ event.body.note }}" }, "filter event.body.note"],
    [{ filter: "${{ event.body.missing }}" }, "filter expression"],
    [{ filter: "${{ int(event.body.note) > 1 }}" }, "filter expression"],
    [{ scope: "${{ event.body.missing }}" }, "scope expression"],
    [{ scope: "${{ event.body.list }}" }, "scope"],
    [
      { payload: { a: "${{ int(event.body.note) }}" } },
      "payload expression int(event.body.note)",
    ],
  ];
  for (const [data, expected] of cases) {
    const mapped = await map(data);
    assert(mapped.kind === "failed", JSON.stringify(data));
    assert(mapped.message.includes(expected), mapped.message);
    assert(!mapped.message.includes("zq"), mapped.message);
  }
});

Deno.test("EventSignalMapping.map: an event value that is itself an expression fails and is not evaluated", async () => {
  const event = {
    ...EVENT,
    body: { total: 1, note: "${{ event.id }}", list: [] },
  };
  for (
    const data of [
      { payload: { a: "${{ event.body.note }}" } },
      { payload: { a: "${{ event.body }}" } },
      { scope: "${{ event.body.note }}" },
    ]
  ) {
    assertEquals((await map(data, event)).kind, "failed");
  }
});

Deno.test("eventSignalMappingProblems: each bad part is reported, and create refuses it", () => {
  const cases: [Partial<EventSignalMappingData>, string][] = [
    [{ workflow: " " }, "workflow"],
    [{ key: "Not A Key" }, "key"],
    [{ filter: "true" }, "filter must be one"],
    [{ filter: "x ${{ event.id }}" }, "filter must be one"],
    [{ filter: "${{ event. }}" }, "filter holds an expression"],
    [{ filter: "${{ vault.get(event.id) }}" }, "filter"],
    [{ scope: "fixed" }, "scope must be one"],
    [{ scope: "${{ [HOST-1] }}" }, "scope may read only event, not HOST"],
    [{ payload: { a: "${{ self.name }}" } }, "payload.a may read only event"],
    [{ payload: { a: "x-${{ event.id }}" } }, "payload.a must be a literal"],
    [{ payload: { constructor: 1 } }, "reserved key"],
  ];
  for (const [data, expected] of cases) {
    const problems = eventSignalMappingProblems({ ...base, ...data });
    assertEquals(problems.length, 1, JSON.stringify(data));
    assert(problems[0].includes(expected), problems[0]);
    assertThrows(() => EventSignalMapping.create({ ...base, ...data }));
  }
  assertEquals(eventSignalMappingProblems(base), []);
});

Deno.test("eventIdempotencyKey: is a valid key that depends on the source and the event alone", () => {
  const key = eventIdempotencyKey("orders", "any text\n${{ }}");
  assert(isIdempotencyKey(key));
  assertEquals(key, eventIdempotencyKey("orders", "any text\n${{ }}"));
  assert(eventIdempotencyKey("a", "b:c") !== eventIdempotencyKey("a:b", "c"));
});
