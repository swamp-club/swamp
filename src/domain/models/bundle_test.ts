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

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, toFileUrl } from "@std/path";
import { waitFor, withMockedCommand } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { UserError } from "../errors.ts";
import {
  bundleExtension,
  BundleTimeoutError,
  denoProjectArgs,
  fixCjsEsmInterop,
  groupStaleLockfiles,
  installZodGlobal,
  isEsbuildInstallRace,
  isExpectedBundleFailure,
  isStaleLockfile,
  isZod3Specifier,
  isZod4Specifier,
  rejectZodV3Imports,
  rewriteZodImports,
  runFirstAlone,
  sanitizeDataUrlError,
  sharedZodTargets,
  StaleLockfileError,
  staleLockfileError,
  staleLockfileInstallCommand,
  uint8ArrayToBase64,
  zod4SpecifiersReachedFrom,
} from "./bundle.ts";

const DENO_PATH = Deno.execPath();

async function withTempFile(
  content: string,
  fn: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  const path = join(dir, "test_ext.ts");
  await Deno.writeTextFile(path, content);
  try {
    await fn(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function importBundled(
  js: string,
): Promise<Record<string, unknown>> {
  installZodGlobal();
  const rewritten = rewriteZodImports(js);
  const encoded = uint8ArrayToBase64(new TextEncoder().encode(rewritten));
  return await import(`data:application/javascript;base64,${encoded}`);
}

Deno.test("bundleExtension transpiles TypeScript to valid JS", async () => {
  const tsCode = `
import { z } from "npm:zod@4";

interface Config {
  name: string;
  value?: number;
}

function greet<T extends Config>(config: T): string {
  return config.name;
}

const schema = z.object({ message: z.string() });

export const model = {
  type: greet({ name: "test" }),
  schema,
};
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);

    assertEquals(js.includes("interface Config"), false);
    assertEquals(js.includes(": string"), false);
    assertEquals(js.includes("<T extends"), false);

    const mod = await importBundled(js);
    assertEquals((mod.model as { type: string }).type, "test");
  });
});

Deno.test("bundleExtension externalizes zod imports", async () => {
  const tsCode = `
import { z } from "npm:zod@4";

export const schema = z.object({ name: z.string() });
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);

    assertEquals(js.length < 10_000, true);
  });
});

Deno.test("bundleExtension inlines non-zod npm packages", async () => {
  const tsCode = `
import { z } from "npm:zod@4";
import { parse, stringify } from "npm:yaml@2.7.1";

const ConfigSchema = z.object({
  data: z.string(),
});

export const model = {
  type: "@test/yaml-model",
  version: "2026.01.01.1",
  schema: ConfigSchema,
  transform: (input: string) => {
    const parsed = parse(input);
    return stringify(parsed);
  },
};
`;

  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  const path = join(dir, "test_ext.ts");
  await Deno.writeTextFile(path, tsCode);
  try {
    const js = await bundleExtension(path, DENO_PATH);

    assertEquals(js.length > 0, true);

    assertEquals(
      js.length > 10_000,
      true,
      "yaml should be inlined into the bundle, making it larger than 10KB",
    );

    let lockExists = true;
    try {
      await Deno.stat(join(dir, "deno.lock"));
    } catch {
      lockExists = false;
    }
    assertEquals(
      lockExists,
      false,
      "deno.lock should not be created in the source directory",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bundleExtension produces importable module with working zod instanceof", async () => {
  const tsCode = `
import { z } from "npm:zod@4";

export const schema = z.object({ message: z.string() });
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);
    const mod = await importBundled(js);

    assertEquals(mod.schema instanceof z.ZodType, true);

    const parsed = (mod.schema as z.ZodObject<{ message: z.ZodString }>).parse({
      message: "hello",
    });
    assertEquals(parsed, { message: "hello" });
  });
});

Deno.test("bundleExtension produces module where z.toJSONSchema works", async () => {
  const tsCode = `
import { z } from "npm:zod@4";

export const schema = z.object({ id: z.string(), data: z.unknown() });
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);
    const mod = await importBundled(js);

    assertEquals(mod.schema instanceof z.ZodType, true);

    const jsonSchema = z.toJSONSchema(mod.schema as z.ZodTypeAny);
    assertEquals(jsonSchema.type, "object");
  });
});

Deno.test("rewriteZodImports rewrites named imports", () => {
  const input = `import { z } from "npm:zod@4";`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const { z } = globalThis.__swamp_zod;`);
});

Deno.test("rewriteZodImports rewrites aliased imports", () => {
  const input = `import { z as z2 } from "npm:zod@4";`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const { z: z2 } = globalThis.__swamp_zod;`);
});

Deno.test("rewriteZodImports rewrites star imports", () => {
  const input = `import * as zod from "npm:zod@4";`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const zod = globalThis.__swamp_zod;`);
});

Deno.test("rewriteZodImports rewrites unversioned npm:zod", () => {
  const input = `import { z } from "npm:zod";`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const { z } = globalThis.__swamp_zod;`);
});

Deno.test("rewriteZodImports rewrites multiple zod imports", () => {
  const input = [
    `import { z as z2 } from "npm:zod@4";`,
    `import { z } from "npm:zod@4";`,
    `console.log(z, z2);`,
  ].join("\n");
  const result = rewriteZodImports(input);
  const expected = [
    `const { z: z2 } = globalThis.__swamp_zod;`,
    `const { z } = globalThis.__swamp_zod;`,
    `console.log(z, z2);`,
  ].join("\n");
  assertEquals(result, expected);
});

Deno.test("rewriteZodImports rewrites bare zod specifier", () => {
  const input = `import { z } from "zod";`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const { z } = globalThis.__swamp_zod;`);
});

Deno.test("rewriteZodImports rewrites bare zod star import", () => {
  const input = `import * as zod from "zod";`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const zod = globalThis.__swamp_zod;`);
});

