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
import fc from "fast-check";
import { Definition, type DefinitionData } from "../definitions/definition.ts";
import { canonicalJson } from "../expressions/expression_references.ts";
import { Workflow, type WorkflowInput } from "../workflows/workflow.ts";
import { ItemDigest } from "./item_digest.ts";
import { PromotionItem } from "./promotion_item.ts";
import { arbStorableJson } from "./promotion_test_helpers.ts";

const NO_TARGETS = { behaviors: [], workflows: [] };

const arbName = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/);
const arbId = fc.uuid({ version: 4 });

const arbBehavior = fc.record({
  id: arbId,
  name: arbName,
  version: fc.integer({ min: 1, max: 1000 }),
  description: fc.string(),
  tags: fc.dictionary(arbName, fc.string(), { maxKeys: 4 }),
  globalArguments: fc.record({ a: arbStorableJson(), b: arbStorableJson() }),
  methods: fc.record({
    run: fc.record({ arguments: fc.record({ c: arbStorableJson() }) }),
  }),
}, { requiredKeys: ["id", "name", "version"] });

const arbWorkflow = fc.record({
  id: arbId,
  name: arbName,
  description: fc.string(),
  tags: fc.dictionary(arbName, fc.string(), { maxKeys: 4 }),
  concurrency: fc.nat(),
  jobs: fc.array(
    fc.record({
      name: arbName,
      steps: fc.array(
        fc.record({
          name: arbName,
          task: fc.record({
            type: fc.constant("behavior"),
            behavior: arbName,
            methodName: arbName,
            inputs: fc.record({ d: arbStorableJson() }),
          }),
        }),
        { minLength: 1, maxLength: 3 },
      ),
    }),
    { minLength: 1, maxLength: 3 },
  ),
}, { requiredKeys: ["id", "name", "jobs"] });

function ofBehavior(data: unknown): string {
  return ItemDigest.of(PromotionItem.behavior("command/shell", data)).value;
}

function ofWorkflow(data: unknown): string {
  const result = PromotionItem.workflow(data, NO_TARGETS);
  assert(result.ok);
  return ItemDigest.of(result.item).value;
}

function reversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).reverse().map(([k, v]) => [k, reversedKeys(v)]),
  );
}

Deno.test("ItemDigest property: key order, ignored fields and undefined keys change nothing", () => {
  fc.assert(
    fc.property(arbBehavior, arbWorkflow, arbId, (behavior, workflow, id) => {
      assertEquals(
        ofBehavior(
          reversedKeys({
            ...behavior,
            id,
            typeVersion: "2026.01.02.1",
            checks: undefined,
          }),
        ),
        ofBehavior(behavior),
      );
      assertEquals(
        ofWorkflow(reversedKeys({ ...workflow, id, reports: undefined })),
        ofWorkflow(workflow),
      );
    }),
  );
});

Deno.test("ItemDigest property: a round trip through a save changes nothing", () => {
  fc.assert(
    fc.property(arbBehavior, arbWorkflow, (behavior, workflow) => {
      const savedBehavior = {
        ...Definition.fromData(behavior as unknown as DefinitionData).toData(),
        type: "command/shell",
      };
      assertEquals(
        ofBehavior(JSON.parse(JSON.stringify(savedBehavior))),
        ofBehavior(behavior),
      );
      const savedWorkflow = Workflow.fromData(
        workflow as unknown as WorkflowInput,
      )
        .toData();
      assertEquals(
        ofWorkflow(JSON.parse(JSON.stringify(savedWorkflow))),
        ofWorkflow(workflow),
      );
    }),
  );
});

Deno.test("ItemDigest property: two arguments have one digest only when they are the same JSON", () => {
  fc.assert(
    fc.property(
      arbBehavior,
      arbWorkflow,
      arbStorableJson(),
      arbStorableJson(),
      (behavior, workflow, a, b) => {
        const same = canonicalJson(a) === canonicalJson(b);
        const argument = (value: unknown) =>
          ofBehavior({ ...behavior, globalArguments: { value } });
        const input = (value: unknown) =>
          ofWorkflow({
            ...workflow,
            jobs: [{
              name: "j",
              steps: [{
                name: "s",
                task: {
                  type: "behavior",
                  behavior: "edge",
                  methodName: "run",
                  inputs: { value },
                },
              }],
            }],
          });
        assertEquals(argument(a) === argument(b), same);
        assertEquals(input(a) === input(b), same);
      },
    ),
  );
});

Deno.test("ItemDigest property: a vault or extension digest covers both its fields", () => {
  const arbPair = fc.tuple(arbName, arbName);
  fc.assert(fc.property(arbPair, arbPair, ([a, b], [c, d]) => {
    const same = a === c && b === d;
    assertEquals(
      ItemDigest.of(PromotionItem.vault(a, b)).equals(
        ItemDigest.of(PromotionItem.vault(c, d)),
      ),
      same,
    );
    assertEquals(
      ItemDigest.of(PromotionItem.extension(a, b)).equals(
        ItemDigest.of(PromotionItem.extension(c, d)),
      ),
      same,
    );
  }));
});

Deno.test("ItemDigest property: parse round-trips, equality is symmetric and other text is refused", () => {
  const arbDigest = fc.stringMatching(/^[0-9a-f]{64}$/);
  fc.assert(fc.property(arbDigest, arbDigest, (a, b) => {
    const left = ItemDigest.parse(a);
    const right = ItemDigest.parse(b);
    assertEquals(ItemDigest.parse(left.toString()).equals(left), true);
    assertEquals(left.equals(right), a === b);
    assertEquals(right.equals(left), a === b);
  }));
  fc.assert(
    fc.property(
      fc.string().filter((text) => !/^[0-9a-f]{64}$/.test(text)),
      (text) => {
        assertThrows(() => ItemDigest.parse(text));
      },
    ),
  );
});
