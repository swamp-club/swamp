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
import { Definition } from "../../domain/definitions/definition.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { createLibSwampContext } from "../context.ts";
import { collect } from "../testing.ts";
import { modelGet, type ModelGetData, type ModelGetEvent } from "./get.ts";

const TYPE = ModelType.create("test/stored");
const REFERENCE = "${{ vault.get('prod', 'token') }}";
const CANARY = "hunter2canary";

interface Planted {
  schema: z.ZodTypeAny;
  value: unknown;
  refused: boolean;
}

const secret = () => z.string().meta({ sensitive: true });

const arbSecret = fc.constantFrom<[unknown, boolean]>(
  [REFERENCE, false],
  [null, false],
  [CANARY, true],
  [`x ${REFERENCE}`, true],
  [`\${{ literal('${CANARY}') }}`, true],
  [`\${{ inputs.${CANARY} }}`, true],
);

const arbPlanted: fc.Arbitrary<Planted> = arbSecret.chain(
  ([value, refused]) =>
    fc.constantFrom<Planted>(
      { schema: secret(), value, refused },
      { schema: z.array(secret()), value: [REFERENCE, value], refused },
      { schema: z.array(secret()), value: [], refused: false },
      { schema: z.record(z.string(), secret()), value: { k: value }, refused },
      { schema: z.record(z.string(), secret()), value: {}, refused: false },
      {
        schema: z.object({ deep: z.object({ token: secret() }) }),
        value: { deep: { token: value } },
        refused,
      },
      {
        schema: z.object({ note: z.string(), token: secret() }),
        value: { note: "plain", token: value },
        refused,
      },
    ),
);

// names of their own, since a global also fills the method argument of its name
const arbGlobals = fc.dictionary(fc.constantFrom("a", "b", "c"), arbPlanted);
const arbMethod = fc.dictionary(fc.constantFrom("d", "e", "f"), arbPlanted);

const pick = <K extends keyof Planted>(
  planted: Record<string, Planted>,
  field: K,
) =>
  Object.fromEntries(
    Object.entries(planted).map(([key, entry]) => [key, entry[field]]),
  );

async function reply(
  definition: Definition,
  modelDef: ModelDefinition,
): Promise<ModelGetData> {
  const events = await collect<ModelGetEvent>(modelGet(
    createLibSwampContext(),
    {
      lookupDefinition: () => Promise.resolve({ definition, type: TYPE }),
      getModelDef: () => modelDef,
    },
    definition.name,
    { mayReturnDefinition: () => true },
  ));
  const last = events[events.length - 1];
  assert(last.kind === "completed");
  return last.data;
}

Deno.test("modelGet property: a definition is returned exactly when every planted sensitive value is a vault reference or holds nothing", async () => {
  await fc.assert(
    fc.asyncProperty(
      arbGlobals,
      arbMethod,
      fc.option(fc.constantFrom("default", "enum"), { nil: undefined }),
      async (globals, method, keyword) => {
        const definition = Definition.create({
          name: "stored",
          globalArguments: pick(globals, "value"),
          methods: { run: { arguments: pick(method, "value") } },
          inputs: {
            properties: { secret: keyword ? { [keyword]: [CANARY] } : {} },
          },
        });
        const data = await reply(definition, {
          type: TYPE,
          version: "2026.01.01.1",
          globalArguments: z.object(pick(globals, "schema")),
          methods: {
            run: {
              description: "",
              arguments: z.object({
                ...pick(method, "schema"),
                secret: secret().optional(),
              }),
              execute: () => Promise.resolve({}),
            },
          },
        });
        const refused = keyword !== undefined ||
          [...Object.values(globals), ...Object.values(method)]
            .some((entry) => entry.refused);
        assertEquals(data.definition === undefined, refused);
        assert(!JSON.stringify(data).includes(CANARY));
      },
    ),
    { numRuns: 300 },
  );
});