Deno.test("rewriteZodImports rewrites bare aliased zod specifier", () => {
  const input = `import { z as z2 } from "zod";`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const { z: z2 } = globalThis.__swamp_zod;`);
});

Deno.test("rewriteZodImports leaves non-zod imports untouched", () => {
  const input = `import { parse } from "npm:yaml@2";`;
  const result = rewriteZodImports(input);
  assertEquals(result, input);
});

Deno.test("rewriteZodImports is idempotent", () => {
  const input = `import { z } from "npm:zod@4";`;
  const first = rewriteZodImports(input);
  const second = rewriteZodImports(first);
  assertEquals(first, second);
});

Deno.test("rewriteZodImports handles single-quoted specifiers", () => {
  const input = `import { z } from 'npm:zod@4';`;
  const result = rewriteZodImports(input);
  assertEquals(result, `const { z } = globalThis.__swamp_zod;`);
});

const REAL_ZOD_IMPORT = `import { z } from "npm:zod@4";`;
const REWRITTEN_ZOD_IMPORT = `const { z } = globalThis.__swamp_zod;`;

// each entry is a line of JS carrying zod import text as data, not as an import
// declaration
const ZOD_IMPORT_TEXT_AS_DATA: Record<string, string> = {
  "a template literal": 'export const t = `import { z } from "npm:zod@4";\n`;',
  "a double-quoted string":
    `export const t = "import { z } from 'npm:zod@4';";`,
  "a single-quoted string": `export const t = 'import { z } from "zod";';`,
  "a line comment": `// import { z } from "npm:zod@4";`,
  "a block comment": `/* import * as zod from "npm:zod@4"; */`,
  "a regex literal": `export const t = /import { z } from "zod"/;`,
  "an aliased import in a template":
    'export const t = `import { z as z2 } from "npm:zod@4";`;',
  "a star import in a template":
    'export const t = `import * as zod from "npm:zod";`;',
};

for (const [where, line] of Object.entries(ZOD_IMPORT_TEXT_AS_DATA)) {
  Deno.test(`rewriteZodImports: leaves import text inside ${where} untouched`, () => {
    const result = rewriteZodImports(`${REAL_ZOD_IMPORT}\n${line}\n`);
    assertEquals(result, `${REWRITTEN_ZOD_IMPORT}\n${line}\n`);
  });

  Deno.test(`rewriteZodImports: returns the input unchanged when the only import text is inside ${where}`, () => {
    const input = `${line}\nexport const n = 1;\n`;
    assertEquals(rewriteZodImports(input), input);
  });
}

Deno.test("rewriteZodImports: rewrites imports that follow other statements", () => {
  const input = [
    `import { parse } from "npm:yaml@2";`,
    `var a = 1;`,
    `import * as zod from "npm:zod@4";`,
    `import { z as z2 } from "zod";`,
    `console.log(a, parse, zod, z2);`,
  ].join("\n");
  const expected = [
    `import { parse } from "npm:yaml@2";`,
    `var a = 1;`,
    `const zod = globalThis.__swamp_zod;`,
    `const { z: z2 } = globalThis.__swamp_zod;`,
    `console.log(a, parse, zod, z2);`,
  ].join("\n");
  assertEquals(rewriteZodImports(input), expected);
});

Deno.test("rewriteZodImports: is idempotent when import text remains inside a template", () => {
  const input = REAL_ZOD_IMPORT + "\n" +
    ZOD_IMPORT_TEXT_AS_DATA["a template literal"];
  const first = rewriteZodImports(input);
  assertEquals(rewriteZodImports(first), first);
});

Deno.test("rewriteZodImports: throws rather than guess when zod import text is in a bundle that does not parse", () => {
  const input = `${REAL_ZOD_IMPORT}\nconst = ;\n`;
  const error = assertThrows(
    () => rewriteZodImports(input, "/repo/.swamp/bundles/ab12/gen.js"),
    UserError,
  );
  assertEquals(error.code, "bundle_parse_failed");
  assertStringIncludes(
    error.message,
    "Cannot load the extension at /repo/.swamp/bundles/ab12/gen.js: its bundle",
  );
  assertStringIncludes(error.message, "A cached bundle may be damaged");
  assertStringIncludes(error.message, "swamp issue bug");
});

Deno.test("rewriteZodImports: the parse error reads cleanly when the bundle path is unknown", () => {
  const input = `${REAL_ZOD_IMPORT}\nconst = ;\n`;
  const error = assertThrows(() => rewriteZodImports(input), UserError);
  assertStringIncludes(error.message, "Cannot load the extension: its bundle ");
});

Deno.test("rejectZodV3Imports: names the bundle when it does not parse", () => {
  const input = `import { z } from "npm:zod@3";\nconst = ;\n`;
  const error = assertThrows(
    () => rejectZodV3Imports(input, "/repo/extensions/models/gen.ts"),
    UserError,
  );
  assertEquals(error.code, "bundle_parse_failed");
  assertStringIncludes(error.message, "/repo/extensions/models/gen.ts");
});

// Syntax Babel only parses with a plugin enabled. A bundle using it beside a
// zod import must still be rewritten, not rejected as unparseable.
const PLUGIN_GATED_SYNTAX: Record<string, string> = {
  "import attributes": `import j from "./a.json" with { type: "json" };`,
  "a using declaration": `{ using r = f(); }`,
  "a decorated accessor": `@d class A { @e accessor x = 1; }`,
  "a source phase import": `import source w from "./a.wasm";`,
  "a dynamic source phase import": `const w = await import.source("./a.wasm");`,
  "a deferred import": `import defer * as m from "./m.js";`,
  "a dynamic deferred import": `const m = await import.defer("./m.js");`,
};

for (const [syntax, line] of Object.entries(PLUGIN_GATED_SYNTAX)) {
  Deno.test(`rewriteZodImports: rewrites a bundle that uses ${syntax}`, () => {
    const result = rewriteZodImports(`${line}\n${REAL_ZOD_IMPORT}\n`);
    assertEquals(result, `${line}\n${REWRITTEN_ZOD_IMPORT}\n`);
  });
}

Deno.test("rewriteZodImports: does not parse a bundle with no zod import text", () => {
  const input = `const = ;\n`;
  assertEquals(rewriteZodImports(input), input);
});

Deno.test("bundleExtension: keeps zod import text inside a template literal", async () => {
  const template =
    'import { z } from "npm:zod@4";\nexport const x = z.string();\n';
  const tsCode = `
import { z } from "npm:zod@4";

export const TEMPLATE = \`${template}\`;
export const schema = z.object({ text: z.string() });
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);
    const mod = await importBundled(js);
    assertEquals(mod.TEMPLATE, template);
    assertEquals(mod.schema instanceof z.ZodType, true);
  });
});

Deno.test("rejectZodV3Imports: throws on zod@3 named import", () => {
  const input = `import { z } from "npm:zod@3.23.8";`;
  assertThrows(
    () => rejectZodV3Imports(input),
    Error,
    "Zod v3",
  );
});

Deno.test("rejectZodV3Imports: throws on zod@3 star import", () => {
  const input = `import * as zod from "npm:zod@3";`;
  assertThrows(
    () => rejectZodV3Imports(input),
    Error,
    "Swamp requires Zod v4",
  );
});

Deno.test("rejectZodV3Imports: allows zod@4 import", () => {
  const input = `import { z } from "npm:zod@4.3.6";`;
  rejectZodV3Imports(input);
});

Deno.test("rejectZodV3Imports: allows unversioned zod import", () => {
  const input = `import { z } from "zod";`;
  rejectZodV3Imports(input);
});

Deno.test("rewriteZodImports: leaves zod@3 imports untouched", () => {
  const input = `import { z } from "npm:zod@3.22.4";`;
  const result = rewriteZodImports(input);
  assertEquals(result, input);
});

Deno.test("isZod4Specifier: accepts every spelling that admits only zod 4", () => {
  for (
    const spec of [
      "zod",
      "npm:zod",
      "npm:zod@4",
      "npm:zod@4.3.6",
      "npm:zod@^4",
      "npm:zod@^4.1.0",
      "npm:zod@~4.2",
      "npm:zod@4.x",
      "npm:zod@>=4.1 <5",
      "npm:zod@4.3.6/v4",
      "npm:zod@^4.1/v4",
    ]
  ) {
    assertEquals(isZod4Specifier(spec), true, spec);
  }
});

Deno.test("isZod4Specifier: rejects zod 3, ranges that leave 4.x, and other packages", () => {
  for (
    const spec of [
      "npm:zod@3.23.8",
      "npm:zod@^3",
      "npm:zod@>=3 <5",
      "npm:zod@*",
      "npm:zod@latest",
      "npm:zod@5",
      "npm:zodiac@4",
      "npm:zod-to-json-schema@4",
      "jsr:@zod/zod@4",
      "npm:zod@3.25.0/v4",
      "zod/v4",
      "npm:zod@4.3.6/v4/core",
      "npm:zod@^4/mini",
    ]
  ) {
    assertEquals(isZod4Specifier(spec), false, spec);
  }
});

Deno.test("isZod3Specifier: accepts only spellings that admit only zod 3", () => {
  assertEquals(isZod3Specifier("npm:zod@3"), true);
  assertEquals(isZod3Specifier("npm:zod@^3.22"), true);
  assertEquals(isZod3Specifier("npm:zod@~3.23.0"), true);
  assertEquals(isZod3Specifier("zod"), false);
  assertEquals(isZod3Specifier("npm:zod@^4"), false);
  assertEquals(isZod3Specifier("npm:zod@>=3 <5"), false);
});

Deno.test("rewriteZodImports: rewrites ranged zod 4 imports", () => {
  assertEquals(
    rewriteZodImports(`import { z } from "npm:zod@^4.1.0";`),
    `const { z } = globalThis.__swamp_zod;`,
  );
  assertEquals(
    rewriteZodImports(`import * as zod from "npm:zod@~4.2";`),
    `const zod = globalThis.__swamp_zod;`,
  );
});

Deno.test("rewriteZodImports: rewrites a zod 4 import with a subpath, as before", () => {
  assertEquals(
    rewriteZodImports(`import { z } from "npm:zod@4.3.6/v4";`),
    `const { z } = globalThis.__swamp_zod;`,
  );
});

Deno.test("rewriteZodImports: still rewrites a pinned zod 4 subpath an older swamp externalized", () => {
  assertEquals(
    rewriteZodImports(`import { z } from "npm:zod@4.3.6/v4/core";`),
    `const { z } = globalThis.__swamp_zod;`,
  );
});

Deno.test("rewriteZodImports: leaves a ranged zod 3 import untouched", () => {
  const input = `import { z } from "npm:zod@^3.22.4";`;
  assertEquals(rewriteZodImports(input), input);
});

Deno.test("rejectZodV3Imports: throws on a ranged zod 3 import", () => {
  assertThrows(
    () => rejectZodV3Imports(`import { z } from "npm:zod@^3.22";`),
    Error,
    "Swamp requires Zod v4",
  );
});

Deno.test("rejectZodV3Imports: allows a ranged zod 4 import", () => {
  rejectZodV3Imports(`import { z } from "npm:zod@^4.1";`);
});

Deno.test("bundleExtension: keeps ranged zod 4 external in a module the entry point imports", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  try {
    await Deno.mkdir(join(dir, "lib"));
    await Deno.writeTextFile(
      join(dir, "lib", "schema.ts"),
      `import { z } from "npm:zod@^4.1.0";\nexport const schema = z.object({ id: z.string() });\n`,
    );
    const entry = join(dir, "ext.ts");
    await Deno.writeTextFile(
      entry,
      `export { schema } from "./lib/schema.ts";\n`,
    );
    const js = await bundleExtension(entry, DENO_PATH);
    assertEquals(js.length < 10_000, true);
    const mod = await importBundled(js);
    assertEquals(mod.schema instanceof z.ZodType, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bundleExtension: keeps a zod 4 range with spaces external in an imported module", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  try {
    await Deno.mkdir(join(dir, "lib"));
    await Deno.writeTextFile(
      join(dir, "lib", "schema.ts"),
      `import { z } from "npm:zod@>=4.1 <5";\nexport const schema = z.string();\n`,
    );
    const entry = join(dir, "ext.ts");
    await Deno.writeTextFile(
      entry,
      `export { schema } from "./lib/schema.ts";\n`,
    );
    const js = await bundleExtension(entry, DENO_PATH);
    assertEquals(js.length < 10_000, true);
    const mod = await importBundled(js);
    assertEquals(mod.schema instanceof z.ZodType, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("zod4SpecifiersReachedFrom: collects zod 4 spellings across relative imports, once each", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  try {
    await Deno.mkdir(join(dir, "lib", "deep"), { recursive: true });
    const entry = join(dir, "ext.ts");
    await Deno.writeTextFile(
      entry,
      [
        'import { z } from "npm:zod@4.3.6";',
        'import "./lib/a.ts";',
        'export * from "./lib/b.ts";',
        'const lazy = () => import("./lib/deep/c.ts");',
        '// import { z } from "npm:zod@~4.9";',
        'const t = `import { z } from "npm:zod@^4.8"`;',
        'import { ms } from "npm:ms@2";',
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(dir, "lib", "a.ts"),
      'import { z } from "npm:zod@^4.1";\nimport "../ext.ts";\n',
    );
    await Deno.writeTextFile(
      join(dir, "lib", "b.ts"),
      'import { z } from "npm:zod@^3.22";\nimport { y } from "npm:zod@^4 || ^3";\n',
    );
    await Deno.writeTextFile(
      join(dir, "lib", "deep", "c.ts"),
      'export { z } from "npm:zod@>=4.1 <5";\nimport { v } from "npm:zod@4.3.6/v4";\nimport d from "./d.json" with { type: "json" };\n',
    );
    assertEquals(await zod4SpecifiersReachedFrom(entry), [
      "npm:zod@4.3.6",
      "npm:zod@4.3.6/v4",
      "npm:zod@>=4.1 <5",
      "npm:zod@^4.1",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("zod4SpecifiersReachedFrom: skips a relative import that does not exist", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  try {
    const entry = join(dir, "ext.ts");
    await Deno.writeTextFile(
      entry,
      'import "./missing.ts";\nimport { z } from "npm:zod@^4";\n',
    );
    assertEquals(await zod4SpecifiersReachedFrom(entry), ["npm:zod@^4"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bundleExtension: externalizes a bare zod the deno.json maps to a zod 4 range", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  try {
    const config = join(dir, "deno.json");
    await Deno.writeTextFile(
      config,
      JSON.stringify({ imports: { zod: "npm:zod@^4.1.0" } }),
    );
    const entry = join(dir, "ext.ts");
    await Deno.writeTextFile(
      entry,
      `import { z } from "zod";\nexport const schema = z.string();\n`,
    );
    const js = await bundleExtension(entry, DENO_PATH, {
      denoConfigPath: config,
      readOnlyLock: {},
    });
    assertEquals(js.length < 10_000, true);
    const mod = await importBundled(js);
    assertEquals(mod.schema instanceof z.ZodType, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bundleExtension: externalizes a bare zod a deno.jsonc maps through an importMap file (swamp-club#3612)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  try {
    const config = join(dir, "deno.jsonc");
    await Deno.writeTextFile(
      config,
      '// project config\n{ "importMap": "./import_map.json", }\n',
    );
    await Deno.writeTextFile(
      join(dir, "import_map.json"),
      JSON.stringify({ imports: { zod: "npm:zod@^4.1.0" } }),
    );
    const entry = join(dir, "ext.ts");
    await Deno.writeTextFile(
      entry,
      `import { z } from "zod";\nexport const schema = z.string();\n`,
    );
    const js = await bundleExtension(entry, DENO_PATH, {
      denoConfigPath: config,
      readOnlyLock: {},
    });
    assertEquals(js.length < 10_000, true);
    const mod = await importBundled(js);
    assertEquals(mod.schema instanceof z.ZodType, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bundleExtension: a deno.json beside a package.json with no node_modules still keeps a bare zod external (swamp-club#3612)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  try {
    const config = join(dir, "deno.json");
    await Deno.writeTextFile(
      config,
      JSON.stringify({ imports: { zod: "npm:zod@4" } }),
    );
    // A package.json puts Deno in manual node_modules mode; with nothing
    // installed, the first graph read cannot find zod.
    await Deno.writeTextFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "x", dependencies: { zod: "^4.0.0" } }),
    );
    const entry = join(dir, "ext.ts");
    await Deno.writeTextFile(
      entry,
      `import { z } from "zod";\nexport const schema = z.string();\n`,
    );
    const js = await bundleExtension(entry, DENO_PATH, {
      denoConfigPath: config,
      readOnlyLock: {},
    });
    assertEquals(js.length < 10_000, true);
    const mod = await importBundled(js);
    assertEquals(mod.schema instanceof z.ZodType, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("uint8ArrayToBase64 matches btoa for small input", () => {
  const text = "hello world";
  const bytes = new TextEncoder().encode(text);
  const expected = btoa(text);
  assertEquals(uint8ArrayToBase64(bytes), expected);
});

Deno.test("uint8ArrayToBase64 handles empty input", () => {
  assertEquals(uint8ArrayToBase64(new Uint8Array(0)), btoa(""));
});

Deno.test("fixCjsEsmInterop rewrites __toESM to always set default", () => {
  const input =
    `var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(\n  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,\n  mod\n));`;
  const result = fixCjsEsmInterop(input);
  assertEquals(result.includes("isNodeMode ||"), false);
  assertEquals(result.includes("__esModule"), false);
  assertEquals(
    result.includes(
      `__defProp(target, "default", { value: mod, enumerable: true })`,
    ),
    true,
  );
  assertEquals(result.includes(": target,"), false);
});

Deno.test("fixCjsEsmInterop is idempotent", () => {
  const input =
    `var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(\n  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,\n  mod\n));`;
  const first = fixCjsEsmInterop(input);
  const second = fixCjsEsmInterop(first);
  assertEquals(first, second);
});

Deno.test("fixCjsEsmInterop leaves non-matching code untouched", () => {
  const input = `const x = 42; console.log("hello");`;
  assertEquals(fixCjsEsmInterop(input), input);
});

Deno.test("sanitizeDataUrlError truncates base64 data URLs", () => {
  const longBase64 = "A".repeat(200);
  const error =
    `Error: The argument 'filename' must be a file URL. Received data:application/javascript;base64,${longBase64}`;
  const result = sanitizeDataUrlError(error);
  assertEquals(
    result,
    `Error: The argument 'filename' must be a file URL. Received data:application/javascript;base64,[truncated]`,
  );
});

Deno.test("sanitizeDataUrlError leaves short errors untouched", () => {
  const error = "Error: something went wrong";
  assertEquals(sanitizeDataUrlError(error), error);
});

Deno.test("bundleExtension resolves and inlines jsr: specifiers", async () => {
  // network-dependent; guards the first-class jsr: contract: deno bundle
  // resolves jsr: without an import map and inlines the fetched source
  const tsCode = `
import { z } from "npm:zod@4";
import { parse } from "jsr:@std/semver@1.0.8";

const schema = z.object({ version: z.string() });

export const model = {
  type: "@test/jsr-inlining",
  schema,
  major: (v: string) => parse(v).major,
};
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);

    assertEquals(
      js.includes('from "jsr:'),
      false,
      "jsr: specifier should be resolved, not passed through",
    );

    assertEquals(
      js.includes("deno:https://jsr.io/@std/semver"),
      true,
      "bundle should contain inlined jsr source with deno:https://jsr.io header",
    );
  });
});

