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
import { assertEquals, assertThrows } from "@std/assert";
import { UserError } from "../domain/errors.ts";
import { parseCreationTags } from "./creation_tag_options.ts";

Deno.test("parseCreationTags: splits on the first = and is undefined without entries", () => {
  assertEquals(parseCreationTags(undefined, "--tag"), undefined);
  assertEquals(parseCreationTags([], "--tag"), undefined);
  assertEquals(parseCreationTags(["a=1", "b=x=y"], "--tag"), {
    a: "1",
    b: "x=y",
  });
});

Deno.test("parseCreationTags: refuses a repeated key rather than keeping one value", () => {
  assertThrows(
    () => parseCreationTags(["a=1", "b=2", "a=3"], "--definition-tag"),
    UserError,
    "Tag 'a' from --definition-tag is given more than once",
  );
});

Deno.test("parseCreationTags: refuses what a tag cannot hold instead of losing it", () => {
  for (
    const [entry, message] of [
      ["novalue", "Expected KEY=VALUE"],
      ["team=", "empty value"],
      ["__proto__=x", "cannot be used"],
      ["_swamp.kind=x", "reserved"],
    ]
  ) {
    assertThrows(() => parseCreationTags([entry], "--tag"), UserError, message);
  }
});
