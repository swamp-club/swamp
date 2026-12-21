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
import { OutputMask } from "./output_mask.ts";

const encode = (text: string) => new TextEncoder().encode(text);

Deno.test("OutputMask.of: is undefined when no value is long enough to mask", () => {
  assertEquals(OutputMask.of([]), undefined);
  assertEquals(OutputMask.of(["", "ab"]), undefined);
});

Deno.test("OutputMask.mask: replaces every occurrence of each value", () => {
  const mask = OutputMask.of(["proofpart", "sigpart"])!;
  assertEquals(
    mask.mask("P=42.proofpart.sigpart\nagain sigpart"),
    "P=42.***.***\nagain ***",
  );
});

Deno.test("OutputMask.mask: masks the longer of two overlapping values first", () => {
  const mask = OutputMask.of(["abc", "abcdef"])!;
  assertEquals(mask.mask("xabcdefx"), "x***x");
});

Deno.test("OutputMask.mask: leaves text without a value unchanged", () => {
  const mask = OutputMask.of(["secretvalue"])!;
  assertEquals(mask.mask("nothing here"), "nothing here");
});

Deno.test("OutputMaskMatcher: finds a value inside one chunk", () => {
  const matcher = OutputMask.of(["secretvalue"])!.matcher();
  matcher.feed(encode("before secretvalue after"));
  assertEquals(matcher.matched, true);
});

Deno.test("OutputMaskMatcher: finds a value split over several short chunks", () => {
  const matcher = OutputMask.of(["secretvalue"])!.matcher();
  for (const piece of ["xx sec", "r", "etv", "alue yy"]) {
    matcher.feed(encode(piece));
  }
  assertEquals(matcher.matched, true);
});

Deno.test("OutputMaskMatcher: does not match a value that never appears whole", () => {
  const matcher = OutputMask.of(["secretvalue"])!.matcher();
  for (const piece of ["secret", " ", "value", " secretvalu", "x"]) {
    matcher.feed(encode(piece));
  }
  assertEquals(matcher.matched, false);
});