Deno.test("bundleExtension resolves and inlines https: specifiers", async () => {
  // network-dependent; https: is resolved and inlined by deno bundle just like
  // jsr: and npm:
  const tsCode = `
import { z } from "npm:zod@4";
import { delay } from "https://deno.land/std@0.224.0/async/delay.ts";

export const model = {
  type: "@test/https-inlining",
  schema: z.object({}),
  wait: async () => { await delay(1); },
};
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);

    assertEquals(
      js.includes('from "https:'),
      false,
      "https: specifier should be resolved, not passed through",
    );

    assertEquals(
      js.includes("deno:https://deno.land/std"),
      true,
      "bundle should contain inlined https source with deno:https://deno.land header",
    );
  });
});

Deno.test("rewriteZodImports leaves jsr: inlined content untouched", async () => {
  // the rewriteZodImports regex is zod-specific and must not match jsr:
  // identifiers in inlined source
  const tsCode = `
import { z } from "npm:zod@4";
import { parse } from "jsr:@std/semver@1.0.8";

export const schema = z.object({ version: z.string() });
export const check = (v: string) => parse(v).major;
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);
    const rewritten = rewriteZodImports(js);

    assertEquals(
      rewritten.includes("globalThis.__swamp_zod"),
      true,
      "rewriteZodImports should rewrite zod import",
    );
    assertEquals(
      rewritten.includes('from "npm:zod'),
      false,
      "no npm:zod import should remain after rewrite",
    );

    assertEquals(
      rewritten.includes("deno:https://jsr.io/@std/semver"),
      true,
      "jsr inlined source must survive the zod rewrite",
    );
  });
});

