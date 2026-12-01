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

import { assertEquals, assertThrows } from "@std/assert";
import { z } from "zod";
import { UserError } from "../errors.ts";
import { PromotionItem } from "./promotion_item.ts";
import {
  type BehaviorSchemas,
  refusedSensitivePaths,
} from "./vault_reference_rule.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";
const TYPE = "@acme/edge";
const REFERENCE = "${{ vault.get('prod', 'token') }}";

const sensitive = () => z.string().meta({ sensitive: true });

function typeOf(
  args: z.ZodTypeAny,
  globalArguments?: z.ZodTypeAny,
): BehaviorSchemas {
  return {
    ...(globalArguments ? { globalArguments } : {}),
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
  return PromotionItem.behavior(TYPE, {
    id: ID,
    name: "edge",
    version: 1,
    ...data,
  });
}

/** the same arguments as a method's and as globals, without their base path */
function refusedBothWays(
  schema: z.ZodTypeAny,
  args: Record<string, unknown>,
): string[] {
  const asMethod = refusedSensitivePaths(
    behavior({ methods: { run: { arguments: args } } }),
    typeOf(schema),
  ).map((path) => path.replace("methods.run.arguments", ""));
  const asGlobal = refusedSensitivePaths(
    behavior({ globalArguments: args }),
    typeOf(z.object({}), schema),
  ).map((path) => path.replace("globalArguments", ""));
  assertEquals(asGlobal, asMethod);
  return asMethod;
}

const SCALAR = z.object({ token: sensitive() });

Deno.test("refusedSensitivePaths: a vault reference with constant arguments passes", () => {
  for (
    const text of [
      REFERENCE,
      '${{ vault.get("prod", "token") }}',
      "${{ vault.get(prod, token) }}",
      "${{ vault.get(op-vault, path/to/token) }}",
      "${{vault.get('prod','token')}}",
      "${{\n  vault.get( 'prod' , 'db.password' )\n}}",
      "${{ vault.get('prod', 'a}}b') }}",
    ]
  ) {
    assertEquals(refusedBothWays(SCALAR, { token: text }), [], text);
  }
});

Deno.test("refusedSensitivePaths: anything else in a sensitive argument is refused", () => {
  for (
    const text of [
      "hunter2",
      "",
      " ",
      "${{ 'hunter2' }}",
      "${{ literal('hunter2') }}",
      "${{ vault.get('prod', 'token') + 'hunter2' }}",
      "${{ true ? 'hunter2' : vault.get('prod', 'token') }}",
      "${{ inputs.token }}",
      "${{ self.globalArguments.other }}",
      "${{ model.other.definition.inputs.x }}",
      "${{ vault.get( }}",
      "${{ }}",
      "${{ vault.get('prod', 'token')",
      `Bearer ${REFERENCE}`,
      `${REFERENCE} `,
      ` ${REFERENCE}`,
      `${REFERENCE}\n`,
      `${REFERENCE}${REFERENCE}`,
      "${{ vault.get('prod', 'token') // hunter2 }}",
      "${{ vault.get('prod', 'token' // hunter2\n) }}",
      "${{ vault.get('prod', // hunter2\n 'token') }}",
      "${{ // hunter2\n vault.get('prod', 'token') }}",
      "${{ vault.get(`it's`, 'k' // hunter2'\n) }}",
      "${{ vault.get('prod', 'token', 'hunter2') }}",
      "${{ vault.get('prod') }}",
      "${{ vault.get('prod', 'to' + 'ken') }}",
      "${{ vault.get('prod', inputs.key) }}",
      "${{ vault.get('prod', '') }}",
      "${{ (vault.get('prod', 'token')) }}",
      "${{ vault.get('prod', 'token').field }}",
      "${{ [vault.get('prod', 'token')] }}",
    ]
  ) {
    assertEquals(refusedBothWays(SCALAR, { token: text }), [".token"], text);
  }
  for (const value of [0, 7, false, true, { a: REFERENCE }]) {
    assertEquals(refusedBothWays(SCALAR, { token: value }), [".token"]);
  }
});

Deno.test("refusedSensitivePaths: a null or absent sensitive argument and any plain one pass", () => {
  const schema = z.object({ token: sensitive().nullish(), region: z.string() });
  assertEquals(refusedBothWays(schema, { token: null, region: "us" }), []);
  assertEquals(refusedBothWays(schema, { region: "${{ inputs.x }}" }), []);
});

Deno.test("refusedSensitivePaths: sensitive fields in a record, an array, a tuple and a nested object", () => {
  const schema = z.object({
    map: z.record(z.string(), sensitive()),
    list: z.array(z.object({ key: sensitive() })),
    pair: z.tuple([z.string(), sensitive()]),
    nested: z.object({ deep: z.object({ token: sensitive() }) }),
  });
  assertEquals(
    refusedBothWays(schema, {
      map: { a: REFERENCE, b: "hunter2" },
      list: [{ key: REFERENCE }, { key: "hunter2" }],
      pair: ["user", "hunter2"],
      nested: { deep: { token: "hunter2" } },
    }).toSorted(),
    [".list[1].key", ".map.b", ".nested.deep.token", ".pair[1]"],
  );
  assertEquals(
    refusedBothWays(schema, {
      map: "${{ inputs.map }}",
      list: REFERENCE,
      pair: ["user", REFERENCE],
      nested: { deep: "${{ {'token': 'hunter2'} }}" },
    }).toSorted(),
    [".map", ".nested.deep"],
  );
});

Deno.test("refusedSensitivePaths: an expression in place of a union that has a sensitive member is refused", () => {
  const schema = z.object({
    auth: z.union([z.string(), z.object({ token: sensitive() })]),
  });
  for (const auth of ["${{ inputs.x }}", "${{ {'token': 'hunter2'} }}"]) {
    assertEquals(refusedBothWays(schema, { auth }), [".auth"], auth);
  }
  assertEquals(
    refusedBothWays(schema, { auth: ' {"token":"hunter2"}' }),
    [".auth"],
  );
  assertEquals(
    refusedSensitivePaths(
      behavior({ globalArguments: { auth: '{"token":"hunter2"}' } }),
      typeOf(schema, z.object({ auth: z.object({ token: z.string() }) })),
    ),
    ["globalArguments.auth"],
  );
  assertEquals(refusedBothWays(schema, { auth: "anonymous" }), []);
  assertEquals(
    refusedBothWays(schema, { auth: { token: "hunter2" } }),
    [".auth.token"],
  );
});

Deno.test("refusedSensitivePaths: a marked array passes when every element does, and a marked object's keys are never named", () => {
  const schema = z.object({
    list: z.array(z.string()).meta({ sensitive: true }).optional(),
    map: z.record(z.string(), sensitive()).meta({ sensitive: true }).optional(),
  });
  assertEquals(refusedBothWays(schema, { list: [] }), []);
  assertEquals(refusedBothWays(schema, { list: [REFERENCE, REFERENCE] }), []);
  assertEquals(
    refusedBothWays(schema, { list: [REFERENCE, "hunter2"] }),
    [".list"],
  );
  assertEquals(refusedBothWays(schema, { map: {} }), []);
  assertEquals(
    refusedBothWays(schema, { map: { hunter2: "hunter3" } }),
    [".map"],
  );
});

Deno.test("refusedSensitivePaths: the raw input of a pipe into a sensitive field is checked, and a marked root refuses its arguments whole", () => {
  const piped = z.object({
    key: z.string().transform((v) => v).pipe(sensitive()),
  });
  assertEquals(refusedBothWays(piped, { key: "hunter2" }), [".key"]);
  assertEquals(refusedBothWays(piped, { key: REFERENCE }), []);
  const renamed = z.object({
    auth: z.object({ bearer: z.string() }).transform(({ bearer }) => ({
      token: bearer,
    })).pipe(z.object({ token: sensitive() })),
  });
  assertEquals(
    refusedBothWays(renamed, { auth: { bearer: "hunter2" } }),
    [".auth"],
  );
  const root = z.object({ key: z.string() }).meta({ sensitive: true });
  assertEquals(refusedBothWays(root, { key: "hunter2" }), [""]);
});

Deno.test("refusedSensitivePaths: a type that is not loaded, and arguments for a method the type does not define", () => {
  const item = behavior({ methods: { gone: { arguments: { a: "x" } } } });
  assertEquals(refusedSensitivePaths(item, undefined), ["type"]);
  assertEquals(refusedSensitivePaths(item, typeOf(SCALAR)), ["methods.gone"]);
  for (const name of ["constructor", "toString"]) {
    assertEquals(
      refusedSensitivePaths(
        behavior({ methods: { [name]: { arguments: { a: "x" } } } }),
        typeOf(SCALAR),
      ),
      [`methods.${name}`],
    );
  }
  assertEquals(
    refusedSensitivePaths(
      behavior({ methods: { gone: { arguments: {} }, bare: {} } }),
      typeOf(SCALAR),
    ),
    [],
  );
});

Deno.test("refusedSensitivePaths: a global that fills a method's sensitive argument is checked, whatever the global schema marks", () => {
  for (
    const globals of [undefined, z.object({ token: z.string() })]
  ) {
    for (const token of ["hunter2", "${{ inputs.other }}"]) {
      assertEquals(
        refusedSensitivePaths(
          behavior({ globalArguments: { token, region: "us" } }),
          typeOf(SCALAR, globals),
        ),
        ["globalArguments.token"],
      );
    }
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: { token: REFERENCE, region: "us" } }),
        typeOf(SCALAR, globals),
      ),
      [],
    );
  }
  assertEquals(
    refusedSensitivePaths(
      behavior({ globalArguments: { region: "us" } }),
      typeOf(z.record(z.string(), sensitive())),
    ),
    [],
  );
});

