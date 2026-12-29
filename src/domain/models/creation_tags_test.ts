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
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  creationTagsRefusal,
  unheldCreationTags,
  unheldCreationTagsText,
} from "./creation_tags.ts";

const refusal = (tags: Record<string, unknown> | undefined) =>
  creationTagsRefusal(tags, () => "--tag")?.text;

Deno.test("creationTagsRefusal: plain tags and no tags are accepted", () => {
  assertEquals(refusal(undefined), undefined);
  assertEquals(refusal({}), undefined);
  assertEquals(refusal({ factory: "my-team", "a.b": "x=y" }), undefined);
});

Deno.test("creationTagsRefusal: names the key and the problem, never the value", () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ " ": "v" }, "empty key"],
    [{ constructor: "v" }, "cannot be used"],
    [Object.fromEntries([["__proto__", "v"]]), "cannot be used"],
    [{ team: 7 }, "not a string"],
    [{ team: null }, "not a string"],
    [{ team: "" }, "empty value"],
    [{ team: "${{ vault.get('a', 'hunter2') }}" }, "expression text"],
    [{ "_swamp.kind": "v" }, "reserved"],
    [{ specName: "v" }, "reserved"],
  ];
  for (const [tags, problem] of cases) {
    const text = refusal(tags) ?? "";
    assertStringIncludes(text, problem);
    assertStringIncludes(text, `Tag '${Object.keys(tags)[0]}' from --tag`);
    assertEquals(text.includes("hunter2"), false);
  }
});

Deno.test("creationTagsRefusal: anything but a map of keys is refused", () => {
  for (const tags of [null, "abc", ["a"], 7]) {
    assertStringIncludes(
      refusal(tags as unknown as Record<string, unknown>) ?? "",
      "to map tag keys to text",
    );
  }
});

Deno.test("unheldCreationTags: lists requested tags that are absent or differ", () => {
  assertEquals(unheldCreationTags(undefined, { a: "1" }), []);
  assertEquals(unheldCreationTags({ a: "1" }, { a: "1", b: "2" }), []);
  assertEquals(
    unheldCreationTags({ a: "1", b: "2", toString: "x" }, { a: "9" }),
    ["a", "b", "toString"],
  );
});

Deno.test("unheldCreationTagsText: says how to add the tags, in both spellings", () => {
  const worded = unheldCreationTagsText("item-1", ["factory"]);
  assertStringIncludes(worded.text, "swamp behavior edit item-1");
  assertStringIncludes(worded.modelText, "swamp model edit item-1");
  assertStringIncludes(worded.text, "(factory)");
});