Deno.test("bundleExtension uses deno.json config when denoConfigPath provided", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_test_" });
  const tsPath = join(dir, "test_ext.ts");
  const denoJsonPath = join(dir, "deno.json");

  await Deno.writeTextFile(
    denoJsonPath,
    JSON.stringify({
      imports: {
        "zod": "npm:zod@4",
      },
    }),
  );

  await Deno.writeTextFile(
    tsPath,
    'import { z } from "zod";\n\nexport const schema = z.object({ name: z.string() });\n',
  );

  try {
    const js = await bundleExtension(tsPath, DENO_PATH, {
      denoConfigPath: denoJsonPath,
    });
    assertEquals(js.length > 0, true);

    const mod = await importBundled(js);
    assertEquals(mod.schema instanceof z.ZodType, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("uint8ArrayToBase64 handles large input without stack overflow", () => {
  const size = 1_000_000;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = i % 256;
  }
  const result = uint8ArrayToBase64(bytes);
  assertEquals(typeof result, "string");
  assertEquals(result.length > 0, true);
});

Deno.test("bundleExtension returns minimal module for type-only files", async () => {
  const tsCode = `
// A type-only file — all declarations are erased at compile time.
export interface Config {
  name: string;
  value?: number;
}

export type Status = "running" | "stopped";
`;

  await withTempFile(tsCode, async (path) => {
    const js = await bundleExtension(path, DENO_PATH);

    assertEquals(js, "export {};\n");
  });
});

Deno.test("isExpectedBundleFailure: returns true for bare specifiers without deno.json", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_expected_test_" });
  const extDir = repoDir + "/extensions/models/myext";
  await Deno.mkdir(extDir, { recursive: true });
  try {
    const source = `import { z } from "zod";\nexport const x = z;`;
    const filePath = extDir + "/model.ts";
    await Deno.writeTextFile(filePath, source);
    assertEquals(isExpectedBundleFailure(filePath, repoDir), true);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("isExpectedBundleFailure: returns false when deno.json exists", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_expected_test_" });
  const extDir = repoDir + "/extensions/models/myext";
  await Deno.mkdir(extDir, { recursive: true });
  try {
    const source = `import { z } from "zod";\nexport const x = z;`;
    const filePath = extDir + "/model.ts";
    await Deno.writeTextFile(filePath, source);
    await Deno.writeTextFile(extDir + "/deno.json", "{}");
    assertEquals(isExpectedBundleFailure(filePath, repoDir), false);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("isExpectedBundleFailure: returns false for npm-only imports without deno.json", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_expected_test_" });
  const extDir = repoDir + "/extensions/models/myext";
  await Deno.mkdir(extDir, { recursive: true });
  try {
    const source = `import { z } from "npm:zod@4";\nexport const x = z;`;
    const filePath = extDir + "/model.ts";
    await Deno.writeTextFile(filePath, source);
    assertEquals(isExpectedBundleFailure(filePath, repoDir), false);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("isExpectedBundleFailure: returns false for generated imports without deno.json", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_expected_test_" });
  const extDir = repoDir + "/extensions/models/myext";
  await Deno.mkdir(extDir, { recursive: true });
  try {
    // codegen only: the module has no bare specifiers, so a rebundle failure is
    // real and must not be silenced by the cache
    const source =
      `export const script = \`import * as s from "\${pkg}";\`;\nexport const x = 1;`;
    const filePath = extDir + "/model.ts";
    await Deno.writeTextFile(filePath, source);
    assertEquals(isExpectedBundleFailure(filePath, repoDir), false);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("rejectZodV3Imports: ignores zod@3 import text inside a template literal", () => {
  const input = REAL_ZOD_IMPORT +
    '\nexport const t = `import { z } from "npm:zod@3.23.8";`;\n';
  rejectZodV3Imports(input);
});

Deno.test("rejectZodV3Imports: throws on a zod@3 import beside zod@3 text in a template", () => {
  const input = 'export const t = `import { z } from "npm:zod@3";`;\n' +
    `import { z } from "npm:zod@3.23.8";\n`;
  assertThrows(() => rejectZodV3Imports(input), Error, "npm:zod@3.23.8");
});

Deno.test("runFirstAlone: a later call waits until the first call for its key settles", async () => {
  const gates = new Map<string, Promise<boolean>>();
  const first = Promise.withResolvers<void>();
  const started: string[] = [];
  const a = runFirstAlone(gates, "cache", async () => {
    started.push("a");
    await first.promise;
  });
  const b = runFirstAlone(gates, "cache", () => {
    started.push("b");
    return Promise.resolve();
  });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(started, ["a"]);
  first.resolve();
  await Promise.all([a, b]);
  assertEquals(started, ["a", "b"]);
});

Deno.test("runFirstAlone: once the first call succeeds, later calls run side by side", async () => {
  const gates = new Map<string, Promise<boolean>>();
  await runFirstAlone(gates, "cache", () => Promise.resolve());
  const held = Promise.withResolvers<void>();
  let running = 0;
  let peak = 0;
  const call = () =>
    runFirstAlone(gates, "cache", async () => {
      running++;
      peak = Math.max(peak, running);
      await held.promise;
      running--;
    });
  const calls = [call(), call()];
  await waitFor(() => running === 2, "both calls running");
  held.resolve();
  await Promise.all(calls);
  assertEquals(peak, 2);
});

Deno.test("runFirstAlone: a different key is not held back", async () => {
  const gates = new Map<string, Promise<boolean>>();
  const first = Promise.withResolvers<void>();
  const a = runFirstAlone(gates, "one", () => first.promise);
  let otherRan = false;
  await runFirstAlone(gates, "two", () => {
    otherRan = true;
    return Promise.resolve();
  });
  assertEquals(otherRan, true);
  first.resolve();
  await a;
});

Deno.test("runFirstAlone: a failed first call lets the next caller go first", async () => {
  const gates = new Map<string, Promise<boolean>>();
  const first = Promise.withResolvers<void>();
  const a = runFirstAlone(gates, "cache", () => first.promise);
  const second = Promise.withResolvers<void>();
  const started: string[] = [];
  const b = runFirstAlone(gates, "cache", async () => {
    started.push("b");
    await second.promise;
  });
  const c = runFirstAlone(gates, "cache", () => {
    started.push("c");
    return Promise.resolve();
  });
  first.reject(new Error("spawn failed"));
  await assertRejects(() => a, Error, "spawn failed");
  await waitFor(() => started.length > 0, "a caller to start");
  assertEquals(started, ["b"], "b runs alone in the failed call's place");
  second.resolve();
  await Promise.all([b, c]);
  assertEquals(started, ["b", "c"]);
});

Deno.test("runFirstAlone: a first result that succeeded rejects lets the next caller go first", async () => {
  const gates = new Map<string, Promise<boolean>>();
  const first = Promise.withResolvers<string>();
  const a = runFirstAlone(gates, "cache", () => first.promise, {
    succeeded: (result) => result === "installed",
  });
  const second = Promise.withResolvers<string>();
  const started: string[] = [];
  const b = runFirstAlone(gates, "cache", async () => {
    started.push("b");
    return await second.promise;
  });
  const c = runFirstAlone(gates, "cache", () => {
    started.push("c");
    return Promise.resolve("installed");
  });
  first.resolve("lost the race");
  assertEquals(await a, "lost the race", "the caller still gets its result");
  await waitFor(() => started.length > 0, "a caller to start");
  assertEquals(started, ["b"], "b runs alone in the failed call's place");
  second.resolve("installed");
  await Promise.all([b, c]);
  assertEquals(started, ["b", "c"]);
});

Deno.test("runFirstAlone: an abort ends a wait behind the first call", async () => {
  const gates = new Map<string, Promise<boolean>>();
  const first = Promise.withResolvers<void>();
  const a = runFirstAlone(gates, "cache", () => first.promise);
  const controller = new AbortController();
  let ran = false;
  const b = runFirstAlone(gates, "cache", () => {
    ran = true;
    return Promise.resolve();
  }, { signal: controller.signal });
  controller.abort(new Error("shutting down"));
  await assertRejects(() => b, Error, "shutting down");
  assertEquals(ran, false);
  first.resolve();
  await a;
});

const RACE_OUTPUT =
  "error: failed to copy esbuild binary from /c/npm/esbuild " +
  "to /c/dl/esbuild-0.25.5-1/.esbuild-1.tmp (os error 2)";

/**
 * fake `deno bundle` that writes the -o file or answers with the esbuild
 * install race while loses() holds; holdUntilPeak makes each run wait until
 * that many overlap
 */
function fakeBundler(loses: () => boolean, holdUntilPeak?: number) {
  const state = { running: 0, peak: 0, runs: 0 };
  const handler = async (_cmd: string, args: string[]) => {
    state.runs++;
    state.running++;
    state.peak = Math.max(state.peak, state.running);
    if (holdUntilPeak === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    } else {
      // Reads peak, not running: a run that passed its wait may already
      // have finished.
      await waitFor(
        () => state.peak >= holdUntilPeak,
        `${holdUntilPeak} bundles running at once`,
      );
    }
    state.running--;
    if (loses()) return { stdout: "", stderr: RACE_OUTPUT, code: 1 };
    await Deno.writeTextFile(
      args[args.indexOf("-o") + 1],
      "export const bundled = 1;\n",
    );
    return { stdout: "", code: 0 };
  };
  return { state, handler };
}

Deno.test("bundleExtension: a bundle that loses an esbuild install race is retried once", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    let lost = 0;
    const { state, handler } = fakeBundler(() => lost++ === 0);
    const { result } = await withMockedCommand(
      handler,
      () =>
        bundleExtension(path, DENO_PATH, {
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
        }),
    );
    assertStringIncludes(result, "bundled");
    assertEquals(state.runs, 2);
  });
});

Deno.test("bundleExtension: an error other than the esbuild race is not retried", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    const { calls } = await withMockedCommand(
      [{ stdout: "", stderr: "error: Module not found", code: 1 }],
      async () => {
        await assertRejects(
          () =>
            bundleExtension(path, DENO_PATH, {
              env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
            }),
          Error,
          "Module not found",
        );
      },
    );
    assertEquals(calls.length, 1);
  });
});

Deno.test("bundleExtension: no bundle on the same cache starts beside the first one or its retry", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    let lost = 0;
    const { state, handler } = fakeBundler(() => lost++ === 0);
    const env = { DENO_DIR: `/cache-${crypto.randomUUID()}` };
    await withMockedCommand(handler, async () => {
      const first = bundleExtension(path, DENO_PATH, { env });
      const second = bundleExtension(path, DENO_PATH, { env });
      await Promise.all([first, second]);
    });
    assertEquals(state.runs, 3);
    assertEquals(state.peak, 1, "the retry and the waiter never overlap");
  });
});

Deno.test("bundleExtension: bundles on different caches do not wait for each other", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    const { state, handler } = fakeBundler(() => false, 2);
    await withMockedCommand(handler, async () => {
      await Promise.all([
        bundleExtension(path, DENO_PATH, {
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
        }),
        bundleExtension(path, DENO_PATH, {
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
        }),
      ]);
    });
    assertEquals(state.peak, 2);
  });
});