Deno.test("refusedSensitivePaths: a global schema that reshapes its arguments can fill a method's sensitive one under another name", () => {
  const object = z.object({ bearer: z.string(), region: z.string() });
  const rename = z.object({ token: z.string() });
  for (
    const globals of [
      object.transform(({ bearer }) => ({ token: bearer })),
      z.preprocess((value) => value, rename),
      object.transform(({ bearer }) => ({ token: bearer })).pipe(rename),
    ]
  ) {
    const type = typeOf(SCALAR, globals);
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: { bearer: "hunter2" } }),
        type,
      ),
      ["globalArguments.bearer"],
    );
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: { bearer: REFERENCE } }),
        type,
      ),
      [],
    );
    assertEquals(
      refusedSensitivePaths(
        behavior({ inputs: { properties: { bearer: { default: "x" } } } }),
        type,
      ),
      ["inputs.bearer.default"],
    );
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: { bearer: "x" } }),
        typeOf(z.object({ name: z.string() }), globals),
      ),
      [],
    );
  }
});

Deno.test("refusedSensitivePaths: a record of globals fills by name, and one that an overwrite renames is judged argument by argument", () => {
  const record = z.record(z.string(), z.string());
  const item = behavior({ globalArguments: { token: "x", region: "us" } });
  assertEquals(
    refusedSensitivePaths(item, typeOf(SCALAR, record)),
    ["globalArguments.token"],
  );
  assertEquals(
    refusedSensitivePaths(
      behavior({ globalArguments: { bearer: "hunter2" } }),
      typeOf(
        SCALAR,
        record.overwrite(({ bearer }) => ({ token: bearer })),
      ),
    ),
    ["globalArguments.bearer"],
  );
});

