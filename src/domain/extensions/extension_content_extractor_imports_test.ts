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
import { resolve } from "@std/path";
import {
  argumentSchemas,
  namesSecretValue,
} from "@swamp-club/extension-scoring/secret-docs";
import fc from "fast-check";
import {
  type MethodListing,
  readMethodListing,
} from "./extension_content_extractor.ts";
import { ListingModules } from "./listing_modules.ts";

const at = (name: string) => resolve("ext", name);

/** the listing of m.ts, whose model object holds body */
function listingOf(
  prelude: string,
  body: string,
  files: Record<string, string> = {},
): MethodListing {
  const model = [
    prelude,
    "export const model = {",
    '  type: "@test/imports",',
    '  version: "2026.12.25.1",',
    body,
    "};",
  ].join("\n");
  const modules = new ListingModules(
    new Map(Object.entries(files).map(([k, v]) => [at(k), v])),
  );
  return readMethodListing(model, modules.file(at("m.ts"), model))!;
}

/** method(name:type, ...), with ? for an optional argument */
function summary({ methods }: MethodListing): string[] {
  return methods.map((m) =>
    `${m.name}(${
      m.arguments.map((a) => `${a.name}${a.required ? "" : "?"}:${a.type}`)
        .join(", ")
    })`
  );
}

Deno.test("readMethodListing: an arguments schema imported from the extension is listed", () => {
  const listing = listingOf(
    'import { RunArgs } from "./_lib/args.ts";',
    '  methods: { run: { description: "Run a prompt", arguments: RunArgs } },',
    {
      "_lib/args.ts":
        'export const RunArgs = z.object({ prompt: z.string().describe("What to do") });',
    },
  );
  assertEquals(listing, {
    methods: [{
      name: "run",
      description: "Run a prompt",
      arguments: [{
        name: "prompt",
        type: "string",
        description: "What to do",
        required: true,
      }],
    }],
    unreadKeys: [],
    unreadSources: [],
    argumentGaps: [],
    overLimit: [],
  });
});

Deno.test("readMethodListing: a name is read in the file that uses it when two files declare it", () => {
  const LOCAL = "const Same = z.number();\nconst Shape = { own: Same };";
  const lib = [
    "const Same = z.string();",
    "const Shape = { lib: Same };",
    "export const Args = z.object({ a: Same });",
    "export const Spread = z.object({ ...Shape });",
    "export const Fields = { f: Same };",
  ].join("\n");
  const cases: [string, string][] = [
    ["Args", "a:string"],
    ["Args.extend({ b: Same })", "a:string, b:number"],
    ["z.object({ ...Args.extend({ b: Same }).shape })", "a:string, b:number"],
    ["z.object({ ...Args.shape, a: Same })", "a:number"],
    ["Spread.extend({ ...Shape })", "lib:string, own:number"],
    ["z.object({ ...Fields, ...Shape })", "f:string, own:number"],
    ["z.object({ x: Same, ...Fields })", "x:number, f:string"],
  ];
  for (const [schema, expected] of cases) {
    const listing = listingOf(
      `import { Args, Fields, Spread } from "./lib.ts";\n${LOCAL}`,
      `  methods: { run: { arguments: ${schema} } },`,
      { "lib.ts": lib },
    );
    assertEquals(summary(listing), [`run(${expected})`], schema);
    assertEquals(listing.argumentGaps, [], schema);
  }
});

Deno.test("readMethodListing: a schema passed through a function is read in the file that makes the call", () => {
  const listing = listingOf(
    [
      'import { Wrapped, wrap } from "./lib.ts";',
      "const Same = z.number();",
    ].join("\n"),
    "  methods: { run: { arguments: z.object({ a: Wrapped, b: wrap(Same) }) } },",
    {
      "lib.ts": [
        "const Same = z.string();",
        "export const wrap = (schema) => schema;",
        "export const Wrapped = wrap(Same).optional();",
      ].join("\n"),
    },
  );
  assertEquals(summary(listing), ["run(a?:string, b:number)"]);
  assertEquals(listing.argumentGaps, []);
});

