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
import { z } from "zod";
import {
  findSensitiveArgumentValues,
  isSensitiveArgument,
} from "../models/sensitive_field_extractor.ts";
import { PromotionItem } from "./promotion_item.ts";
import {
  type BehaviorSchemas,
  refusedSensitivePaths,
} from "./vault_reference_rule.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";
const CANARY = "hunter2canary";

interface Leaf {
  kind: "leaf";
  marked: boolean;
  bad: boolean;
  text: string;
}

type Node =
  | Leaf
  | { kind: "object"; fields: Record<string, Node> }
  | { kind: "array"; items: Node[] }
  | { kind: "record"; entry: Node }
  | { kind: "union"; member: Node };

const arbKey = fc.constantFrom("a", "b", "c", "d");

const arbReference = fc.record({
  vault: fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/),
  key: fc.stringMatching(/^[A-Za-z0-9_./ +-]{1,12}$/),
  quote: fc.constantFrom("'", '"'),
  pad: fc.constantFrom("", " ", "\n "),
}).map(({ vault, key, quote, pad }) =>
  "${{" + pad +
  `vault.get(${quote}${vault}${quote},${pad}${quote}${key}${quote})` +
  pad + "}}"
);

/** text that puts the canary anywhere but the two arguments of a lone vault.get */
const arbBad = fc.tuple(arbReference, fc.constantFrom("\n", " ")).chain(
  ([reference, gap]) => {
    const inner = reference.slice(3, -2).trim();
    const wrap = (text: string) => "${{ " + text + " }}";
    return fc.constantFrom(
      CANARY,
      `${CANARY} ${reference}`,
      `${reference}${gap}${CANARY}`,
      wrap(`'${CANARY}'`),
      wrap(`literal('${CANARY}')`),
      wrap(`${inner} + '${CANARY}'`),
      wrap(`true ? '${CANARY}' : ${inner}`),
      wrap(`${inner} // ${CANARY}`),
      wrap(`// ${CANARY}\n${inner}`),
      wrap(`${inner.slice(0, -1)} // ${CANARY}\n)`),
      wrap(`${inner.slice(0, -1)}, '${CANARY}')`),
      wrap(`[${inner}, '${CANARY}'][1]`),
      wrap(`inputs.${CANARY}`),
      wrap(`${inner} ${CANARY}`),
    );
  },
);

const arbLeaf: fc.Arbitrary<Leaf> = fc.oneof(
  arbReference.map((text) => ({
    kind: "leaf" as const,
    marked: true,
    bad: false,
    text,
  })),
  arbBad.map((text) => ({
    kind: "leaf" as const,
    marked: true,
    bad: true,
    text,
  })),
  fc.constantFrom(CANARY, "plain").map((text) => ({
    kind: "leaf" as const,
    marked: false,
    bad: false,
    text,
  })),
);

const { node: arbNode } = fc.letrec<{ node: Node }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 3 },
    arbLeaf,
    fc.dictionary(arbKey, tie("node"), { minKeys: 1, maxKeys: 3 }).map(
      (fields) => ({ kind: "object" as const, fields }),
    ),
    fc.array(tie("node"), { minLength: 1, maxLength: 1 }).map((items) => ({
      kind: "array" as const,
      items,
    })),
    tie("node").map((entry) => ({ kind: "record" as const, entry })),
    tie("node").map((member) => ({ kind: "union" as const, member })),
  ),
}));

const arbArguments = fc.dictionary(arbKey, arbNode, { minKeys: 1, maxKeys: 3 });

const arbMethodArguments = fc.dictionary(
  fc.constantFrom("e", "f", "g", "h"),
  arbNode,
  { minKeys: 1, maxKeys: 3 },
);

function schemaOf(node: Node): z.ZodTypeAny {
  switch (node.kind) {
    case "leaf":
      return node.marked ? z.string().meta({ sensitive: true }) : z.string();
    case "object":
      return objectSchema(node.fields);
    case "array":
      return z.array(schemaOf(node.items[0]));
    case "record":
      return z.record(z.string(), schemaOf(node.entry));
    case "union":
      return z.union([z.number(), schemaOf(node.member)]);
  }
}

function objectSchema(fields: Record<string, Node>): z.ZodTypeAny {
  return z.object(
    Object.fromEntries(
      Object.entries(fields).map(([key, node]) => [key, schemaOf(node)]),
    ),
  );
}

function valueOf(node: Node): unknown {
  switch (node.kind) {
    case "leaf":
      return node.text;
    case "object":
      return objectValue(node.fields);
    case "array":
      return node.items.map(valueOf);
    case "record":
      return { entry: valueOf(node.entry) };
    case "union":
      return valueOf(node.member);
  }
}

function objectValue(fields: Record<string, Node>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, node]) => [key, valueOf(node)]),
  );
}

function leaves(node: Node): Leaf[] {
  switch (node.kind) {
    case "leaf":
      return [node];
    case "object":
      return Object.values(node.fields).flatMap(leaves);
    case "array":
      return node.items.flatMap(leaves);
    case "record":
      return leaves(node.entry);
    case "union":
      return leaves(node.member);
  }
}

