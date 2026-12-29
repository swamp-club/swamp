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

import { assert } from "@std/assert";
import fc from "fast-check";
import { measureDocumentation } from "./measure.ts";

const NAMES = ["a.ts", "b.ts", "c.ts", "d.ts"];

const statement = fc.oneof(
  fc.constantFrom(...NAMES).map((n) => `export * from "./${n}";`),
  fc.constantFrom(...NAMES).map((n) => `export { x } from "./${n}";`),
  fc.constantFrom(...NAMES).map((n) =>
    `import { x as y } from "./${n}";\nexport { y };`
  ),
  fc.constant("/** doc */\nexport const x = 1;"),
  fc.constant("export function f(): void {}"),
  fc.constant('export * from "npm:zod@4";'),
  fc.string(),
);

Deno.test("measureDocumentation: never throws, counts at most what it exports, and terminates on any re-export graph", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.array(statement, { maxLength: 6 }), {
        minLength: NAMES.length,
        maxLength: NAMES.length,
      }),
      async (bodies) => {
        const files = new Map(
          NAMES.map((n, i) => [`m/${n}`, bodies[i].join("\n")]),
        );
        const result = await measureDocumentation(
          ["m/a.ts", "m/b.ts"],
          (path) => Promise.resolve(files.get(path) ?? null),
        );
        if (result.failure !== null) {
          assert(result.failure.startsWith("Could not"));
          return;
        }
        for (const e of result.entrypoints) {
          assert(e.documentedSymbols >= 0);
          assert(e.documentedSymbols <= e.exportedSymbols);
        }
      },
    ),
    { numRuns: 300 },
  );
});
