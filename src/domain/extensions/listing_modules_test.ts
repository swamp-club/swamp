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

import { assertEquals, assertStrictEquals } from "@std/assert";
import { resolve } from "@std/path";
import { ListingModules } from "./listing_modules.ts";

const ROOT = resolve("ext");
const at = (name: string) => resolve(ROOT, name);

/** where name leads from the first file, as file:name, or null */
function located(files: Record<string, string>, name: string): string | null {
  const modules = new ListingModules(
    new Map(Object.entries(files).map(([k, v]) => [at(k), v])),
  );
  const [entry, text] = Object.entries(files)[0];
  const found = modules.file(at(entry), text).locate(name);
  if (found === null) return null;
  const file = Object.keys(files).find((k) => at(k) === found.source.path);
  return `${file}:${found.name}`;
}

Deno.test("ListingModules: follows named imports, aliases and re-exports to the declaring file", () => {
  const cases: [Record<string, string>, string | null][] = [
    [{
      "m.ts": 'import { X } from "./a.ts";',
      "a.ts": "export const X = 1;",
    }, "a.ts:X"],
    [{
      "m.ts": 'import { Y as X } from "./_lib/a.ts";',
      "_lib/a.ts": "export const Y = 1;",
    }, "_lib/a.ts:Y"],
    [{
      "sub/m.ts": 'import {X} from"../a.ts";',
      "a.ts": "const Local = 1;\nexport { Local as X };",
    }, "a.ts:Local"],
    [{
      "m.ts": 'import { X } from "./a.ts";',
      "a.ts": 'export { Z as X } from "./b/b.ts";',
      "b/b.ts": 'import { W as Z } from "../c.ts";\nexport { Z };',
      "c.ts": "export const W = 1;",
    }, "c.ts:W"],
  ];
  for (const [files, expected] of cases) {
    assertEquals(located(files, "X"), expected, JSON.stringify(files));
  }
});

Deno.test("ListingModules: leaves every other name unfollowed", () => {
  const a = { "a.ts": "export const X = 1;\nexport default X;" };
  const cases: Record<string, string>[] = [
    { "m.ts": "const X = 1;" },
    { "m.ts": 'import X from "./a.ts";', ...a },
    { "m.ts": 'import * as X from "./a.ts";', ...a },
    { "m.ts": 'import type { X } from "./a.ts";', ...a },
    { "m.ts": 'import { X } from "npm:zod@4.6.7";' },
    { "m.ts": 'import { X } from "a.ts";\nimport { b } from "./b.ts";', ...a },
    { "m.ts": 'import { X } from "./missing.ts";', ...a },
    { "m.ts": '// import { X } from "./a.ts";', ...a },
    { "m.ts": 'const doc = `\nimport { X } from "./a.ts";\n`;', ...a },
    { "m.ts": 'import { X } from "./a.ts";\nconst = ;', ...a },
  ];
  for (const files of cases) {
    assertEquals(located(files, "X"), null, files["m.ts"]);
  }
});

Deno.test("ListingModules: a cycle of re-exports ends", () => {
  assertEquals(
    located({
      "m.ts": 'import { X } from "./a.ts";',
      "a.ts": 'export { X } from "./b.ts";',
      "b.ts": 'export { X } from "./a.ts";',
    }, "X"),
    null,
  );
});

Deno.test("ListingModules: one file object stands for each path", () => {
  const modules = new ListingModules(
    new Map([[at("a.ts"), "export const X = 1;"]]),
  );
  const entry = modules.file(at("m.ts"), 'import { X } from "./a.ts";');
  assertStrictEquals(
    entry.locate("X")?.source,
    modules.file(at("a.ts"), "export const X = 1;"),
  );
});