function typeOf(
  args: z.ZodTypeAny,
  globalArguments: z.ZodTypeAny,
): BehaviorSchemas {
  return {
    globalArguments,
    methods: {
      run: {
        description: "",
        arguments: args,
        execute: () => Promise.resolve({}),
      },
    },
  };
}

function behavior(data: Record<string, unknown>): PromotionItem {
  return PromotionItem.behavior("@acme/edge", {
    id: ID,
    name: "edge",
    version: 1,
    ...data,
  });
}

Deno.test("refusedSensitivePaths property: refuses one path per sensitive value that is not a vault reference, accepts the rest, and spells no value", () => {
  fc.assert(
    fc.property(arbArguments, arbMethodArguments, (globals, method) => {
      const refused = refusedSensitivePaths(
        behavior({
          globalArguments: objectValue(globals),
          methods: { run: { arguments: objectValue(method) } },
        }),
        typeOf(objectSchema(method), objectSchema(globals)),
      );
      const bad = [...Object.values(globals), ...Object.values(method)]
        .flatMap(leaves).filter((leaf) => leaf.bad);
      assertEquals(refused.length, bad.length);
      for (const path of refused) assert(!path.includes(CANARY), path);
    }),
    { numRuns: 500 },
  );
});

Deno.test("refusedSensitivePaths property: a global is refused when only a method's schema marks it", () => {
  fc.assert(
    fc.property(arbArguments, fc.boolean(), (globals, declared) => {
      const type = typeOf(objectSchema(globals), z.looseObject({}));
      const refused = refusedSensitivePaths(
        behavior({ globalArguments: objectValue(globals) }),
        declared ? type : { methods: type.methods },
      );
      const bad = Object.values(globals).flatMap(leaves)
        .filter((leaf) => leaf.bad);
      assertEquals(refused.length, bad.length);
    }),
    { numRuns: 300 },
  );
});

interface Declaration {
  value: Record<string, unknown>;
  bad: boolean;
}

const arbDeclaration: fc.Arbitrary<Declaration> = fc.letrec<
  { declaration: Declaration }