Deno.test("refusedSensitivePaths: a transform on one global is judged by its own name alone", () => {
  const globals = z.object({
    auth: z.string().transform((token) => ({ token })),
    region: z.string().transform((value) => value.toLowerCase()),
  });
  const method = z.object({
    auth: z.union([z.string(), z.object({ token: sensitive() })]),
  });
  assertEquals(
    refusedSensitivePaths(
      behavior({ globalArguments: { auth: "hunter2", region: "US" } }),
      typeOf(method, globals),
    ),
    ["globalArguments.auth"],
  );
  assertEquals(
    refusedSensitivePaths(
      behavior({ globalArguments: { auth: REFERENCE, region: "US" } }),
      typeOf(method, globals),
    ),
    [],
  );
});

const PLAIN = z.object({
  plain: z.string().optional(),
  token: z.string().optional(),
});
const MARKED = z.object({
  plain: z.string().optional(),
  token: sensitive().optional(),
});
const AUTH = z.object({ auth: z.object({ token: sensitive() }) });
const UNION = z.object({ v: z.union([z.number(), sensitive()]) });
const TAGGED = z.object({
  c: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("b"), val: sensitive() }),
    z.object({ kind: z.literal("B"), val: z.string() }),
  ]),
});
const moved = (v: unknown) => ({ token: (v as { plain?: string }).plain });
const tagged = (kind: z.ZodTypeAny) =>
  z.object({ c: z.object({ kind, val: z.string() }) });