Deno.test("isEsbuildInstallRace: matches only the esbuild copy failure", () => {
  assertEquals(
    isEsbuildInstallRace(
      "error: failed to copy esbuild binary from /c/npm/esbuild to " +
        "/c/dl/esbuild-0.25.5-1/.esbuild-13911.tmp\n\nCaused by:\n" +
        "    No such file or directory (os error 2)",
    ),
    true,
  );
  assertEquals(
    isEsbuildInstallRace(
      'error: Module not found "file:///x/missing.ts".',
    ),
    false,
  );
});

// deno's --frozen refusal text as `deno bundle` and `deno info` print it; if an
// embedded Deno bump changes it, the stale-lock message falls back to the
// generic failure
const STALE_LOCK_OUTPUT = "\u001b[0m\u001b[1m\u001b[31merror\u001b[0m: " +
  "Prepare module load error\n\nCaused by:\n    The lockfile is out of " +
  "date. Run `deno install --frozen=false`, or rerun with `--frozen=false` " +
  'to update it.\n    changes:\n     4 | -    "npm:ms@2": "2.1.3"\n' +
  '     4 | +    "npm:ms@^2.1.0": "2.1.3"\n';

Deno.test("denoProjectArgs: without readOnlyLock the flags are unchanged", () => {
  assertEquals(denoProjectArgs({ denoConfigPath: "/p/deno.json" }), [
    "--config",
    "/p/deno.json",
  ]);
  assertEquals(denoProjectArgs({ packageJsonDir: "/p" }), [
    "--node-modules-dir=auto",
  ]);
  assertEquals(denoProjectArgs(), ["--no-lock", "--node-modules-dir=none"]);
});

