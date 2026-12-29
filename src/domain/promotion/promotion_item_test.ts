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
import { UserError } from "../errors.ts";
import { RENAMED_VAULT_TYPES } from "../vaults/vault_types.ts";
import { ItemDigest } from "./item_digest.ts";
import { PromotionItem } from "./promotion_item.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";
const NO_TARGETS = { behaviors: [], workflows: [] };

function workflowData(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    name: "release",
    jobs: [{
      name: "j",
      steps: [{
        name: "s",
        task: { type: "behavior", behavior: "edge", methodName: "run" },
      }],
    }],
    ...overrides,
  };
}

Deno.test("PromotionItem.behavior: normalizes the type and fills the defaults a save stores", () => {
  const item = PromotionItem.behavior("Command::Shell", {
    id: ID,
    name: "edge",
    version: 1,
    description: undefined,
  });
  assertEquals(item.key, "behavior:edge");
  assertEquals(item.content, {
    id: ID,
    name: "edge",
    version: 1,
    type: "command/shell",
    tags: {},
    globalArguments: {},
    methods: {},
  });
});

Deno.test("PromotionItem.behavior: refuses a declared type other than the one it was read as", () => {
  assertThrows(
    () =>
      PromotionItem.behavior("command/shell", {
        id: ID,
        name: "edge",
        version: 1,
        type: "swamp/echo",
      }),
    UserError,
    "declares type",
  );
});

Deno.test("PromotionItem.behavior: takes an empty declared type as absent", () => {
  const { content } = PromotionItem.behavior("command/shell", {
    id: ID,
    name: "edge",
    version: 1,
    type: "",
  });
  assertEquals(content.type, "command/shell");
});

Deno.test("PromotionItem.behavior: keeps id and typeVersion in its content", () => {
  const { content } = PromotionItem.behavior("command/shell", {
    id: ID,
    name: "edge",
    version: 1,
    typeVersion: "2026.01.02.1",
  });
  assertEquals([content.id, content.typeVersion], [ID, "2026.01.02.1"]);
});

Deno.test("PromotionItem.behavior: holds a date and a NaN as a save stores them", () => {
  const { content } = PromotionItem.behavior("command/shell", {
    id: ID,
    name: "edge",
    version: 1,
    globalArguments: { at: new Date(0), n: NaN },
  });
  assertEquals(content.globalArguments, {
    at: "1970-01-01T00:00:00.000Z",
    n: null,
  });
});

Deno.test("PromotionItem.workflow: stores a behavior step task as a model_method", () => {
  const result = PromotionItem.workflow(workflowData(), NO_TARGETS);
  assert(result.ok);
  const [job] = result.item.content.jobs as {
    steps: { task: unknown }[];
  }[];
  assertEquals(job.steps[0].task, {
    type: "model_method",
    modelIdOrName: "edge",
    methodName: "run",
  });
});

Deno.test("PromotionItem.workflow: an empty dataOutputOverrides equals an absent one", () => {
  const withOverrides = (extra: Record<string, unknown>) => {
    const result = PromotionItem.workflow(
      workflowData({
        jobs: [{
          name: "j",
          steps: [{
            name: "s",
            task: { type: "behavior", behavior: "edge", methodName: "run" },
            ...extra,
          }],
        }],
      }),
      NO_TARGETS,
    );
    assert(result.ok);
    return result.item;
  };
  assert(
    withOverrides({ dataOutputOverrides: [] }).equals(withOverrides({})),
  );
});

Deno.test("PromotionItem.workflow: gives no item when an id does not resolve", () => {
  const result = PromotionItem.workflow(
    workflowData({
      jobs: [{
        name: "j",
        steps: [{
          name: "s",
          task: { type: "workflow", workflowIdOrName: ID },
        }],
      }],
    }),
    NO_TARGETS,
  );
  assertEquals(result.ok, false);
});

Deno.test("PromotionItem: refuses data that does not parse", () => {
  for (const data of [undefined, null, [], "x", { name: "edge" }]) {
    assertThrows(() => PromotionItem.behavior("command/shell", data));
    assertThrows(() => PromotionItem.workflow(data, NO_TARGETS));
  }
});

Deno.test("PromotionItem: content is a copy", () => {
  const item = PromotionItem.behavior("command/shell", {
    id: ID,
    name: "edge",
    version: 1,
    tags: { a: "1" },
  });
  (item.content.tags as Record<string, string>).a = "2";
  assertEquals(item.content.tags, { a: "1" });
});

Deno.test("PromotionItem.vault: a renamed type is the current one, whatever its case", () => {
  for (const [renamed, current] of Object.entries(RENAMED_VAULT_TYPES)) {
    for (const type of [renamed, renamed.toUpperCase()]) {
      const item = PromotionItem.vault(type, "main");
      const expected = PromotionItem.vault(current, "main");
      assertEquals(item.content, { type: current, name: "main" });
      assert(item.equals(expected));
      assert(ItemDigest.of(item).equals(ItemDigest.of(expected)));
    }
  }
});

Deno.test("PromotionItem.vault: keeps a type that was not renamed", () => {
  for (
    const type of [
      "local_encryption",
      "@acme/Vault",
      "constructor",
      "__proto__",
    ]
  ) {
    assertEquals(PromotionItem.vault(type, "main").content.type, type);
  }
});