const RESHAPING: [
  string,
  z.ZodTypeAny,
  z.ZodTypeAny,
  Record<string, unknown>,
][] = [
  [
    "an overwrite on an object in a field",
    z.object({ auth: PLAIN.overwrite(moved) }),
    AUTH,
    { auth: { plain: "hunter2" } },
  ],
  [
    "a catch in a field",
    z.object({
      auth: z.object({ token: z.string() }).catch((c) => ({
        token: String(moved(c.input).token),
      })),
    }),
    AUTH,
    { auth: { plain: "hunter2" } },
  ],
  [
    "a root overwrite",
    PLAIN.overwrite(moved),
    SCALAR,
    { plain: "hunter2" },
  ],
  [
    "a root overwrite under optional",
    PLAIN.overwrite(moved).optional(),
    SCALAR,
    { plain: "hunter2" },
  ],
  [
    "a root catch",
    z.object({ token: z.string() }).catch((c) => ({
      token: String(moved(c.input).token),
    })),
    SCALAR,
    { plain: "hunter2" },
  ],
  [
    "its own overwrite, in a field",
    z.object({ auth: MARKED.overwrite(moved) }),
    z.object({}),
    { auth: { plain: "hunter2" } },
  ],
  [
    "its own overwrite, at the root",
    MARKED.overwrite(moved),
    z.object({}),
    { plain: "hunter2" },
  ],
  ...[z.any(), z.unknown(), z.custom<unknown>()].map((
    open,
  ): [string, z.ZodTypeAny, z.ZodTypeAny, Record<string, unknown>] => [
    `an overwrite on ${open.def.type}`,
    z.object({ auth: (open as z.ZodAny).overwrite(moved) }),
    AUTH,
    { auth: { plain: "hunter2" } },
  ]),
  [
    "a record whose keys are lowercased",
    z.object({ auth: z.record(z.string().toLowerCase(), z.string()) }),
    AUTH,
    { auth: { TOKEN: "hunter2" } },
  ],
  [
    "a root record whose keys are lowercased",
    z.record(z.string().toLowerCase(), z.string()),
    SCALAR,
    { TOKEN: "hunter2" },
  ],
  [
    "a coerced scalar that then fits a sensitive union member",
    z.object({ v: z.coerce.string() }),
    UNION,
    { v: 12345 },
  ],
  [
    "a stringifying catch",
    z.object({ v: z.string().catch((c) => String(c.input)) }),
    UNION,
    { v: 12345 },
  ],
  [
    "an overwrite to a string",
    z.object({ v: z.any().overwrite(String) }),
    UNION,
    { v: 12345 },
  ],
  [
    "a lowercased discriminator",
    tagged(z.string().toLowerCase()),
    TAGGED,
    { c: { kind: "B", val: "hunter2" } },
  ],
  [
    "a transformed discriminator",
    tagged(z.string().transform((kind) => kind.toLowerCase())),
    TAGGED,
    { c: { kind: "B", val: "hunter2" } },
  ],
  [
    "a discriminator the global schema strips and the method defaults",
    z.object({ c: z.object({ val: z.string() }) }),
    z.object({
      c: z.union([
        z.object({ kind: z.literal("b").default("b"), val: sensitive() }),
        z.object({ kind: z.literal("B"), val: z.string() }),
      ]),
    }),
    { c: { kind: "B", val: "hunter2" } },
  ],
  [
    "a discriminator with a catch",
    tagged(z.literal("b").catch("b")),
    TAGGED,
    { c: { kind: "B", val: "hunter2" } },
  ],
];

Deno.test("refusedSensitivePaths: a global schema whose own code moves or changes a value into a sensitive field is refused", () => {
  for (const [label, globals, args, held] of RESHAPING) {
    const [name] = Object.keys(held);
    const type = typeOf(args, globals);
    const refused = refusedSensitivePaths(
      behavior({ globalArguments: held }),
      type,
    );
    assertEquals(refused.length, 1, label);
    assertEquals(refused[0].startsWith(`globalArguments.${name}`), true, label);
    for (const keyword of ["default", "enum"]) {
      assertEquals(
        refusedSensitivePaths(
          behavior({
            inputs: { properties: { [name]: { [keyword]: [held[name]] } } },
          }),
          type,
        ),
        [`inputs.${name}.${keyword}`],
        label,
      );
    }
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: { [name]: REFERENCE } }),
        type,
      ),
      [],
      label,
    );
  }
});

Deno.test("refusedSensitivePaths: a transformed argument beside the one it selects a root union member for is refused", () => {
  const method = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("b"), val: sensitive() }),
    z.object({ kind: z.literal("B"), val: z.string() }),
  ]);
  for (
    const kind of [
      z.string().transform((kind) => kind.toLowerCase()),
      z.string().toLowerCase(),
    ]
  ) {
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: { kind: "B", val: "hunter2" } }),
        typeOf(method, z.object({ kind, val: z.string() })),
      ),
      ["globalArguments.val"],
    );
  }
});