Deno.test("denoProjectArgs: noConfig without a project reads no Deno config", () => {
  assertEquals(denoProjectArgs({ noConfig: true }), [
    "--no-config",
    "--no-lock",
    "--node-modules-dir=none",
  ]);
  assertEquals(denoProjectArgs({ noConfig: true, readOnlyLock: {} }), [
    "--no-config",
    "--no-lock",
    "--node-modules-dir=none",
  ]);
  assertEquals(denoProjectArgs({ noConfig: false }), [
    "--no-lock",
    "--node-modules-dir=none",
  ]);
});

Deno.test("denoProjectArgs: noConfig is ignored with a Deno config", () => {
  assertEquals(
    denoProjectArgs({ denoConfigPath: "/p/deno.json", noConfig: true }),
    ["--config", "/p/deno.json"],
  );
  assertEquals(
    denoProjectArgs({
      denoConfigPath: "/p/deno.json",
      readOnlyLock: {},
      noConfig: true,
    }),
    ["--config", "/p/deno.json", "--no-lock"],
  );
});

Deno.test("denoProjectArgs: noConfig in a package.json project reads no Deno config above it (swamp-club#3971)", () => {
  assertEquals(denoProjectArgs({ packageJsonDir: "/p", noConfig: true }), [
    "--no-config",
    "--node-modules-dir=auto",
  ]);
  assertEquals(
    denoProjectArgs({ packageJsonDir: "/p", noConfig: true, readOnlyLock: {} }),
    ["--no-config", "--node-modules-dir=manual", "--no-lock"],
  );
  assertEquals(
    denoProjectArgs({
      packageJsonDir: "/p",
      noConfig: true,
      readOnlyLock: { lockPath: "/p/deno.lock" },
    }),
    ["--no-config", "--node-modules-dir=manual", "--frozen"],
  );
});

Deno.test("staleLockfileError: a workspace member's lock is brought up to date at the root (swamp-club#3971)", () => {
  const error = staleLockfileError(
    "/w/deno.lock",
    "/w/ext/m.ts",
    {
      denoConfigPath: "/w/ext/deno.json",
      workspaceRootConfigPath: "/w/deno.json",
    },
    "error: The lockfile is out of date.",
  );
  assertEquals(error.projectFile, "/w/deno.json");
  assertEquals(error.projectDir, "/w");
});

Deno.test("bundleExtension: noConfig bundles with --no-config, self-contained or not", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    for (const selfContained of [false, true]) {
      const { calls } = await withMockedCommand(
        [{ stdout: "", stderr: "error: Module not found", code: 1 }],
        async () => {
          await assertRejects(() =>
            bundleExtension(path, DENO_PATH, {
              noConfig: true,
              selfContained,
              env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
            })
          );
        },
      );
      assertEquals(calls.length, 1);
      assertEquals(calls[0].args.slice(0, 2), ["bundle", "--no-config"]);
    }
  });
});

Deno.test("denoProjectArgs: readOnlyLock freezes an existing lock, disables a missing one and reads node_modules as installed", () => {
  const lockPath = "/p/deno.lock";
  assertEquals(
    denoProjectArgs({
      denoConfigPath: "/p/deno.json",
      readOnlyLock: { lockPath },
    }),
    ["--config", "/p/deno.json", "--frozen"],
  );
  assertEquals(
    denoProjectArgs({ denoConfigPath: "/p/deno.json", readOnlyLock: {} }),
    ["--config", "/p/deno.json", "--no-lock"],
  );
  assertEquals(
    denoProjectArgs({ packageJsonDir: "/p", readOnlyLock: { lockPath } }),
    ["--node-modules-dir=manual", "--frozen"],
  );
  assertEquals(
    denoProjectArgs({ packageJsonDir: "/p", readOnlyLock: {} }),
    ["--node-modules-dir=manual", "--no-lock"],
  );
  assertEquals(denoProjectArgs({ readOnlyLock: {} }), [
    "--no-lock",
    "--node-modules-dir=none",
  ]);
});

Deno.test("isStaleLockfile: matches Deno's --frozen refusal only", () => {
  assertEquals(isStaleLockfile(STALE_LOCK_OUTPUT), true);
  assertEquals(
    isStaleLockfile('error: Module not found "file:///x.ts".'),
    false,
  );
});

Deno.test("staleLockfileError: names the lock, the config and the fix, and keeps the changes", () => {
  const configDir = join("ext", "proj");
  const error = staleLockfileError(
    join(configDir, "deno.lock"),
    join(configDir, "mod.ts"),
    { denoConfigPath: join(configDir, "deno.json") },
    STALE_LOCK_OUTPUT,
  );
  assertEquals(error instanceof UserError, true);
  assertStringIncludes(
    error.message,
    `${join(configDir, "deno.lock")} is out of date with ${
      join(configDir, "deno.json")
    }`,
  );
  assertStringIncludes(
    error.message,
    `Run \`deno install --entrypoint ${
      join(configDir, "mod.ts")
    }\` in ${configDir}`,
  );
  assertStringIncludes(error.message, '+    "npm:ms@^2.1.0": "2.1.3"');
  assertEquals(error.message.includes("--frozen=false"), false);
  assertEquals(error.message.includes("\u001b"), false);
});

Deno.test("staleLockfileError: package.json mode names package.json and its directory", () => {
  const dir = join("ext", "pkg");
  const error = staleLockfileError(
    join(dir, "deno.lock"),
    join(dir, "mod.ts"),
    { packageJsonDir: dir },
    STALE_LOCK_OUTPUT,
  );
  assertStringIncludes(error.message, "is out of date with package.json");
  assertStringIncludes(error.message, `\` in ${dir}, commit`);
});

Deno.test("staleLockfileError: is a StaleLockfileError carrying what it names", () => {
  const configDir = join("ext", "proj");
  const error = staleLockfileError(
    join(configDir, "deno.lock"),
    join(configDir, "mod.ts"),
    { denoConfigPath: join(configDir, "deno.json") },
    STALE_LOCK_OUTPUT,
  );
  assertEquals(error instanceof StaleLockfileError, true);
  assertEquals(error.lockPath, join(configDir, "deno.lock"));
  assertEquals(error.projectFile, join(configDir, "deno.json"));
  assertEquals(error.projectDir, configDir);
  assertEquals(error.entryPoint, join(configDir, "mod.ts"));
});

Deno.test("groupStaleLockfiles: one entry per lock with every entry point it refused", () => {
  const project = { denoConfigPath: join("p", "deno.json") };
  const lock = join("p", "deno.lock");
  const other = join("q", "deno.lock");
  const grouped = groupStaleLockfiles([
    staleLockfileError(lock, join("p", "a.ts"), project, STALE_LOCK_OUTPUT),
    staleLockfileError(lock, join("p", "b.ts"), project, STALE_LOCK_OUTPUT),
    staleLockfileError(lock, join("p", "a.ts"), project, STALE_LOCK_OUTPUT),
    staleLockfileError(
      other,
      join("q", "c.ts"),
      { packageJsonDir: "q" },
      STALE_LOCK_OUTPUT,
    ),
  ]);
  assertEquals(grouped, [
    {
      lockPath: lock,
      projectFile: join("p", "deno.json"),
      projectDir: "p",
      entryPoints: [join("p", "a.ts"), join("p", "b.ts")],
    },
    {
      lockPath: other,
      projectFile: "package.json",
      projectDir: "q",
      entryPoints: [join("q", "c.ts")],
    },
  ]);
});

Deno.test("staleLockfileInstallCommand: lists the entry points, quoting one with whitespace", () => {
  assertEquals(
    staleLockfileInstallCommand({
      lockPath: "deno.lock",
      projectFile: "deno.json",
      projectDir: ".",
      entryPoints: ["a.ts", join("my models", "b.ts")],
    }),
    `deno install --entrypoint a.ts "${join("my models", "b.ts")}"`,
  );
});