Deno.test("readMethodListing: methods objects that each spread a same-named object keep both", () => {
  const listing = listingOf(
    [
      'import { more } from "./lib.ts";',
      'const shared = { own: { description: "Own" } };',
    ].join("\n"),
    "  methods: { ...shared, ...more },",
    {
      "lib.ts":
        'const shared = { theirs: { description: "Theirs" } };\nexport const more = { ...shared };',
    },
  );
  assertEquals(listing.methods.map((m) => m.description), ["Own", "Theirs"]);
  assertEquals(listing.unreadSources, []);
});

Deno.test("readMethodListing: model objects that each spread a same-named object find the methods", () => {
  const listing = listingOf(
    'import { base } from "./lib.ts";\nconst rest = { label: "x" };',
    "  ...base,\n  ...rest,",
    {
      "lib.ts":
        'const rest = { methods: { run: { description: "Run" } } };\nexport const base = { ...rest };',
    },
  );
  assertEquals(summary(listing), ["run()"]);
});

Deno.test("readMethodListing: methods an imported function returns are read as members and through spreads", () => {
  const listing = listingOf(
    'import { workerMethods } from "./lib.ts";\nconst worker = workerMethods({ schema: S });',
    [
      "  methods: {",
      "    open: worker.open,",
      '    state: { ...worker.state, description: "Own words" },',
      "    repin: { ...worker.repin, execute },",
      "  },",
    ].join("\n"),
    {
      "lib.ts": [
        "const About = z.object({ subject: z.string() });",
        "export function workerMethods<S extends Common>(filler: Filler<S>) {",
        "  const go = () => { return { not: 1 }; };",
        "  return {",
        '    open: { description: "Open", arguments: About, execute },',
        '    state: { description: "State", arguments: About, execute },',
        '    repin: { description: "Repin", arguments: z.object({ settings: z.record(z.string(), z.unknown()) }), execute },',
        "  };",
        "}",
      ].join("\n"),
    },
  );
  assertEquals(summary(listing), [
    "open(subject:string)",
    "state(subject:string)",
    "repin(settings:record)",
  ]);
  assertEquals(listing.methods.map((m) => m.description), [
    "Open",
    "Own words",
    "Repin",
  ]);
  assertEquals(listing.argumentGaps, []);
});

Deno.test("readMethodListing: a method's own spreads are read in one file, the last definition winning", () => {
  const base =
    'const base = { description: "Base", arguments: z.object({ a: z.string() }) };';
  const cases: [string, string, string[]][] = [
    ["{ ...base, execute }", "Base (a)", []],
    ['{ ...base, description: "Own" }', "Own (a)", []],
    ['{ description: "Own", ...base }', "Base (a)", []],
    ["{ ...base, arguments: z.object({ b: z.string() }) }", "Base (b)", []],
    ["{ arguments: z.object({ b: z.string() }), ...base }", "Base (a)", []],
    ['{ description: "Own", ...gone }', "Own ()", ["...gone"]],
    [
      "{ ...gone, arguments: z.object({ b: z.string() }) }",
      " (b)",
      [],
    ],
    [
      "{ arguments: z.object({ b: z.string() }), ...gone }",
      " (b)",
      ["...gone"],
    ],
  ];
  for (const [method, expected, unread] of cases) {
    const listing = listingOf(base, `  methods: { run: ${method} },`);
    const [run] = listing.methods;
    assertEquals(
      `${run.description} (${run.arguments.map((a) => a.name)})`,
      expected,
      method,
    );
    assertEquals(
      listing.argumentGaps.flatMap((g) => g.unread),
      unread,
      method,
    );
  }
});

Deno.test("readMethodListing: global arguments and a field's schema are read across files", () => {
  const listing = listingOf(
    'import { Effort, Globals } from "./lib.ts";',
    "  globalArguments: Globals,\n  methods: { run: { arguments: z.object({ effort: Effort.optional() }) } },",
    {
      "lib.ts":
        'export const Effort = z.enum(["low"]).describe("How hard");\nexport const Globals = z.object({ region: z.string() });',
    },
  );
  assertEquals(listing.methods[0].arguments, [{
    name: "effort",
    type: "enum",
    description: "How hard",
    required: false,
  }]);
  assertEquals(listing.argumentGaps, []);
});

