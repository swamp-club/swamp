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
import { assertEquals } from "@std/assert";
import fc from "fast-check";
import { isReservedTagKey } from "../data/data.ts";
import { Definition } from "../definitions/definition.ts";
import { containsExpression } from "../expressions/expression_parser.ts";
import { creationTagsRefusal, unheldCreationTags } from "./creation_tags.ts";

const key = fc.oneof(
  fc.string(),
  fc.constantFrom("__proto__", "constructor", "specName", "_swamp.x", "team"),
);
const value = fc.oneof(fc.string(), fc.constant("${{ inputs.a }}"));
const tagsOf = fc.array(fc.tuple(key, value), { maxLength: 6 })
  .map((entries): Record<string, string> => Object.fromEntries(entries));

Deno.test("creation tags property: accepted tags are stored exactly and are then held", () => {
  fc.assert(fc.property(tagsOf, (tags) => {
    if (creationTagsRefusal(tags, () => "--tag") !== undefined) return;
    const created = Definition.create({ name: "item", type: "t/x", tags });
    const reloaded = Definition.fromData(created.toData());
    assertEquals(reloaded.tags, tags);
    assertEquals(unheldCreationTags(tags, reloaded.tags), []);
  }));
});

Deno.test("creation tags property: a reserved key, expression or empty value is always refused", () => {
  fc.assert(fc.property(tagsOf, (tags) => {
    const bad = Object.entries(tags).some(([k, v]) =>
      isReservedTagKey(k) || containsExpression(v) || v === ""
    );
    if (!bad) return;
    assertEquals(
      creationTagsRefusal(tags, () => "--tag") !== undefined,
      true,
    );
  }));
});