Deno.test("refusedSensitivePaths: a global schema this Zod did not build counts as reshaping its arguments", () => {
  const foreign = {
    _def: { typeName: "ZodEffects", schema: PLAIN, type: "effects" },
  } as unknown as z.ZodTypeAny;
  const branded = {
    _def: { typeName: "ZodBranded", type: PLAIN },
  } as unknown as z.ZodTypeAny;
  const unread = z.object({ plain: {} as z.ZodTypeAny, token: z.string() });
  for (const globals of [foreign, branded, unread, {} as z.ZodTypeAny]) {
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: { plain: "hunter2" } }),
        typeOf(SCALAR, globals),
      ),
      ["globalArguments.plain"],
    );
  }
});

Deno.test("refusedSensitivePaths: a scalar a global schema trims, catches or coerces passes beside a vault reference, and a global's own union member that marks nothing passes", () => {
  const pass = (
    globals: z.ZodTypeAny,
    args: z.ZodTypeAny,
    held: Record<string, unknown>,
  ) =>
    assertEquals(
      refusedSensitivePaths(
        behavior({ globalArguments: held }),
        typeOf(args, globals),
      ),
      [],
    );
  pass(
    z.object({
      auth: z.object({
        user: z.string().trim(),
        port: z.coerce.number(),
        mode: z.enum(["a", "b"]).catch("a"),
        token: sensitive().trim(),
      }),
    }),
    z.object({ auth: z.looseObject({ token: sensitive() }) }),
    { auth: { user: "ada", port: "22", mode: "a", token: REFERENCE } },
  );
  pass(TAGGED, z.object({}), { c: { kind: "B", val: "ok" } });
  pass(
    z.object({ region: z.string(), auth: PLAIN.overwrite(moved) }),
    AUTH,
    { region: "us" },
  );
});

Deno.test("refusedSensitivePaths: a key inside a global one schema marks whole is not named by another schema", () => {
  const entries = z.object({ map: z.record(z.string(), sensitive()) });
  const whole = z.object({
    map: z.record(z.string(), z.string()).meta({ sensitive: true }),
  });
  const root = z.object({ other: z.string() }).meta({ sensitive: true });
  const item = behavior({ globalArguments: { map: { hunter2: "x" } } });
  for (
    const [method, globals, expected] of [
      [whole, entries, "globalArguments.map"],
      [entries, whole, "globalArguments.map"],
      [root, entries, "globalArguments"],
    ] as [z.ZodTypeAny, z.ZodTypeAny, string][]
  ) {
    assertEquals(
      refusedSensitivePaths(item, typeOf(method, globals)),
      [expected],
    );
  }
});

Deno.test("refusedSensitivePaths: a pipe at the root judges each argument on its own", () => {
  const object = z.object({ token: sensitive(), region: z.string() });
  for (
    const schema of [
      z.preprocess((value) => value, object),
      z.any().pipe(z.preprocess((value) => value, object)),
    ]
  ) {
    assertEquals(refusedBothWays(schema, { token: REFERENCE }), []);
    assertEquals(
      refusedBothWays(schema, { token: REFERENCE, bearer: "hunter2" }),
      [".bearer"],
    );
  }
});

Deno.test("refusedSensitivePaths: a set or map of sensitive values is judged whole", () => {
  const schema = z.object({
    set: z.set(sensitive()).optional(),
    map: z.map(z.string(), sensitive()).optional(),
  });
  assertEquals(
    refusedBothWays(schema, { set: ["hunter2"], map: { a: "hunter2" } }),
    [".set", ".map"],
  );
  assertEquals(refusedBothWays(schema, { set: REFERENCE }), []);
});

Deno.test("refusedSensitivePaths: an argument the loaded type does not declare is not checked", () => {
  assertEquals(refusedBothWays(SCALAR, { old: "x" }), []);
});

const CONFIG = z.object({
  token: sensitive(),
  config: z.object({ key: sensitive() }),
  region: z.string(),
});

function refusedInputs(inputs: Record<string, unknown>, schema = CONFIG) {
  const asMethod = refusedSensitivePaths(behavior({ inputs }), typeOf(schema));
  const asGlobal = refusedSensitivePaths(
    behavior({ inputs }),
    typeOf(z.object({}), schema),
  );
  assertEquals(asGlobal, asMethod);
  return asMethod;
}