Deno.test("readMethodListing: what an imported file cannot show is reported, not guessed", () => {
  const listing = listingOf(
    'import { make, Built, Param } from "./lib.ts";\nimport { Pkg } from "npm:pkg@1.0.0";',
    [
      "  methods: {",
      "    built: { arguments: Built },",
      "    param: make(Built).run,",
      "    pkg: { arguments: Pkg },",
      "  },",
    ].join("\n"),
    {
      "lib.ts": [
        "export const Built = build();",
        "export function make(schema) {",
        '  return { run: { description: "Run", arguments: schema } };',
        "}",
      ].join("\n"),
    },
  );
  assertEquals(
    listing.argumentGaps.map((g) => `${g.method}: ${g.unread}`),
    ["built: Built", "param: schema", "pkg: Pkg"],
  );
});

const LIMIT = 50;

function manyMethods(prefix: string, count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `${prefix}${i}: { description: "d" },`,
  ).join("\n");
}

Deno.test("readMethodListing: methods only another file names never take a listing past the registry's limit", () => {
  const own = manyMethods("own", 44) + "\nown44: imported.x,";
  const lib = {
    "lib.ts": `export const more = { ${manyMethods("more", 10)} };\n` +
      'export const imported = { x: { description: "X" } };\n' +
      `export const all = { ${manyMethods("all", LIMIT + 1)} };`,
  };
  const prelude = 'import { all, imported, more } from "./lib.ts";';
  for (
    const body of [`...more,\n${own}`, `${own}\n...more,`]
  ) {
    const listing = listingOf(prelude, `methods: {\n${body}\n},`, lib);
    const names = listing.methods.map((m) => m.name);
    assertEquals(names.length, LIMIT);
    assertEquals(names.filter((n) => n.startsWith("own")).length, 45);
    assertEquals(listing.overLimit, [
      "more5",
      "more6",
      "more7",
      "more8",
      "more9",
    ]);
  }
  const whole = listingOf(prelude, "methods: all,", lib);
  assertEquals(whole.methods.length, LIMIT);
  assertEquals(whole.overLimit, [`all${LIMIT}`]);
  const tooMany = listingOf(
    prelude,
    `methods: {\n${manyMethods("own", LIMIT + 1)}\n},`,
    lib,
  );
  assertEquals(tooMany.methods.length, LIMIT + 1);
  assertEquals(tooMany.overLimit, []);
});

const fieldArb = fc.record({
  name: fc.constantFrom("apiToken", "secretKey", "pin", "region", "size"),
  type: fc.constantFrom("string", "number", "boolean"),
  text: fc.constantFrom("", "What it is"),
  optional: fc.boolean(),
  sensitive: fc.boolean(),
});

Deno.test("readMethodListing: moving a schema or a method out of the entry point keeps its list and marks no secret", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fieldArb, { selector: (f) => f.name, minLength: 1 }),
      fc.constantFrom("schema", "method", "spread", "importedSpread"),
      (fields, moved) => {
        const schema = `z.object({ ${
          fields.map((f) =>
            `${f.name}: z.${f.type}()${f.optional ? ".optional()" : ""}${
              f.sensitive ? ".meta({ sensitive: true })" : ""
            }${f.text ? `.describe("${f.text}")` : ""}`
          ).join(", ")
        } })`;
        const method = `{ description: "Run", arguments: ${schema} }`;
        const inline = listingOf("", `methods: { run: ${method} },`);
        const lib = {
          "lib.ts": `export const Args = ${schema};\n` +
            `export const base = ${method};`,
        };
        const imports = 'import { Args, base } from "./lib.ts";';
        const listing = moved === "schema"
          ? listingOf(
            imports,
            'methods: { run: { description: "Run", arguments: Args } },',
            lib,
          )
          : moved === "method"
          ? listingOf(imports, "methods: { run: base },", lib)
          : listingOf(
            moved === "spread" ? `const base = ${method};` : imports,
            "methods: { run: { ...base, execute } },",
            lib,
          );
        assertEquals(
          listing.methods,
          inline.methods.map((m) => ({
            ...m,
            arguments: m.arguments.map(({ sensitive: _, ...a }) => ({
              ...a,
              type: namesSecretValue(a.name) ? "" : a.type,
            })),
          })),
        );
        const schemas = argumentSchemas({
          models: [{ globalArguments: [], methods: listing.methods }],
          vaults: [],
          datastores: [],
        });
        assertEquals([...schemas.sensitive], []);
        assertEquals([...schemas.declared].filter(namesSecretValue), []);
      },
    ),
  );
});