Deno.test("bundleExtension: readOnlyLock bundles with --frozen and reports a stale lock", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    const lockPath = join(path, "..", "deno.lock");
    const { calls } = await withMockedCommand(
      [{ stdout: "", stderr: STALE_LOCK_OUTPUT, code: 1 }],
      async () => {
        await assertRejects(
          () =>
            bundleExtension(path, DENO_PATH, {
              denoConfigPath: join(path, "..", "deno.json"),
              readOnlyLock: { lockPath },
              env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
              bareImports: [],
            }),
          UserError,
          `${lockPath} is out of date`,
        );
      },
    );
    assertEquals(calls[0].args.includes("--frozen"), true);
  });
});

Deno.test("bundleExtension: without readOnlyLock a stale-lock failure is the generic bundle error", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    await withMockedCommand(
      [{ stdout: "", stderr: STALE_LOCK_OUTPUT, code: 1 }],
      async () => {
        await assertRejects(
          () =>
            bundleExtension(path, DENO_PATH, {
              env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
            }),
          Error,
          "deno bundle failed for",
        );
      },
    );
  });
});

Deno.test("sharedZodTargets: the targets of a bare zod every module resolves to zod 4", () => {
  assertEquals(
    sharedZodTargets([
      { importer: "/r/a.ts", specifier: "zod", target: "npm:zod@4.3.6" },
      { importer: "/r/b.ts", specifier: "zod", target: "npm:zod@^4.1" },
      { importer: "/r/b.ts", specifier: "ms", target: "npm:ms@2" },
    ]),
    ["npm:zod@4.3.6", "npm:zod@^4.1"],
  );
  assertEquals(
    sharedZodTargets([
      { importer: "/r/a.ts", specifier: "zod", target: "npm:/zod@4" },
    ]),
    ["npm:zod@4"],
  );
});

Deno.test("sharedZodTargets: none when any module's bare zod is not zod 4, so the bundle inlines it", () => {
  // A scope sends the same name to zod 3 in one module: --external matches
  // the written "zod" for the whole bundle, so it must stay inlined.
  assertEquals(
    sharedZodTargets([
      { importer: "/r/a.ts", specifier: "zod", target: "npm:zod@4.3.6" },
      { importer: "/r/lib/b.ts", specifier: "zod", target: "npm:zod@3.23.8" },
    ]),
    [],
  );
  assertEquals(
    sharedZodTargets([{ importer: "/r/a.ts", specifier: "zod" }]),
    [],
  );
  assertEquals(
    sharedZodTargets([
      { importer: "/r/a.ts", specifier: "zod", target: "npm:zod@^4 || ^3" },
    ]),
    [],
  );
  assertEquals(
    sharedZodTargets([
      { importer: "/r/a.ts", specifier: "zod", target: "file:///r/zod.ts" },
    ]),
    [],
  );
  assertEquals(sharedZodTargets([]), []);
});

function fakeDenoWithInfo(infoJson: unknown) {
  const calls: string[][] = [];
  const handler = async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args[0] === "info") {
      return { stdout: JSON.stringify(infoJson), code: 0 };
    }
    await Deno.writeTextFile(
      args[args.indexOf("-o") + 1],
      "export const bundled = 1;\n",
    );
    return { stdout: "", code: 0 };
  };
  return { calls, handler };
}

Deno.test("bundleExtension: under a config, reads the graph and externalizes a bare zod Deno resolves to zod 4 (swamp-club#3612)", async () => {
  await withTempFile('import { z } from "zod";\n', async (path) => {
    const { calls, handler } = fakeDenoWithInfo({
      modules: [{
        specifier: toFileUrl(path).href,
        dependencies: [{
          specifier: "zod",
          code: { specifier: "npm:zod@4.3.6" },
        }],
      }],
    });
    const config = join(path, "..", "deno.jsonc");
    await withMockedCommand(handler, () =>
      bundleExtension(path, DENO_PATH, {
        denoConfigPath: config,
        readOnlyLock: {},
        env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
      }));
    assertEquals(calls.length, 2);
    assertEquals(calls[0].slice(0, 2), ["info", "--json"]);
    assertEquals(calls[0].includes(config), true);
    assertEquals(calls[0].includes("--no-lock"), true);
    const bundle = calls[1].join(" ");
    assertStringIncludes(bundle, "--external npm:zod@4.3.6");
    assertStringIncludes(bundle, "--external zod");
  });
});

Deno.test({
  name:
    "bundleExtension: an entry point reached through a symlink above a node_modules is read by real path, so an importer there counts and its zod 3 keeps the bare zod bundled (swamp-club#3794)",
  ignore: Deno.build.os === "windows",
  async fn() {
    const outer = await Deno.realPath(
      await Deno.makeTempDir({ prefix: "bundle-link-" }),
    );
    try {
      const real = join(outer, "real", "node_modules", "repo");
      await Deno.mkdir(real, { recursive: true });
      await Deno.symlink(join(outer, "real"), join(outer, "link"), {
        type: "dir",
      });
      const entry = join(outer, "link", "node_modules", "repo", "m.ts");
      await Deno.writeTextFile(entry, 'import { z } from "zod";\n');
      // deno info names the root as given and, below a node_modules, what
      // it imports by real path; read as given, lib.ts would not count.
      const calls: string[][] = [];
      const handler = async (_cmd: string, args: string[]) => {
        calls.push(args);
        if (args[0] === "info") {
          const root = args[args.length - 1];
          return {
            stdout: JSON.stringify({
              roots: [root],
              modules: [{
                specifier: root,
                dependencies: [{
                  specifier: "zod",
                  code: { specifier: "npm:zod@4.3.6" },
                }],
              }, {
                specifier: toFileUrl(join(real, "lib.ts")).href,
                dependencies: [{
                  specifier: "zod",
                  code: { specifier: "npm:zod@3.23.8" },
                }],
              }],
            }),
            code: 0,
          };
        }
        await Deno.writeTextFile(
          args[args.indexOf("-o") + 1],
          "export const bundled = 1;\n",
        );
        return { stdout: "", code: 0 };
      };
      await withMockedCommand(handler, () =>
        bundleExtension(entry, DENO_PATH, {
          denoConfigPath: join(real, "deno.json"),
          readOnlyLock: {},
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
        }));
      assertEquals(calls.length, 2);
      assertEquals(
        calls[0][calls[0].length - 1],
        toFileUrl(join(real, "m.ts")).href,
      );
      assertEquals(calls[1][0], "bundle");
      assertEquals(calls[1].includes("zod"), false);
    } finally {
      await Deno.remove(outer, { recursive: true });
    }
  },
});

Deno.test("bundleExtension: a scope sending zod to zod 3 in one module keeps the bare zod bundled", async () => {
  await withTempFile('import { z } from "zod";\n', async (path) => {
    const { calls, handler } = fakeDenoWithInfo({});
    await withMockedCommand(handler, () =>
      bundleExtension(path, DENO_PATH, {
        denoConfigPath: join(path, "..", "deno.json"),
        env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
        bareImports: [
          { importer: path, specifier: "zod", target: "npm:zod@4.3.6" },
          {
            importer: join(path, "..", "lib.ts"),
            specifier: "zod",
            target: "npm:zod@3.23.8",
          },
        ],
      }));
    assertEquals(calls.length, 1);
    assertEquals(calls[0][0], "bundle");
    assertEquals(calls[0].includes("zod"), false);
  });
});