Deno.test("refusedSensitivePaths: an input named for a sensitive argument may declare only its shape", () => {
  assertEquals(
    refusedInputs({
      type: "object",
      required: ["token"],
      properties: {
        token: { type: "string", description: "the token" },
        config: {
          type: "object",
          required: ["key"],
          properties: {
            key: { type: "string" },
            list: { type: "array", items: { type: "string" } },
          },
          additionalProperties: { type: "string" },
        },
        region: { type: "string", default: "us", enum: ["us", "eu"] },
      },
      additionalProperties: false,
    }),
    [],
  );
});

Deno.test("refusedSensitivePaths: a default, an enum or another keyword on such an input is refused at every depth", () => {
  for (
    const [declaration, path] of [
      [{ default: "hunter2" }, "token.default"],
      [{ default: null }, "token.default"],
      [{ enum: ["hunter2"] }, "token.enum"],
      [{ const: "hunter2" }, "token.const"],
      [{ examples: ["hunter2"] }, "token.examples"],
      [{ items: { default: "hunter2" } }, "token.items.default"],
      [
        { properties: { a: { properties: { b: { enum: ["hunter2"] } } } } },
        "token.properties.a.properties.b.enum",
      ],
      [
        { additionalProperties: { default: "hunter2" } },
        "token.additionalProperties.default",
      ],
    ] as [Record<string, unknown>, string][]
  ) {
    assertEquals(
      refusedInputs({ properties: { token: declaration } }),
      [`inputs.${path}`],
    );
  }
  assertEquals(
    refusedInputs({
      properties: { config: { properties: { key: { default: "hunter2" } } } },
    }),
    ["inputs.config.properties.key.default"],
  );
});

Deno.test("refusedSensitivePaths: inputs written without properties are read as the run reads them", () => {
  assertEquals(
    refusedInputs({
      token: { default: "hunter2" },
      region: { default: "us" },
    }),
    ["inputs.token.default"],
  );
  assertEquals(refusedInputs({ token: "hunter2" }), ["inputs.token"]);
  assertEquals(refusedInputs({ token: { type: "string" } }), []);
  assertEquals(
    refusedInputs({ token: { properties: "xy" } }),
    ["inputs.token.properties"],
  );
  assertEquals(
    refusedSensitivePaths(
      behavior({
        inputs: { type: "object", required: ["a"], a: { type: "string" } },
      }),
      typeOf(z.record(z.string(), sensitive())),
    ),
    [],
  );
  assertEquals(
    refusedSensitivePaths(
      behavior({ inputs: { additionalProperties: { default: "x" } } }),
      typeOf(z.record(z.string(), sensitive())),
    ),
    ["inputs.additionalProperties.default"],
  );
  assertEquals(
    refusedInputs({ token: { properties: null } }),
    ["inputs.token.properties"],
  );
  assertEquals(
    refusedInputs({ properties: {}, token: { default: "hunter2" } }),
    ["inputs.token.default"],
  );
});

Deno.test("refusedSensitivePaths: a path to an input with a default is refused at the argument", () => {
  assertEquals(
    refusedSensitivePaths(
      behavior({
        inputs: { properties: { other: { default: "hunter2" } } },
        methods: { run: { arguments: { token: "${{ inputs.other }}" } } },
      }),
      typeOf(SCALAR),
    ),
    ["methods.run.arguments.token"],
  );
});

Deno.test("refusedSensitivePaths: a method whose record or catchall holds sensitive values counts every input name", () => {
  const inputs = { properties: { anything: { default: "hunter2" } } };
  for (
    const schema of [
      z.record(z.string(), sensitive()),
      z.object({}).catchall(sensitive()),
    ]
  ) {
    assertEquals(
      refusedSensitivePaths(behavior({ inputs }), typeOf(schema)),
      ["inputs.anything.default"],
    );
  }
  assertEquals(
    refusedSensitivePaths(
      behavior({ inputs }),
      typeOf(z.record(z.string(), z.string())),
    ),
    [],
  );
});

Deno.test("refusedSensitivePaths: escapes a key that would reach the terminal", () => {
  const schema = z.object({ map: z.record(z.string(), sensitive()) });
  assertEquals(
    refusedBothWays(schema, { map: { "a\u001b[2J": "hunter2" } }),
    ['.map["a\\u001b[2J"]'],
  );
});

Deno.test("refusedSensitivePaths: an item of another kind is an error", () => {
  assertThrows(
    () =>
      refusedSensitivePaths(
        PromotionItem.vault("local_encryption", "prod"),
        typeOf(SCALAR),
      ),
    UserError,
  );
});
