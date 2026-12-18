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
import { join, parse } from "@std/path";
import { resolveLocalImports } from "./local_import_resolver.ts";

async function withTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("resolveLocalImports: appends .ts to extensionless imports", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    const utils = join(dir, "utils.ts");
    await Deno.writeTextFile(entry, `import { foo } from "./utils";`);
    await Deno.writeTextFile(utils, "export const foo = 1;");

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles.includes(utils), true);
  });
});

Deno.test("resolveLocalImports: preserves explicit .ts extension", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    const helper = join(dir, "helper.ts");
    await Deno.writeTextFile(entry, `import { bar } from "./helper.ts";`);
    await Deno.writeTextFile(helper, "export const bar = 2;");

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles.includes(helper), true);
  });
});

Deno.test("resolveLocalImports: preserves explicit .js extension", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    const lib = join(dir, "lib.js");
    await Deno.writeTextFile(entry, `import { baz } from "./lib.js";`);
    await Deno.writeTextFile(lib, "export const baz = 3;");

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles.includes(lib), true);
  });
});

Deno.test("resolveLocalImports: preserves explicit .json extension", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    const pkg = join(dir, "package-lock.json");
    await Deno.writeTextFile(
      entry,
      `import lock from "./package-lock.json" with { type: "json" };`,
    );
    await Deno.writeTextFile(pkg, "{}");

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles.includes(pkg), true);
  });
});

Deno.test("resolveLocalImports: preserves explicit .wasm extension", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    const wasm = join(dir, "compute.wasm");
    await Deno.writeTextFile(entry, `import mod from "./compute.wasm";`);
    await Deno.writeTextFile(wasm, "");

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles.includes(wasm), true);
  });
});

Deno.test("resolveLocalImports: does not resolve json import as .json.ts", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    const jsonTs = join(dir, "data.json.ts");
    await Deno.writeTextFile(
      entry,
      `import data from "./data.json" with { type: "json" };`,
    );
    await Deno.writeTextFile(jsonTs, "export default {};");

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles.includes(jsonTs), false);
  });
});

const ISSUE_MODULE = [
  'export const make = (name: string) => `import { x } from "./${name}.ts";`;',
  'const example = `import { x } from "./example.ts";`;',
  'export { y } from "./missing.ts";',
  "",
].join("\n");

Deno.test("resolveLocalImports: does not follow import text inside templates", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "gen.ts");
    await Deno.writeTextFile(entry, ISSUE_MODULE);
    await Deno.writeTextFile(join(dir, "example.ts"), "export const x = 1;");

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles, [entry, join(dir, "missing.ts")].sort());
  });
});

Deno.test("resolveLocalImports: does not follow import text inside a string or a comment", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      [
        `const s = 'import { a } from "./in-string.ts"';`,
        `// import { b } from "./in-comment.ts";`,
        "export const v = s;",
      ].join("\n"),
    );

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles, [entry]);
  });
});

Deno.test("resolveLocalImports: follows a real import that follows import text in a template", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      'const t = `import a`;\nimport { b } from "./real.ts";\nexport { b, t };\n',
    );

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles, [entry, join(dir, "real.ts")].sort());
  });
});

Deno.test("resolveLocalImports: follows multi-line imports after CRLF, a BOM and non-ASCII text", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      [
        "\uFEFF// héllo wörld ✓ 日本",
        "import {",
        "  a,",
        "} from './a.ts';",
        'const s = "𝒳";',
        'export { b } from "./b.ts";',
        "export const v = [a, s];",
        "",
      ].join("\r\n"),
    );

    const result = await resolveLocalImports([entry], dir);
    assertEquals(
      result.resolvedFiles,
      [entry, join(dir, "a.ts"), join(dir, "b.ts")].sort(),
    );
  });
});

Deno.test("resolveLocalImports: follows every matched import of a module that does not parse", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      [
        'import { a } from "./a.ts";',
        `const s = 'import { c } from "./c.ts"';`,
        "let = ;",
      ].join("\n"),
    );

    const result = await resolveLocalImports([entry], dir);
    assertEquals(
      result.resolvedFiles,
      [entry, join(dir, "a.ts"), join(dir, "c.ts")].sort(),
    );
  });
});

Deno.test("resolveLocalImports: still does not follow a side-effect import", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(entry, 'import "./side.ts";\nexport const v = 1;');

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles, [entry]);
  });
});

