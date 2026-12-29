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

import { assert, assertEquals, assertInstanceOf } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { PromotionItem } from "../../domain/promotion/promotion_item.ts";
import {
  promotionListing,
  PromotionRefusedError,
  readServerBehavior,
  readServerSchedule,
  readServerWorkflow,
} from "./promotion_server.ts";

const TYPE = "test/widget";

function behaviorReply(overrides: Record<string, unknown> = {}) {
  const definition = Definition.create({
    name: "dns",
    globalArguments: { zone: "example.com" },
  }).toData();
  return {
    id: definition.id as string,
    name: "dns",
    type: TYPE,
    definition: JSON.parse(JSON.stringify(definition)) as Record<
      string,
      unknown
    >,
    ...overrides,
  };
}

function workflowReply(overrides: Record<string, unknown> = {}) {
  const id = crypto.randomUUID();
  return {
    id,
    name: "nightly",
    definition: {
      id,
      name: "nightly",
      version: 1,
      tags: {},
      jobs: [{
        name: "main",
        steps: [{
          name: "go",
          task: {
            type: "model_method",
            modelIdOrName: "dns",
            methodName: "sync",
          },
        }],
      }],
    } as Record<string, unknown>,
    ...overrides,
  };
}

const NO_TARGETS = { behaviors: [], workflows: [] };

Deno.test("promotionListing: keeps every item and names those held twice", () => {
  const items = [{ name: "a" }, { name: "b" }, { name: "a" }, { name: "a" }];
  const listing = promotionListing(items);
  assertEquals(listing.items, items);
  assertEquals([...listing.duplicated], ["a"]);
  assertEquals(promotionListing([]).duplicated.size, 0);
});

Deno.test("PromotionRefusedError: is a UserError with the serve's code", () => {
  const error = new PromotionRefusedError("no", "forbidden");
  assertInstanceOf(error, UserError);
  assertEquals(error.code, "forbidden");
});

Deno.test("readServerBehavior: gives the item and the server's id", () => {
  const reply = behaviorReply();
  const read = readServerBehavior(reply, { id: reply.id, name: "dns" });
  assert(read.ok);
  assertEquals(read.id, reply.id);
  assert(read.item.equals(PromotionItem.behavior(TYPE, reply.definition)));
});

Deno.test("readServerBehavior: another id, name or stored name is not the item asked for", () => {
  const reply = behaviorReply();
  const ref = { id: reply.id, name: "dns" };
  for (
    const other of [
      { ...reply, id: crypto.randomUUID() },
      { ...reply, name: "other" },
      { ...reply, definition: { ...reply.definition, name: "other" } },
    ]
  ) {
    assertEquals(readServerBehavior(other, ref), {
      ok: false,
      reason: "not_the_item_asked_for",
      unresolved: [],
    });
  }
});

Deno.test("readServerBehavior: a reply with no definition cannot be compared", () => {
  for (const definition of [undefined, null]) {
    const reply = behaviorReply({ definition });
    const read = readServerBehavior(reply, { id: reply.id, name: "dns" });
    assert(!read.ok);
    assertEquals(read.reason, "no_definition");
  }
});

Deno.test("readServerBehavior: one that does not parse gives a fixed reason and no value of it", () => {
  for (
    const definition of [
      { name: 5, secret: "hunter2" },
      { ...behaviorReply().definition, type: "other/hunter2" },
    ]
  ) {
    const reply = behaviorReply({ definition });
    const read = readServerBehavior(reply, { id: reply.id, name: "dns" });
    assert(!read.ok);
    assertEquals(read.reason, "unparseable");
    assert(!JSON.stringify(read).includes("hunter2"));
  }
});

Deno.test("readServerWorkflow: gives the item, with a server id in a step as its name", () => {
  const behaviorId = crypto.randomUUID();
  const reply = workflowReply();
  const named = readServerWorkflow(reply, reply, NO_TARGETS);
  const text = JSON.stringify(reply.definition).replace(
    '"dns"',
    `"${behaviorId}"`,
  );
  const byId = readServerWorkflow(
    { ...reply, definition: JSON.parse(text) },
    reply,
    { behaviors: [{ id: behaviorId, name: "dns" }], workflows: [] },
  );
  assert(named.ok && byId.ok);
  assert(named.item.equals(byId.item));
});

Deno.test("readServerWorkflow: a step id that does not resolve cannot be compared, and is named", () => {
  const reply = workflowReply();
  const id = crypto.randomUUID();
  const definition = JSON.parse(
    JSON.stringify(reply.definition).replace('"dns"', `"${id}"`),
  );
  const read = readServerWorkflow({ ...reply, definition }, reply, NO_TARGETS);
  assert(!read.ok);
  assertEquals(read.reason, "unresolved_step_id");
  assertEquals(read.unresolved.map((u) => [u.value, u.reason]), [
    [id, "not_found"],
  ]);
});

Deno.test("readServerWorkflow: the same checks as a behavior's", () => {
  const reply = workflowReply();
  const reasonOf = (other: Parameters<typeof readServerWorkflow>[0]) => {
    const read = readServerWorkflow(other, reply, NO_TARGETS);
    return read.ok ? "ok" : read.reason;
  };
  assertEquals(reasonOf({ ...reply, id: "x" }), "not_the_item_asked_for");
  assertEquals(reasonOf({ ...reply, name: "x" }), "not_the_item_asked_for");
  assertEquals(
    reasonOf({ ...reply, definition: { ...reply.definition, name: "x" } }),
    "not_the_item_asked_for",
  );
  assertEquals(reasonOf({ ...reply, definition: null }), "no_definition");
  assertEquals(
    reasonOf({ ...reply, definition: { name: "nightly", jobs: "hunter2" } }),
    "unparseable",
  );
});

Deno.test("readServerSchedule: gives the stored schedule, though a step does not resolve, and never of another workflow", () => {
  const reply = workflowReply();
  const read = (
    over: Record<string, unknown>,
    ref: { id: string; name: string } = reply,
  ) => readServerSchedule({ ...reply, ...over }, ref);
  const withTrigger = (trigger: unknown) =>
    read({ definition: { ...reply.definition, trigger } });
  assertEquals(withTrigger({ schedule: "0 3 * * *" }), {
    ok: true,
    schedule: "0 3 * * *",
  });
  for (const none of [undefined, null, {}, { schedule: null }]) {
    assertEquals(withTrigger(none), { ok: true, schedule: undefined });
  }
  for (const bad of ["daily", { schedule: 3 }]) {
    assertEquals(withTrigger(bad), { ok: false, reason: "unparseable" });
  }
  for (const definition of [undefined, null]) {
    assertEquals(read({ definition }), { ok: false, reason: "no_definition" });
  }
  for (const other of [{ id: "x" }, { name: "x" }]) {
    assertEquals(read(other), {
      ok: false,
      reason: "not_the_item_asked_for",
    });
  }
});
