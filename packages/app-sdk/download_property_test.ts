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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { safeDownloadName } from "./download.ts";

const awkward = fc.constantFrom(
  "/",
  "\\",
  ".",
  "..",
  " ",
  "\u0000",
  "\u202E",
  "\u200B",
  "\uD800",
  "con",
  ":",
  "é",
  "😀",
  "json",
  "exe",
);
const names = fc.tuple(
  fc.array(fc.oneof(awkward, fc.string(), fc.fullUnicodeString()), {
    maxLength: 60,
  }),
  fc.constantFrom("", ".json", ".CSV", ".exe", ".tar.gz", ".json. "),
).map(([parts, end]) => parts.join("") + end);

Deno.test("safeDownloadName: whatever it allows is one safe, bounded file name", () => {
  fc.assert(fc.property(names, (raw) => {
    const file = safeDownloadName(raw);
    if (file === null) return;
    assert(!/[/\\<>:"|?*]/.test(file.name));
    assert(!/[\p{C}\p{Zl}\p{Zp}]/u.test(file.name));
    assert(!/^[.\s]/.test(file.name));
    assert(/.\.[a-z]+$/s.test(file.name));
    assert(new TextEncoder().encode(file.name).length <= 210);
  }));
});

Deno.test("safeDownloadName: a safe name comes back unchanged", () => {
  fc.assert(fc.property(names, (raw) => {
    const file = safeDownloadName(raw);
    if (file !== null) assertEquals(safeDownloadName(file.name), file);
  }));
});