>((tie) => ({
  declaration: fc.record({
    type: fc.option(fc.constantFrom("string", "object", "array"), {
      nil: undefined,
    }),
    description: fc.option(fc.string(), { nil: undefined }),
    bad: fc.option(
      fc.constantFrom("default", "enum", "const", "examples", "x-value"),
      { nil: undefined, freq: 4 },
    ),
    child: fc.option(
      fc.tuple(
        fc.constantFrom("properties", "items", "additionalProperties"),
        tie("declaration"),
      ),
      { nil: undefined, maxDepth: 3 },
    ),
  }).map(({ type, description, bad, child }) => ({
    value: {
      ...(type ? { type } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(bad ? { [bad]: [CANARY] } : {}),
      ...(child
        ? {
          [child[0]]: child[0] === "properties"
            ? { inner: child[1].value }
            : child[1].value,
        }
        : {}),
    },
    bad: bad !== undefined || (child?.[1].bad ?? false),
  })),
})).declaration;

Deno.test("refusedSensitivePaths property: an input named for a sensitive argument is refused exactly when it declares more than its shape, with or without properties", () => {
  const sensitive = z.object({
    token: z.string().meta({ sensitive: true }),
    config: z.object({ key: z.string().meta({ sensitive: true }) }),
    region: z.string(),
  });
  fc.assert(
    fc.property(
      fc.dictionary(
        fc.constantFrom("token", "config", "region", "other"),
        arbDeclaration,
      ),
      fc.boolean(),
      fc.boolean(),
      (declared, withProperties, asGlobal) => {
        const inputs = Object.fromEntries(
          Object.entries(declared).map(([name, { value }]) => [name, value]),
        );
        const refused = refusedSensitivePaths(
          behavior({
            inputs: withProperties ? { properties: inputs } : inputs,
          }),
          asGlobal
            ? typeOf(z.object({}), sensitive)
            : typeOf(sensitive, z.object({})),
        );
        const bad = Object.entries(declared).filter(([name, { bad }]) =>
          bad && (name === "token" || name === "config")
        ).map(([name]) => name);
        assertEquals(
          new Set(refused.map((path) => path.split(".")[1])),
          new Set(bad),
        );
        for (const path of refused) assert(!path.includes(CANARY), path);
      },
    ),
    { numRuns: 500 },
  );
});

Deno.test("isSensitiveArgument property: names every argument the value walk reports a value under", () => {
  fc.assert(
    fc.property(
      arbArguments,
      fc.dictionary(
        arbKey,
        fc.oneof(
          fc.jsonValue({ maxDepth: 3 }),
          fc.constant("${{ inputs.x }}"),
        ),
      ),
      fc.constantFrom(
        (schema: z.ZodTypeAny) => schema,
        (schema: z.ZodTypeAny) => schema.optional(),
        (schema: z.ZodTypeAny) => z.any().pipe(schema),
        (schema: z.ZodTypeAny) => z.preprocess((value) => value, schema),
        (schema: z.ZodTypeAny) => z.union([z.string(), schema]),
        (schema: z.ZodTypeAny) => schema.meta({ sensitive: true }),
      ),
      (fields, args, wrap) => {
        const schema = wrap(objectSchema(fields));
        for (const { keys } of findSensitiveArgumentValues(schema, args)) {
          if (keys.length > 0) {
            assert(isSensitiveArgument(schema, String(keys[0])), `${keys[0]}`);
          } else {
            for (const key of Object.keys(args)) {
              assert(isSensitiveArgument(schema, key), key);
            }
          }
        }
      },
    ),
    { numRuns: 500 },
  );
});

type Wrap = (schema: z.ZodTypeAny) => z.ZodTypeAny;

const asText = (value: unknown) =>
  typeof value === "object" && value !== null
    ? String(Object.values(value)[0])
    : String(value);

const arbFieldGlobal = fc.constantFrom<z.ZodTypeAny>(
  z.string(),
  z.string().trim().toLowerCase(),
  z.coerce.string(),
  z.any(),
  z.any().overwrite((v) => ({ token: asText(v) })),
  z.unknown().overwrite((v) => asText(v)),
  z.string().catch((c) => asText(c.input)),
  z.object({ plain: z.any(), token: z.any() }).partial().overwrite((v) => ({
    token: v.plain ?? v.token,
  })),
  z.object({ token: z.string() }).catch((c) => ({ token: asText(c.input) })),
  z.record(z.string().toLowerCase(), z.any()),
  z.any().transform((v) => ({ token: asText(v) })),
  z.preprocess((v) => asText(v), z.string()),
  z.object({ kind: z.string().toLowerCase(), token: z.any() }),
  z.object({
    kind: z.string().transform((kind) => kind.toLowerCase()),
    token: z.any(),
  }),
  z.object({ token: z.any() }),
);

const arbWrap = fc.constantFrom<Wrap>(
  (schema) => schema,
  (schema) => schema.optional(),
  (schema) => schema.nullable(),
  (schema) => schema.readonly(),
  (schema) => z.union([z.boolean(), schema]),
);

const arbRootGlobal = fc.tuple(arbFieldGlobal, arbWrap).chain(
  ([field, wrap]) =>
    fc.constantFrom<z.ZodTypeAny>(
      z.object({ v: wrap(field) }),
      wrap(z.object({ v: field })),
      z.looseObject({}).overwrite((all) => ({ v: Object.values(all)[0] })),
      z.looseObject({ v: field }).transform((all) => ({ ...all })),
      z.record(z.string().toLowerCase(), field),
      z.object({ v: z.string() }).catch((c) => ({ v: asText(c.input) })),
    ),
);

const arbMarked = fc.constantFrom<z.ZodTypeAny>(
  z.object({ v: z.string().meta({ sensitive: true }) }),
  z.object({ v: z.object({ token: z.string().meta({ sensitive: true }) }) }),
  z.object({ v: z.union([z.number(), z.string().meta({ sensitive: true })]) }),
  z.object({
    v: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("a"),
        token: z.string().meta({ sensitive: true }),
      }),
      z.object({ kind: z.literal("A"), token: z.string() }),
    ]),
  }),
  z.object({
    v: z.union([
      z.object({
        kind: z.literal("a").default("a"),
        token: z.string().meta({ sensitive: true }),
      }),
      z.object({ kind: z.literal("A"), token: z.string() }),
    ]),
  }),
);

const arbHeld = fc.constantFrom<unknown>(
  CANARY,
  { plain: CANARY },
  { token: CANARY },
  { TOKEN: CANARY },
  { kind: "A", token: CANARY },
  { kind: "a", token: CANARY },
).chain((value) =>
  fc.constantFrom("v", "V", "other").map((name) => ({ [name]: value }))
);

// only marked places of arbMarked: a plain member is the one tagged A
function deliversCanary(parsed: unknown): boolean {
  const v = (parsed as { v: unknown }).v;
  if (v === CANARY) return true;
  const { kind, token } = v as { kind?: string; token?: unknown };
  return kind !== "A" && token === CANARY;
}

Deno.test("refusedSensitivePaths property: a literal that really reaches a method's sensitive argument through the parse of the globals is refused", () => {
  let reached = 0;
  fc.assert(
    fc.property(arbRootGlobal, arbMarked, arbHeld, (globals, method, held) => {
      const parsed = globals.safeParse(held);
      const run = parsed.success ? method.safeParse(parsed.data) : parsed;
      if (!run.success || !deliversCanary(run.data)) return;
      reached++;
      const refused = refusedSensitivePaths(
        behavior({ globalArguments: held }),
        typeOf(method, globals),
      );
      assert(refused.length > 0, JSON.stringify(held));
      for (const path of refused) assert(!path.includes(CANARY), path);
    }),
    { numRuns: 4000 },
  );
  assert(reached > 100, `${reached}`);
});
