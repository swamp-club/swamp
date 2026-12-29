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
import { z } from "zod";
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import { markedSecretReferences } from "./marked_secret_references.ts";

const secret = () => z.string().meta({ sensitive: true });

function issued() {
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const issue = (key: string) =>
    bag.addSecret({ vaultName: "v", key }, "test.location");
  return { bag, issue };
}

const keysOf = (marked: ReadonlySet<string>) =>
  [...marked].map((id) => id.split("\u0000")[1]).sort();

const SHAPES: {
  what: string;
  schema: z.ZodTypeAny;
  args: (s: string) => Record<string, unknown>;
}[] = [
  { what: "a string", schema: z.object({ a: secret() }), args: (a) => ({ a }) },
  {
    what: "an optional string",
    schema: z.object({ a: secret().optional() }),
    args: (a) => ({ a }),
  },
  {
    what: "a number",
    schema: z.object({ a: z.number().meta({ sensitive: true }) }),
    args: (a) => ({ a }),
  },
  {
    what: "a url",
    schema: z.object({ a: z.url().meta({ sensitive: true }) }),
    args: (a) => ({ a }),
  },
  {
    what: "longer text",
    schema: z.object({ a: secret() }),
    args: (s) => ({ a: `Bearer ${s}` }),
  },
  {
    what: "an array element",
    schema: z.object({ a: z.array(secret()) }),
    args: (s) => ({ a: [s] }),
  },
  {
    what: "a record value",
    schema: z.object({ a: z.record(z.string(), secret()) }),
    args: (k) => ({ a: { k } }),
  },
  {
    what: "a discriminated union's branch",
    schema: z.object({
      a: z.discriminatedUnion("k", [
        z.object({ k: z.literal("x"), t: secret() }),
        z.object({ k: z.literal("y"), t: z.string() }),
      ]),
    }),
    args: (t) => ({ a: { k: "x", t } }),
  },
  {
    what: "a union branch the sentinel itself does not satisfy",
    schema: z.object({
      a: z.union([
        z.object({ port: z.number(), t: secret() }),
        z.object({ h: z.string() }),
      ]),
    }),
    args: (s) => ({ a: { port: s, t: s } }),
  },
  {
    what: "a preprocessed object",
    schema: z.object({
      a: z.preprocess((v) => v, z.object({ t: secret() })),
    }),
    args: (t) => ({ a: { t } }),
  },
  {
    what: "a transformed string",
    schema: z.object({ a: secret().transform((v) => v.length) }),
    args: (a) => ({ a }),
  },
  {
    what: "an object transformed whole",
    schema: z.object({ t: secret() }).transform((v) => v),
    args: (t) => ({ t }),
  },
  {
    what: "JSON text the schema reads as an object",
    schema: z.object({ a: z.object({ t: secret() }) }),
    args: (t) => ({ a: JSON.stringify({ t }) }),
  },
  {
    what: "a whole object kept in the vault",
    schema: z.object({ a: z.object({ b: z.object({ t: secret() }) }) }),
    args: (b) => ({ a: { b } }),
  },
];

for (const { what, schema, args } of SHAPES) {
  Deno.test(`markedSecretReferences: ${what} at a sensitive position marks its reference`, () => {
    const { bag, issue } = issued();
    const marked = markedSecretReferences(
      [{ schema, args: args(issue("k")) }],
      bag.registry,
    );
    assertEquals(keysOf(marked), ["k"]);
  });
}

Deno.test("markedSecretReferences: a reference at an unmarked position is not marked, beside a marked one or without a schema", () => {
  const { bag, issue } = issued();
  const args = { region: issue("region"), token: issue("token") };
  const schema = z.object({ region: z.string(), token: secret() });
  assertEquals(
    keysOf(markedSecretReferences([{ schema, args }], bag.registry)),
    ["token"],
  );
  assertEquals(
    keysOf(markedSecretReferences([{ schema: undefined, args }], bag.registry)),
    [],
  );
});

Deno.test("markedSecretReferences: a reference one schema leaves plain and another marks is marked", () => {
  const { bag, issue } = issued();
  const args = { token: issue("token") };
  const parts = [
    { schema: z.object({ token: z.string() }), args },
    { schema: z.object({ token: secret() }), args },
  ];
  for (const order of [parts, parts.toReversed()]) {
    assertEquals(
      keysOf(markedSecretReferences(order, bag.registry)),
      ["token"],
    );
  }
});

Deno.test("markedSecretReferences: a value read from a stored sensitive field is marked wherever it goes", () => {
  const { bag } = issued();
  const byReference = bag.addDataReference(
    { vaultName: "v", key: "stored" },
    "data.latest('db', 'state').password",
  );
  const held = bag.addDataSecret("held", { vaultName: "v", key: "held" });
  const args = { a: { urls: [`postgres://u:${byReference}@db`] }, b: held };
  assertEquals(
    keysOf(
      markedSecretReferences(
        [{ schema: z.object({}).passthrough(), args }],
        bag.registry,
      ),
    ),
    ["held", "stored"],
  );
});
