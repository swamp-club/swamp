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
import {
  extractContentMetadata,
  readMethodListing,
} from "./extension_content_extractor.ts";
import {
  argumentSchemas,
  detectSecretDocs,
  namesSecretValue,
} from "@swamp-club/extension-scoring/secret-docs";

const identifierArb = fc.stringMatching(/^[a-z][a-zA-Z0-9_]{0,10}$/);
const kebabArb = fc.stringMatching(/^[a-z][a-z0-9]{0,6}(-[a-z0-9]{1,6}){1,3}$/);

const methodKeyArb = fc.oneof(
  identifierArb.map((name) => ({ name, source: name })),
  kebabArb.map((name) => ({ name, source: `"${name}"` })),
  kebabArb.map((name) => ({ name, source: `'${name}'` })),
);

const nestedArb = fc.array(
  fc.oneof(identifierArb, kebabArb.map((k) => `"${k}"`)).map((key) =>
    `      ${key}: { description: "nested", inner: { x: 1 } },`
  ),
  { maxLength: 3 },
);

// shorthand needs a bare identifier key; the others accept any key
const methodFormArb = fc.constantFrom("inline", "const", "member", "shorthand");

const methodsArb = fc.uniqueArray(
  fc.record({ key: methodKeyArb, nested: nestedArb, form: methodFormArb }),
  { minLength: 1, maxLength: 8, selector: (m) => m.key.name },
).map((methods) =>
  methods.map((m) => ({
    ...m,
    form: m.form === "shorthand" && m.key.source !== m.key.name
      ? "const"
      : m.form,
  }))
);

function methodBody(m: { key: { name: string }; nested: string[] }) {
  return [
    ...m.nested,
    `      description: "method ${m.key.name}",`,
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
  ];
}

/** uppercase prefixes keep declarations clear of generated lowercase keys */
function methodSource(
  m: {
    key: { name: string; source: string };
    nested: string[];
    form: string;
  },
  index: number,
): { prelude: string[]; entry: string[] } {
  switch (m.form) {
    case "const":
      return {
        prelude: [`const DEF_${index} = {`, ...methodBody(m), "};"],
        entry: [`    ${m.key.source}: DEF_${index},`],
      };
    case "member":
      return {
        prelude: [
          `const GROUP_${index} = {`,
          "  method: {",
          ...methodBody(m),
          "  },",
          "};",
        ],
        entry: [`    ${m.key.source}: GROUP_${index}.method,`],
      };
    case "shorthand":
      return {
        prelude: [`const ${m.key.name} = {`, ...methodBody(m), "};"],
        entry: [`    ${m.key.name},`],
      };
    default:
      return {
        prelude: [],
        entry: [`    ${m.key.source}: {`, ...methodBody(m), "    },"],
      };
  }
}

