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
import {
  decodePackageSpecifier,
  isBareSpecifier,
  jsrDistTag,
  unloadableRangeVersion,
} from "./specifier.ts";

Deno.test("jsrDistTag: the tag a jsr: specifier names in place of a version", () => {
  assertEquals(jsrDistTag("jsr:@std/assert@latest"), "latest");
  assertEquals(jsrDistTag("jsr:/@std/assert@next/equals"), "next");
  for (
    const specifier of [
      "jsr:@std/assert",
      "jsr:@std/assert@1.0.0",
      "jsr:@std/assert@^1/equals",
      "jsr:@std/assert@>=1 <2",
      "jsr:@std/assert@1.x",
      "npm:ms@latest",
      "ms",
    ]
  ) {
    assertEquals(jsrDistTag(specifier), undefined, specifier);
  }
});

Deno.test("isBareSpecifier: only a name a project config resolves", () => {
  assertEquals(isBareSpecifier("ms"), true);
  assertEquals(isBareSpecifier("jsr:@std/assert"), false);
  assertEquals(isBareSpecifier("./m.ts"), false);
});

Deno.test("decodePackageSpecifier: an npm:/ or jsr:/ subpath target Deno percent-encoded reads as written", () => {
  assertEquals(
    decodePackageSpecifier("jsr:/@std/path@%5E1/posix"),
    "jsr:/@std/path@^1/posix",
  );
  assertEquals(
    decodePackageSpecifier("npm:/ms@%5E2/index.js"),
    "npm:/ms@^2/index.js",
  );
});

Deno.test("decodePackageSpecifier: keeps a malformed escape and a remote URL", () => {
  for (const specifier of ["npm:/x@%E0%A4%A/y", "https://esm.sh/x@%5E1"]) {
    assertEquals(decodePackageSpecifier(specifier), specifier, specifier);
  }
});

Deno.test("unloadableRangeVersion: a comparator, hyphen or || range Deno does not accept in a specifier", () => {
  assertEquals(unloadableRangeVersion("npm:ms@>=1.0.0"), ">=1.0.0");
  assertEquals(unloadableRangeVersion("npm:ms@=1.0.0"), "=1.0.0");
  assertEquals(
    unloadableRangeVersion("jsr:/@std/path@%3E=1.0.0%20%3C2/join"),
    ">=1.0.0 <2",
  );
  assertEquals(unloadableRangeVersion("jsr:@std/path@^1 || ^2"), "^1 || ^2");
  assertEquals(
    unloadableRangeVersion("npm:@s/x@1.0.0 - 2.0.0/sub"),
    "1.0.0 - 2.0.0",
  );
});

Deno.test("unloadableRangeVersion: forms Deno loads, and versions it rejects for another cause, are not ranges", () => {
  for (
    const specifier of [
      "npm:ms@1.2.3",
      "npm:ms@^1.2.3",
      "npm:ms@~1.2",
      "npm:ms@1.x",
      "npm:ms@*",
      "npm:ms@latest",
      "npm:ms@v1.0.0",
      "npm:ms",
      "jsr:@std/path@^1/join",
      "jsr:@std/assert@latest",
      "https://example.com/a@>=1.ts",
    ]
  ) {
    assertEquals(unloadableRangeVersion(specifier), undefined, specifier);
  }
});
