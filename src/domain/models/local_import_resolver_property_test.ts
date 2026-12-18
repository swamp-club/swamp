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
import { join } from "@std/path";
import fc from "fast-check";
import { resolveLocalImports } from "./local_import_resolver.ts";

type Placement = "real" | "template" | "string" | "comment" | "unclosed";

function line(placement: Placement, name: string, index: number): string {
  const text = `import { y${index} } from "./${name}.ts"`;
  switch (placement) {
    case "real":
      return `${text};`;
    case "template":
      return `export const t${index} = \`${text};\`;`;
    case "string":
      return `export const s${index} = '${text}';`;
    case "comment":
      return `// ${text};`;
    case "unclosed":
      return `// import { y } from './${name}`;
  }
}

Deno.test("resolveLocalImports: follows exactly the real relative imports, wherever import text sits", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            placement: fc.constantFrom<Placement>(
              "real",
              "template",
              "string",
              "comment",
              "unclosed",
            ),
            name: fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/),
          }),
          { maxLength: 12 },
        ),
        fc.boolean(),
        async (lines, crlf) => {
          const entry = join(dir, `entry-${crypto.randomUUID()}.ts`);
          const source = lines.map((l, i) => line(l.placement, l.name, i))
            .join(crlf ? "\r\n" : "\n");
          await Deno.writeTextFile(entry, source);
          try {
            const real = lines.filter((l) => l.placement === "real")
              .map((l) => join(dir, `${l.name}.ts`));
            const result = await resolveLocalImports([entry], dir);
            assertEquals(
              result.resolvedFiles,
              [...new Set([entry, ...real])].sort(),
            );
          } finally {
            await Deno.remove(entry);
          }
        },
      ),
      { numRuns: 100 },
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/;

Deno.test("resolveLocalImports: never follows an import into a sibling whose name extends the boundary", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/),
        fc.stringMatching(/^[a-z0-9_-]{1,6}$/),
        async (name, suffix) => {
          // Windows reserves device names such as con and com1 as file names
          fc.pre(!WINDOWS_RESERVED.test(name));
          fc.pre(!WINDOWS_RESERVED.test(`${name}${suffix}`));
          const run = join(dir, crypto.randomUUID());
          const boundary = join(run, name);
          const sibling = join(run, `${name}${suffix}`);
          await Deno.mkdir(boundary, { recursive: true });
          await Deno.mkdir(sibling, { recursive: true });
          const entry = join(boundary, "entry.ts");
          const inside = join(boundary, "inside.ts");
          const outside = `../${name}${suffix}/x.ts`;
          await Deno.writeTextFile(
            entry,
            `import { a } from "../${name}/inside.ts";\nimport { x } from "${outside}";`,
          );
          await Deno.writeTextFile(inside, "export const a = 1;");
          await Deno.writeTextFile(
            join(sibling, "x.ts"),
            "export const x = 1;",
          );

          const result = await resolveLocalImports([entry], boundary);
          assertEquals(result.resolvedFiles, [entry, inside].sort());
          assertEquals(result.skippedImports, [outside]);
        },
      ),
      { numRuns: 100 },
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