Deno.test("extractContentMetadata: extracted method names are exactly the top-level keys of methods, inline or by same-file reference", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const file = join(modelsDir, "model.ts");

    await fc.assert(
      fc.asyncProperty(methodsArb, async (methods) => {
        const parts = methods.map(methodSource);
        const source = [
          'import { z } from "npm:zod@4";',
          ...parts.flatMap((p) => p.prelude),
          "export const model = {",
          '  type: "@test/property",',
          '  version: "2026.10.01.1",',
          "  methods: {",
          ...parts.flatMap((p) => p.entry),
          "  },",
          "};",
        ].join("\n");
        await Deno.writeTextFile(file, source);

        const result = await extractContentMetadata([file], modelsDir, []);
        assertEquals(
          result.models[0].methods.map((m) => [m.name, m.description]),
          methods.map((m) => [m.key.name, `method ${m.key.name}`]),
        );
      }),
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

const noiseArb = fc.string({
  unit: fc.constantFrom(
    ..."{}[]()\"'`/\\$*,;: ab".split(""),
  ),
  maxLength: 12,
});

const escapeFor = (quote: string) => (s: string) =>
  s.replace(/\\/g, "\\\\").replaceAll(quote, `\\${quote}`);

// Deleting a terminator can join its neighbours into a new one; a spaced one cannot.
const blockComment = (s: string) => `/* ${s.replaceAll("*/", "* /")} */`;

Deno.test("blockComment: closes only at its own terminator", () => {
  fc.assert(
    fc.property(noiseArb, (s) => {
      const comment = blockComment(s);
      assertEquals(comment.indexOf("*/"), comment.length - 2);
    }),
    { examples: [["**//{"]] },
  );
});

/**
 * Well-formed literals holding noise, each placed where the scanner can
 * classify it: strings with escaped quotes, templates with escaped dollars,
 * comments, and regex literals in regex position with every symbol escaped.
 */
const literalStatementArb = fc.oneof(
  noiseArb.map((s) => `log("${escapeFor('"')(s)}");`),
  noiseArb.map((s) => `log('${escapeFor("'")(s)}');`),
  noiseArb.map((s) => `log(\`${escapeFor("`")(s).replaceAll("$", "\\$")}\`);`),
  noiseArb.map((s) => `// ${s}`),
  noiseArb.map(blockComment),
  noiseArb.map((s) =>
    `const re = /x${s.replace(/[^\w ]/g, (c) => `\\${c}`)}/g;`
  ),
);

const methodsWithNoiseArb = fc.uniqueArray(
  fc.record({
    key: methodKeyArb,
    body: fc.array(literalStatementArb, { maxLength: 4 }),
  }),
  { minLength: 1, maxLength: 6, selector: (m) => m.key.name },
);

Deno.test("extractContentMetadata: literals in execute bodies never change the extracted methods", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const file = join(modelsDir, "model.ts");

    await fc.assert(
      fc.asyncProperty(methodsWithNoiseArb, async (methods) => {
        const source = [
          'import { z } from "npm:zod@4";',
          "export const model = {",
          '  type: "@test/property",',
          '  version: "2026.10.02.1",',
          "  methods: {",
          ...methods.flatMap((m) => [
            `    ${m.key.source}: {`,
            `      description: "method ${m.key.name}",`,
            "      arguments: z.object({}),",
            "      execute: () => {",
            ...m.body.map((line) => `        ${line}`),
            "        return Promise.resolve({ dataHandles: [] });",
            "      },",
            "    },",
          ]),
          "  },",
          "};",
        ].join("\n");
        await Deno.writeTextFile(file, source);

        const result = await extractContentMetadata([file], modelsDir, []);
        assertEquals(
          result.models[0]?.methods.map((m) => [m.name, m.description]),
          methods.map((m) => [m.key.name, `method ${m.key.name}`]),
        );
      }),
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

/**
 * Describe text with braces, brackets, quotes and slashes. Parens and colons
 * are left out: field boundaries are found by a paren count and a key pattern
 * that this property does not cover.
 */
const describeNoiseArb = fc.string({
  unit: fc.constantFrom(..."{}[]\"'`/\\$ ab".split("")),
  maxLength: 12,
});

const globalArgsArb = fc.uniqueArray(
  fc.record({
    name: identifierArb,
    describe: describeNoiseArb,
    quote: fc.constantFrom('"', "'"),
    optional: fc.boolean(),
  }),
  { minLength: 1, maxLength: 6, selector: (a) => a.name },
);

Deno.test("extractContentMetadata: braces in describe text never change the extracted global arguments", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const file = join(modelsDir, "model.ts");

    await fc.assert(
      fc.asyncProperty(globalArgsArb, async (args) => {
        const source = [
          'import { z } from "npm:zod@4";',
          "export const model = {",
          '  type: "@test/property",',
          '  version: "2026.10.02.1",',
          "  globalArguments: z.object({",
          ...args.map((a) => {
            const text = `${a.quote}${
              escapeFor(a.quote)(a.describe)
            }${a.quote}`;
            return `    ${a.name}: z.string()${
              a.optional ? ".optional()" : ""
            }.describe(${text}),`;
          }),
          "  }),",
          "  methods: {},",
          "};",
        ].join("\n");
        await Deno.writeTextFile(file, source);

        const result = await extractContentMetadata([file], modelsDir, []);
        assertEquals(
          result.models[0]?.globalArguments.map((a) => [a.name, a.required]),
          args.map((a) => [a.name, !a.optional]),
        );
      }),
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

const fieldTypeArb = fc.constantFrom(
  "string",
  "number",
  "iso.datetime",
  "iso.date",
  "coerce.number",
);

/**
 * A field's description text and how it is set. The text never holds its own
 * quote or a backslash, and a template's never holds a dollar sign, so the
 * literal reads back whole.
 */
const describedArgsArb = fc.uniqueArray(
  fc.record({
    name: identifierArb,
    type: fieldTypeArb,
    text: describeNoiseArb,
    quote: fc.constantFrom('"', "'", "`"),
    via: fc.constantFrom("describe", "meta"),
    optional: fc.boolean(),
  }).map((a) => {
    const text = a.text.replace(/\\/g, "").replaceAll(a.quote, "");
    return { ...a, text: a.quote === "`" ? text.replaceAll("$", "") : text };
  }),
  { minLength: 1, maxLength: 6, selector: (a) => a.name },
);

Deno.test("extractContentMetadata: a literal description set through describe or meta reads back on any field type", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const file = join(modelsDir, "model.ts");

    await fc.assert(
      fc.asyncProperty(describedArgsArb, async (args) => {
        const source = [
          'import { z } from "npm:zod@4";',
          "export const model = {",
          '  type: "@test/property",',
          '  version: "2026.10.23.1",',
          "  globalArguments: z.object({",
          ...args.map((a) => {
            const literal = `${a.quote}${a.text}${a.quote}`;
            const setter = a.via === "describe"
              ? `.describe(${literal})`
              : `.meta({ description: ${literal} })`;
            return `    ${a.name}: z.${a.type}()${
              a.optional ? ".optional()" : ""
            }${setter},`;
          }),
          "  }),",
          "  methods: {},",
          "};",
        ].join("\n");
        await Deno.writeTextFile(file, source);

        const result = await extractContentMetadata([file], modelsDir, []);
        assertEquals(
          result.models[0]?.globalArguments.map((
            a,
          ) => [a.name, a.type, a.description, a.required]),
          args.map((a) => [a.name, a.type, a.text, !a.optional]),
        );
      }),
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

const scoredFieldArb = fc.record({
  name: fc.constantFrom(
    "apiToken",
    "password",
    "secretKey",
    "pin",
    "region",
    "size",
  ),
  form: fc.constantFrom(
    "inline",
    "const",
    "imported",
    "nested",
    "spread",
    "wrapped",
  ),
  sensitive: fc.boolean(),
});

Deno.test("readMethodListing: listing more arguments never changes which documented values count as secrets", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(scoredFieldArb, { selector: (f) => f.name }),
      fc.constantFrom("object", "strictObject", "looseObject"),
      (fields, factory) => {
        const mark = (sensitive: boolean) =>
          sensitive ? ".meta({ sensitive: true })" : "";
        const source = [
          'import { Imported } from "./shared.ts";',
          "const Plain = z.string();",
          `const Marked = z.string()${mark(true)};`,
          ...fields.map((f, i) =>
            `const Group${i} = z.object({ ${f.name}: z.string()${
              mark(f.sensitive)
            } });`
          ),
          "export const model = {",
          '  type: "@test/scored",',
          '  version: "2026.12.24.1",',
          `  methods: { run: { arguments: z.${factory}({`,
          ...fields.map((f, i) => {
            switch (f.form) {
              case "inline":
                return `    ${f.name}: z.string()${mark(f.sensitive)},`;
              case "const":
                return `    ${f.name}: ${f.sensitive ? "Marked" : "Plain"},`;
              case "imported":
                return `    ${f.name}: Imported,`;
              case "wrapped":
                return `    ${f.name}: wrap(z.string()${mark(f.sensitive)}),`;
              case "nested":
                return `    w${i}: wrap({ ${f.name}: z.string()${
                  mark(f.sensitive)
                } }),`;
              default:
                return `    ...Group${i}.shape,`;
            }
          }),
          "  }) } },",
          "};",
        ].join("\n");
        const schemas = argumentSchemas({
          models: [{
            globalArguments: [],
            methods: readMethodListing(source)!.methods,
          }],
          vaults: [],
          datastores: [],
        });
        for (const { name, form, sensitive } of fields) {
          // only fields written inline in a z.object are scored by their schema
          const scored = factory === "object" &&
            (form === "inline" || form === "nested");
          const secret = scored ? sensitive : namesSecretValue(name);
          assertEquals(
            detectSecretDocs(`--input ${name}=value`, "plain", schemas).length,
            secret ? 1 : 0,
            `${name} as ${form} in ${factory}`,
          );
        }
      },
    ),
  );
});