Deno.test("resolveLocalImports: a template path outside the boundary is not a skipped import", async () => {
  await withTempDir(async (dir) => {
    const sub = join(dir, "sub");
    await Deno.mkdir(sub);
    const entry = join(sub, "entry.ts");
    await Deno.writeTextFile(
      entry,
      'export const t = `import { a } from "../outside.ts";`;',
    );

    const result = await resolveLocalImports([entry], sub);
    assertEquals(result.skippedImports, []);
  });
});

Deno.test("resolveLocalImports: reads the same text by its own file's syntax", async () => {
  await withTempDir(async (dir) => {
    const source = [
      'import { a } from "./a.ts";',
      `const s: string = 'import { z } from "./z.ts"';`,
      "export const v = [a, s];",
    ].join("\n");
    const tsEntry = join(dir, "entry.ts");
    const jsEntry = join(dir, "entry.js");
    await Deno.writeTextFile(tsEntry, source);
    await Deno.writeTextFile(jsEntry, source);

    const ts = await resolveLocalImports([tsEntry], dir);
    assertEquals(ts.resolvedFiles, [tsEntry, join(dir, "a.ts")].sort());
    // A type annotation does not parse as JavaScript, so every match counts.
    const js = await resolveLocalImports([jsEntry], dir);
    assertEquals(
      js.resolvedFiles,
      [jsEntry, join(dir, "a.ts"), join(dir, "z.ts")].sort(),
    );
  });
});

Deno.test("resolveLocalImports: follows an import added to a module it read before", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "gen.ts");
    await Deno.writeTextFile(entry, ISSUE_MODULE);
    await resolveLocalImports([entry], dir);

    await Deno.writeTextFile(
      entry,
      ISSUE_MODULE + 'export { x } from "./example.ts";\n',
    );
    const result = await resolveLocalImports([entry], dir);
    assertEquals(
      result.resolvedFiles,
      [entry, join(dir, "example.ts"), join(dir, "missing.ts")].sort(),
    );
  });
});

Deno.test("resolveLocalImports: follows a real import after an unclosed quote in a comment", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      `// import x from './foo\nimport { a } from "./a.ts";\nexport { a };\n`,
    );

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles, [entry, join(dir, "a.ts")].sort());
  });
});

Deno.test("resolveLocalImports: follows from with no space before the quote, not import() or typeof import()", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      [
        'import { a } from"./a.ts";',
        'export type D = typeof import("./typed.ts");',
        'export const load = () => import("./dynamic.ts");',
        "export { a };",
      ].join("\n"),
    );

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles, [entry, join(dir, "a.ts")].sort());
  });
});

Deno.test("resolveLocalImports: follows a relative specifier written with escapes", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      String.raw`import { a } from "\x2e/a.ts";
export { b } from '\u002e\u002e/up/b.ts';
export { a };
`,
    );

    const result = await resolveLocalImports([entry], dir);
    assertEquals(result.resolvedFiles.includes(join(dir, "a.ts")), true);
    assertEquals(result.skippedImports, ["../up/b.ts"]);
  });
});

Deno.test("resolveLocalImports: a sibling directory whose name extends the boundary is outside it", async () => {
  await withTempDir(async (dir) => {
    const boundary = join(dir, "aws");
    await Deno.mkdir(join(boundary, "models"), { recursive: true });
    await Deno.mkdir(join(dir, "aws-ec2", "models"), { recursive: true });
    const entry = join(boundary, "models", "m.ts");
    const sibling = join(dir, "aws-ec2", "models", "x.ts");
    const beyond = join(dir, "aws-ec2", "models", "y.ts");
    await Deno.writeTextFile(
      entry,
      `import { x } from "../../aws-ec2/models/x.ts";`,
    );
    await Deno.writeTextFile(sibling, `import { y } from "./y.ts";`);
    await Deno.writeTextFile(beyond, "export const y = 1;");

    const result = await resolveLocalImports([entry], boundary);
    assertEquals(result.resolvedFiles, [entry]);
    assertEquals(result.skippedImports, ["../../aws-ec2/models/x.ts"]);
  });
});

Deno.test("resolveLocalImports: a filesystem root boundary still contains everything", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "entry.ts");
    const utils = join(dir, "utils.ts");
    await Deno.writeTextFile(entry, `import { foo } from "./utils.ts";`);
    await Deno.writeTextFile(utils, "export const foo = 1;");

    const result = await resolveLocalImports([entry], parse(entry).root);
    assertEquals(result.resolvedFiles.includes(utils), true);
    assertEquals(result.skippedImports, []);
  });
});
