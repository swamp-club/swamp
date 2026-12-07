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
  MAX_EXPORT_WORK,
  MAX_REEXPORT_DEPTH,
  MAX_SOURCE_LENGTH,
  measureDocumentation,
} from "./measure.ts";

function reader(files: Record<string, string>) {
  return (path: string) =>
    Promise.resolve(Object.hasOwn(files, path) ? files[path] : null);
}

Deno.test("measureDocumentation: the first entrypoint that fails names the measurement's failure", async () => {
  const result = await measureDocumentation(
    ["models/ok.ts", "models/gone.ts", "models/bad.ts"],
    reader({ "models/ok.ts": "export const a = 1;", "models/bad.ts": "(" }),
  );
  assertEquals(result, {
    entrypoints: [],
    failure: "Could not read models/gone.ts.",
  });
});

Deno.test("measureDocumentation: a reader that throws reads as a missing file", async () => {
  const result = await measureDocumentation(
    ["models/a.ts"],
    () => Promise.reject(new Error("EACCES /secret/path")),
  );
  assertEquals(result.failure, "Could not read models/a.ts.");
});

Deno.test("measureDocumentation: a source over the length cap is not parsed", async () => {
  const result = await measureDocumentation(
    ["models/a.ts"],
    reader({ "models/a.ts": " ".repeat(MAX_SOURCE_LENGTH + 1) }),
  );
  assertEquals(result.failure, "Could not read models/a.ts.");
});

Deno.test("measureDocumentation: a parse failure carries the parser's position, never source text", async () => {
  const result = await measureDocumentation(
    ["models/a.ts"],
    reader({ "models/a.ts": 'const token = "sk-live-123";\nexport const = ;' }),
  );
  assertEquals(
    result.failure?.startsWith("Could not parse models/a.ts: "),
    true,
  );
  assertEquals(result.failure?.includes("sk-live-123"), false);
});

Deno.test("measureDocumentation: a re-export chain deeper than the cap stops counting", async () => {
  const files: Record<string, string> = {};
  const depth = MAX_REEXPORT_DEPTH + 5;
  for (let i = 0; i < depth; i++) {
    files[`m/${i}.ts`] = `export * from "./${i + 1}.ts";`;
  }
  files[`m/${depth}.ts`] = "/** deep */\nexport const deep = 1;";
  const result = await measureDocumentation(["m/0.ts"], reader(files));
  assertEquals(result.failure, null);
  assertEquals(result.entrypoints[0].exportedSymbols, 0);

  const shallow: Record<string, string> = {
    "m/0.ts": 'export * from "./1.ts";',
    "m/1.ts": "/** near */\nexport const near = 1;",
  };
  const near = await measureDocumentation(["m/0.ts"], reader(shallow));
  assertEquals(near.entrypoints[0].documentedSymbols, 1);
});

Deno.test("measureDocumentation: a module shared by two entrypoints is read once", async () => {
  const reads: string[] = [];
  const files: Record<string, string> = {
    "models/a.ts": 'export * from "./_lib/shared.ts";',
    "models/b.ts": 'export { x } from "./_lib/shared.ts";',
    "models/_lib/shared.ts": "/** x */\nexport const x = 1;",
  };
  const result = await measureDocumentation(
    ["models/a.ts", "models/b.ts"],
    (path) => {
      reads.push(path);
      return reader(files)(path);
    },
  );
  assertEquals(reads.sort(), [
    "models/_lib/shared.ts",
    "models/a.ts",
    "models/b.ts",
  ]);
  assertEquals(
    result.entrypoints.map((e) => e.documentedSymbols),
    [1, 1],
  );
});

Deno.test("measureDocumentation: a CRLF module doc is read like an LF one", async () => {
  const result = await measureDocumentation(
    ["models/a.ts"],
    reader({
      "models/a.ts":
        "/**\r\n * Windows.\r\n * @module\r\n */\r\nexport const a = 1;\r\n",
    }),
  );
  assertEquals(result.entrypoints[0].hasModuleDoc, true);
});

Deno.test("measureDocumentation: entrypoints in a re-export cycle measure the same in either order", async () => {
  const files: Record<string, string> = {
    "models/a.ts": 'export * from "./b.ts";\n/** a */\nexport const a = 1;\n',
    "models/b.ts": 'export * from "./a.ts";\nexport const b = 2;\n',
  };
  const forward = await measureDocumentation(
    ["models/a.ts", "models/b.ts"],
    reader(files),
  );
  const backward = await measureDocumentation(
    ["models/b.ts", "models/a.ts"],
    reader(files),
  );
  const byPath = (m: typeof forward) =>
    Object.fromEntries(m.entrypoints.map((e) => [e.path, e]));
  assertEquals(byPath(forward), byPath(backward));
  assertEquals(byPath(forward)["models/b.ts"].exportedSymbols, 2);
});

Deno.test("measureDocumentation: thousands of documented statements and overloads all count", async () => {
  const lines: string[] = [];
  for (let i = 0; i < 5_000; i++) {
    lines.push(`/** v${i} */`, `export const v${i} = ${i};`);
    lines.push(`/** o */`, `export function o(a: ${i}): void;`);
  }
  lines.push("export function o(a: number): void {}");
  const result = await measureDocumentation(
    ["models/a.ts"],
    reader({ "models/a.ts": lines.join("\n") }),
  );
  assertEquals(result.entrypoints[0].exportedSymbols, 10_001);
  assertEquals(result.entrypoints[0].documentedSymbols, 10_000);
});

Deno.test("measureDocumentation: past its work budget the measurement fails", async () => {
  const layers = 6;
  const width = 20;
  const names = 50;
  const files: Record<string, string> = {};
  for (let l = 0; l < layers; l++) {
    for (let m = 0; m < width; m++) {
      const lines: string[] = [];
      for (let k = 0; k < names; k++) {
        lines.push(`export const n${l}_${m}_${k} = 1;`);
      }
      if (l + 1 < layers) {
        for (let next = 0; next < width; next++) {
          lines.push(`export * from "./${l + 1}_${next}.ts";`);
        }
      }
      files[`m/${l}_${m}.ts`] = lines.join("\n");
    }
  }
  let reads = 0;
  const result = await measureDocumentation(["m/0_0.ts"], (path) => {
    reads++;
    return reader(files)(path);
  });
  assertEquals(
    result.failure,
    `Could not measure documentation: the archive's exports and re-exports exceed ${MAX_EXPORT_WORK} names.`,
  );
  assertEquals(result.entrypoints, []);
  assertEquals(reads <= layers * width, true);
});

Deno.test("measureDocumentation: an @module line inside a fenced example is not a module tag", async () => {
  const result = await measureDocumentation(
    ["models/a.ts"],
    reader({
      "models/a.ts":
        "/**\n * Title.\n *\n * @example\n * ```ts\n * @module\n * ```\n */\nexport const a = 1;\n",
    }),
  );
  assertEquals(result.entrypoints[0].hasModuleDoc, false);
  assertEquals(result.entrypoints[0].documentedSymbols, 1);
});
