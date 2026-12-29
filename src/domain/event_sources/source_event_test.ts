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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  copyOfEvent,
  EVENT_ID_MAX_LENGTH,
  EVENT_MAX_DEPTH,
  RefusedEvent,
  shownEventId,
  sourceEventProblem,
} from "./source_event.ts";

function nested(depth: number): unknown {
  let value: unknown = "x";
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

Deno.test("sourceEventProblem: plain JSON with string attributes has none", () => {
  for (const body of [null, "", 0, false, [], {}, { a: [1, { b: null }] }]) {
    assertEquals(sourceEventProblem({ id: "1", body }), undefined);
  }
  assertEquals(
    sourceEventProblem({ id: "1", body: 1, attributes: { kind: "x" } }),
    undefined,
  );
});

Deno.test("sourceEventProblem: names the part at fault and never its content", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.a = cyclic;
  cyclic.b = cyclic;
  const cases: [unknown, string][] = [
    [undefined, "not an object"],
    ["zq", "not an object"],
    [{ body: "zq" }, "id"],
    [{ id: "", body: "zq" }, "id"],
    [{ id: 7, body: "zq" }, "id"],
    [{ id: "zq".repeat(EVENT_ID_MAX_LENGTH), body: 1 }, "longer than"],
    [{ id: "1" }, "plain JSON"],
    [{ id: "1", body: { zq: undefined } }, "plain JSON"],
    [{ id: "1", body: new Map([["zq", 1]]) }, "plain JSON"],
    [{ id: "1", body: [NaN] }, "plain JSON"],
    [{ id: "1", body: 1n }, "plain JSON"],
    [{ id: "1", body: Array(2) }, "plain JSON"],
    [{ id: "1", body: 1, attributes: { zq: 1 } }, "attributes"],
    [{ id: "1", body: 1, attributes: ["zq"] }, "attributes"],
    [{ id: "1", body: 1, attributes: null }, "attributes"],
    [{ id: "1", body: cyclic }, "deeper than"],
  ];
  for (const [event, part] of cases) {
    const problem = sourceEventProblem(event);
    assert(problem !== undefined);
    assertStringIncludes(problem, part);
    assert(!problem.includes("zq"));
  }
});

Deno.test("sourceEventProblem: a body is refused past the depth limit, however deep it goes", () => {
  const at = (depth: number) =>
    sourceEventProblem({ id: "1", body: nested(depth) });
  assertEquals(at(EVENT_MAX_DEPTH), undefined);
  assertStringIncludes(at(EVENT_MAX_DEPTH + 1)!, "deeper than");
  assertStringIncludes(at(100_000)!, "deeper than");
});

Deno.test("copyOfEvent: a later change by the source does not reach the copy", () => {
  const event = { id: "1", body: { a: [1] }, attributes: { k: "v" } };
  const copy = copyOfEvent(event);
  event.body.a.push(2);
  event.attributes.k = "w";
  assertEquals(copy, { id: "1", body: { a: [1] }, attributes: { k: "v" } });
  assertEquals(copyOfEvent({ id: "1", body: null }).attributes, {});
});

Deno.test("shownEventId: is quoted, cut and free of characters a terminal acts on", () => {
  assertEquals(shownEventId('a"b'), '"a\\"b"');
  assertEquals(shownEventId("a\n\u009b\u202e"), '"a\\n\\u009b\\u202e"');
  const long = shownEventId("x".repeat(500));
  assertEquals(long, `"${"x".repeat(128)}..."`);
});

Deno.test("sourceEventProblem: an event refused where it was emitted keeps the problem found there", () => {
  assertEquals(
    sourceEventProblem(new RefusedEvent("e-1", "too large")),
    "too large",
  );
});
