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
import { parse as parseYaml } from "@std/yaml";
import {
  PROMOTION_ITEM_KINDS,
  PromotionItem,
  promotionItemKey,
} from "./promotion_item.ts";
import { arbStorableJson, storableKey } from "./promotion_test_helpers.ts";

const NO_TARGETS = { behaviors: [], workflows: [] };

const arbName = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/);

const arbBehavior = fc.record({
  id: fc.uuid({ version: 4 }),
  name: arbName,
  version: fc.integer({ min: 1, max: 1000 }),
  typeVersion: fc.option(fc.constantFrom("2026.01.02.1"), { nil: undefined }),
  description: fc.option(fc.string(), { nil: undefined }),
  globalArguments: fc.record({ value: arbStorableJson() }),
}).map((data) => PromotionItem.behavior("command/shell", data));

const arbWorkflow = fc.record({
  id: fc.uuid({ version: 4 }),
  name: arbName,
  behavior: arbName,
  input: arbStorableJson(),
}).map(({ id, name, behavior, input }) => {
  const result = PromotionItem.workflow({
    id,
    name,
    jobs: [{
      name: "j",
      steps: [{
        name: "s",
        task: {
          type: "model_method",
          modelIdOrName: behavior,
          methodName: "run",
          inputs: { input },
        },
      }],
    }],
  }, NO_TARGETS);
  assert(result.ok);
  return result.item;
});

const arbItem = fc.oneof(
  arbBehavior,
  arbWorkflow,
  fc.tuple(arbName, arbName).map(([type, name]) =>
    PromotionItem.vault(type, name)
  ),
  fc.tuple(arbName, arbName).map(([name, version]) =>
    PromotionItem.extension(name, version)
  ),
);

function rebuilt(item: PromotionItem): PromotionItem {
  const { content } = item;
  switch (item.kind) {
    case "extension":
      return PromotionItem.extension(
        content.name as string,
        content.version as string,
      );
    case "vault":
      return PromotionItem.vault(
        content.type as string,
        content.name as string,
      );
    case "behavior":
      return PromotionItem.behavior(content.type as string, content);
    case "workflow": {
      const result = PromotionItem.workflow(content, NO_TARGETS);
      assert(result.ok);
      return result.item;
    }
  }
}

Deno.test("PromotionItem property: an item rebuilt from its content is equal", () => {
  fc.assert(fc.property(arbItem, (item) => {
    assert(rebuilt(item).equals(item));
    assertEquals(rebuilt(item).content, item.content);
  }));
});

Deno.test("PromotionItem property: equality is symmetric and equal items share a key", () => {
  fc.assert(fc.property(arbItem, arbItem, (a, b) => {
    assertEquals(a.equals(b), b.equals(a));
    if (a.equals(b)) assertEquals(a.key, b.key);
  }));
});

Deno.test("PromotionItem property: keys differ when the kind or the name does", () => {
  const arbIdentity = fc.tuple(
    fc.constantFrom(...PROMOTION_ITEM_KINDS),
    fc.string(),
  );
  fc.assert(
    fc.property(arbIdentity, arbIdentity, ([kindA, nameA], [kindB, nameB]) => {
      assertEquals(
        promotionItemKey(kindA, nameA) === promotionItemKey(kindB, nameB),
        kindA === kindB && nameA === nameB,
      );
    }),
  );
});

Deno.test("PromotionItem property: refuses a blank name, type or version", () => {
  const arbBlank = fc.stringMatching(/^[ \t\n]{0,4}$/);
  fc.assert(fc.property(arbBlank, (blank) => {
    assertThrows(() => PromotionItem.extension(blank, "1"));
    assertThrows(() => PromotionItem.extension("@acme/tools", blank));
    assertThrows(() => PromotionItem.vault(blank, "main"));
    assertThrows(() => PromotionItem.vault("local_encryption", blank));
    assertThrows(() =>
      PromotionItem.behavior(blank, {
        id: crypto.randomUUID(),
        name: "edge",
        version: 1,
      })
    );
  }));
});

// an edit sends the content as JSON text, which the serve parses as YAML
const sentAndParsed = (item: PromotionItem): PromotionItem => {
  const parsed = parseYaml(JSON.stringify(item.content));
  if (item.kind === "behavior") {
    return PromotionItem.behavior(item.content.type as string, parsed);
  }
  const result = PromotionItem.workflow(parsed, NO_TARGETS);
  assert(result.ok);
  return result.item;
};

const arbText = fc.oneof(
  fc.string({ unit: "binary" }),
  fc.constantFrom("yes", "no", "~", "null", "0x1F", "1e3", "-.inf", "\u0085"),
);

const arbSentValue = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    arbStorableJson(),
    arbText,
    fc.array(tie("value")),
    fc.dictionary(arbText.map(storableKey), tie("value")),
  ),
})).value;

Deno.test("PromotionItem property: the content an edit sends parses back as the same item", () => {
  fc.assert(
    fc.property(
      fc.record({ name: arbName, description: arbText, value: arbSentValue }),
      ({ name, description, value }) => {
        const behavior = PromotionItem.behavior("command/shell", {
          id: crypto.randomUUID(),
          name,
          version: 1,
          description,
          globalArguments: { value },
        });
        assert(sentAndParsed(behavior).equals(behavior));
        const workflow = PromotionItem.workflow({
          id: crypto.randomUUID(),
          name,
          description,
          jobs: [{
            name: "j",
            steps: [{
              name: "s",
              task: {
                type: "model_method",
                modelIdOrName: "dns",
                methodName: "run",
                inputs: { value },
              },
            }],
          }],
        }, NO_TARGETS);
        assert(workflow.ok);
        assert(sentAndParsed(workflow.item).equals(workflow.item));
      },
    ),
  );
});