Deno.test("bundleExtension: a graph read that fails falls back to the config's own zod 4 entry", async () => {
  await withTempFile('import { z } from "zod";\n', async (path) => {
    const config = join(path, "..", `deno-${crypto.randomUUID()}.json`);
    const calls: string[][] = [];
    const run = (configText: string) =>
      withMockedCommand(async (_cmd: string, args: string[]) => {
        calls.push(args);
        if (args[0] === "info") return { stdout: "", stderr: "boom", code: 1 };
        await Deno.writeTextFile(args[args.indexOf("-o") + 1], "export {};\n");
        return { stdout: "", code: 0 };
      }, async () => {
        await Deno.writeTextFile(config, configText);
        await bundleExtension(path, DENO_PATH, {
          denoConfigPath: config,
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
        });
      });
    try {
      await run(JSON.stringify({ imports: { zod: "npm:zod@4" } }));
      assertStringIncludes(calls[1].join(" "), "--external zod");
      calls.length = 0;
      await run(JSON.stringify({ imports: { zod: "npm:zod@3.23.8" } }));
      assertEquals(calls[1].includes("zod"), false);
    } finally {
      await Deno.remove(config).catch(() => {});
    }
  });
});

Deno.test("bundleExtension: a bare zod unresolved in node_modules is read again with --node-modules-dir=none and externalized", async () => {
  await withTempFile('import { z } from "zod";\n', async (path) => {
    const zodInfo = (code: Record<string, string>) => ({
      modules: [{
        specifier: toFileUrl(path).href,
        dependencies: [{ specifier: "zod", code }],
      }],
    });
    const calls: string[][] = [];
    await withMockedCommand(async (_cmd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "info") {
        const info = args.includes("--node-modules-dir=none")
          ? zodInfo({ specifier: "npm:zod@4" })
          : zodInfo({
            error: 'Could not find "zod" in a node_modules folder.',
          });
        return { stdout: JSON.stringify(info), code: 0 };
      }
      await Deno.writeTextFile(args[args.indexOf("-o") + 1], "export {};\n");
      return { stdout: "", code: 0 };
    }, () =>
      bundleExtension(path, DENO_PATH, {
        denoConfigPath: join(path, "..", "deno.json"),
        env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
      }));
    assertEquals(calls.map((c) => c[0]), ["info", "info", "bundle"]);
    const bundle = calls[2].join(" ");
    assertStringIncludes(bundle, "--external npm:zod@4");
    assertStringIncludes(bundle, "--external zod");
  });
});

Deno.test("bundleExtension: when Deno gives no answer for a bare zod, the config's own zod 4 entry stays external", async () => {
  await withTempFile('import { z } from "zod";\n', async (path) => {
    const config = join(path, "..", `deno-${crypto.randomUUID()}.jsonc`);
    await Deno.writeTextFile(
      config,
      '// offline\n{ "imports": { "zod": "npm:zod@4.3.6" } }',
    );
    try {
      const calls: string[][] = [];
      await withMockedCommand(async (_cmd: string, args: string[]) => {
        calls.push(args);
        if (args[0] === "info") {
          // The first read cannot find zod in node_modules; the second,
          // offline, fails outright.
          if (args.includes("--node-modules-dir=none")) {
            return { stdout: "", stderr: "network unreachable", code: 1 };
          }
          return {
            stdout: JSON.stringify({
              modules: [{
                specifier: toFileUrl(path).href,
                dependencies: [{
                  specifier: "zod",
                  code: { error: "Could not find zod in node_modules" },
                }],
              }],
            }),
            code: 0,
          };
        }
        await Deno.writeTextFile(args[args.indexOf("-o") + 1], "export {};\n");
        return { stdout: "", code: 0 };
      }, () =>
        bundleExtension(path, DENO_PATH, {
          denoConfigPath: config,
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
        }));
      // Loader path (no readOnlyLock): the resolution reads still never
      // touch the author's lock.
      for (const info of calls.filter((c) => c[0] === "info")) {
        assertEquals(info.includes("--no-lock"), true);
      }
      const bundle = calls.find((c) => c[0] === "bundle")!.join(" ");
      assertStringIncludes(bundle, "--external npm:zod@4.3.6");
      assertStringIncludes(bundle, "--external zod");
    } finally {
      await Deno.remove(config);
    }
  });
});

Deno.test("bundleExtension: no fallback when Deno resolves zod to zod 3 in some module", async () => {
  await withTempFile('import { z } from "zod";\n', async (path) => {
    const config = join(path, "..", `deno-${crypto.randomUUID()}.json`);
    await Deno.writeTextFile(
      config,
      JSON.stringify({ imports: { zod: "npm:zod@4" } }),
    );
    try {
      const calls: string[][] = [];
      await withMockedCommand(async (_cmd: string, args: string[]) => {
        calls.push(args);
        await Deno.writeTextFile(args[args.indexOf("-o") + 1], "export {};\n");
        return { stdout: "", code: 0 };
      }, () =>
        bundleExtension(path, DENO_PATH, {
          denoConfigPath: config,
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
          bareImports: [
            { importer: path, specifier: "zod", target: "npm:zod@3.23.8" },
          ],
        }));
      assertEquals(calls[0].includes("zod"), false);
    } finally {
      await Deno.remove(config);
    }
  });
});

/**
 * fake deno bundle whose runs listed in timesOut write a partial bundle, fire
 * their own timeout and report a kill, as a child killed under load does
 */
function timeoutBundler(timesOut: boolean[]) {
  const timers: AbortController[] = [];
  const outFiles: string[] = [];
  const handler = async (_cmd: string, args: string[]) => {
    const run = outFiles.length;
    const out = args[args.indexOf("-o") + 1];
    outFiles.push(out);
    if (timesOut[run]) {
      await Deno.writeTextFile(out, "export const fromKilledRun = 1;\n");
      timers[run].abort();
      return {
        stdout: "",
        stderr: "⚠️  deno bundle is experimental and subject to changes",
        code: 143,
      };
    }
    await Deno.writeTextFile(out, "export const bundled = 1;\n");
    return { stdout: "", code: 0 };
  };
  const timeoutSignal = () => {
    const timer = new AbortController();
    timers.push(timer);
    return timer.signal;
  };
  return { handler, timeoutSignal, outFiles };
}

async function removed(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return false;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return true;
    throw error;
  }
}

Deno.test("bundleExtension: a bundle killed by its own timeout is retried once, and nothing from the killed run is returned or kept", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    const { handler, timeoutSignal, outFiles } = timeoutBundler([true, false]);
    const { result } = await withMockedCommand(
      handler,
      () =>
        bundleExtension(path, DENO_PATH, {
          env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
          timeoutSignal,
        }),
    );
    assertStringIncludes(result, "bundled");
    assertEquals(result.includes("fromKilledRun"), false);
    assertEquals(outFiles.length, 2);
    assertEquals(
      outFiles[0] === outFiles[1],
      false,
      "each run writes its own file",
    );
    assertEquals(await removed(outFiles[0]), true);
    assertEquals(await removed(outFiles[1]), true);
  });
});

Deno.test("bundleExtension: a bundle whose retry also times out fails naming the timeout, not the killed run's output", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    const { handler, timeoutSignal, outFiles } = timeoutBundler([true, true]);
    await withMockedCommand(handler, async () => {
      const error = await assertRejects(
        () =>
          bundleExtension(path, DENO_PATH, {
            env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
            timeoutSignal,
          }),
        BundleTimeoutError,
        "deno bundle timed out after 120s",
      );
      assertEquals(error.message.includes("experimental"), false);
      assertStringIncludes(error.message, path);
    });
    assertEquals(outFiles.length, 2);
    for (const file of outFiles) assertEquals(await removed(file), true);
  });
});

Deno.test("bundleExtension: a run stopped by the caller's signal is not retried as a timeout", async () => {
  await withTempFile("export const x = 1;\n", async (path) => {
    let timeouts = 0;
    const { calls } = await withMockedCommand(
      [{ stdout: "", stderr: "", code: 143 }],
      async () => {
        await assertRejects(
          () =>
            bundleExtension(path, DENO_PATH, {
              env: { DENO_DIR: `/cache-${crypto.randomUUID()}` },
              signal: new AbortController().signal,
              timeoutSignal: () => {
                timeouts++;
                return new AbortController().signal;
              },
            }),
          Error,
          "deno bundle failed",
        );
      },
    );
    assertEquals(calls.length, 1);
    assertEquals(timeouts, 0);
  });
});
