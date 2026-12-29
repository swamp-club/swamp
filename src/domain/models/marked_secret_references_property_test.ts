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
import fc from "fast-check";
import { z } from "zod";
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { secretReadKey } from "../vaults/secret_loader.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import { markedSecretReferences } from "./marked_secret_references.ts";

type Layer = "object" | "array" | "record" | "optional" | "union";

const layers = fc.array(
  fc.constantFrom<Layer>("object", "array", "record", "optional", "union"),
  { maxLength: 5 },
);

function nested(
  path: readonly Layer[],
  sensitive: boolean,
  leaf: string,
): { schema: z.ZodTypeAny; value: unknown } {
  let schema: z.ZodTypeAny = sensitive
    ? z.string().meta({ sensitive: true })
    : z.string();
  let value: unknown = leaf;
  for (const layer of path) {
    if (layer === "object") {
      schema = z.object({ f: schema, other: z.string().optional() });
      value = { f: value };
    } else if (layer === "record") {
      schema = z.record(z.string(), schema);
      value = { k: value };
    } else if (layer === "array") {
      schema = z.array(schema);
      value = [value];
    } else if (layer === "optional") {
      schema = schema.optional();
    } else {
      schema = z.union([z.number(), schema]);
    }
  }
  return { schema, value };
}

Deno.test("markedSecretReferences: marks exactly the references that reach a sensitive position, however deep", () => {
  const field = fc.record({
    path: layers,
    sensitive: fc.boolean(),
    key: fc.constantFrom("a", "b", "c", "d"),
    prefix: fc.constantFrom("", "Bearer "),
  });
  fc.assert(
    fc.property(fc.array(field, { maxLength: 6 }), (fields) => {
      const bag = new VaultSecretBag(new SecretBagRegistry());
      const shape: Record<string, z.ZodTypeAny> = {};
      const args: Record<string, unknown> = {};
      const expected = new Set<string>();
      fields.forEach(({ path, sensitive, key, prefix }, index) => {
        const reference = { vaultName: "v", key };
        const sentinel = bag.addSecret(reference, "test.location");
        const built = nested(path, sensitive, prefix + sentinel);
        shape[`arg${index}`] = built.schema;
        args[`arg${index}`] = built.value;
        if (sensitive) expected.add(secretReadKey(reference));
      });
      const marked = markedSecretReferences(
        [{ schema: z.object(shape), args }],
        bag.registry,
      );
      assertEquals([...marked].sort(), [...expected].sort());
    }),
  );
});
