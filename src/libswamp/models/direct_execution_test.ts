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

import { UserError } from "../../domain/errors.ts";
import type { RefusedCreateFound } from "../../domain/definitions/refused_create_recovery.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { z } from "zod";
import { ProvenanceMap } from "../../domain/expressions/provenance_map.ts";
import { literalOccurrence } from "../../domain/expressions/cel_grammar.ts";
import {
  AUTO_DEFINITION_LOCK_RETRY_INTERVAL_MS,
  autoDefinitionLockKey,
  createAutoDefinitionLock,
  resolveOrCreateDefinition,
  routeInputsBySchema,
} from "./direct_execution.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import { VaultSecretBag } from "../../domain/vaults/vault_secret_bag.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { DefinitionNameTakenError } from "../../domain/definitions/definition_name_taken.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { RunSensitiveValues } from "../../domain/secrets/mod.ts";
import { deferredExpressionReference } from "../../domain/expressions/deferred_expression.ts";
import {
  observeDiagnosticPhase,
  withDiagnosticArea,
} from "../../domain/diagnostics/diagnostic_phase.ts";
import {
  diagnosticPhases,
  findSpan,
  isChildOf,
  withObservedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";

/** what a run found was created by an earlier run, so changes are saved */
const AUTO_CREATED = {
  isAutoDefinition: () => Promise.resolve(true),
  authorizeRunOnlyArgs: () => {},
};

function createTestModelDef(
  globalArgs?: z.ZodTypeAny,
  methodArgs?: Record<string, z.ZodTypeAny>,
): ModelDefinition {
  const methods: Record<string, {
    description: string;
    arguments: z.ZodTypeAny;
    execute: () => Promise<{ dataHandles: [] }>;
  }> = {};
  for (const [name, args] of Object.entries(methodArgs ?? {})) {
    methods[name] = {
      description: `Test method ${name}`,
      arguments: args,
      execute: () => Promise.resolve({ dataHandles: [] }),
    };
  }
  if (Object.keys(methods).length === 0) {
    methods["run"] = {
      description: "Default test method",
      arguments: z.object({}),
      execute: () => Promise.resolve({ dataHandles: [] }),
    };
  }
  return {
    type: "test/model",
    version: "2026.01.01.1",
    globalArguments: globalArgs,
    methods,
  } as unknown as ModelDefinition;
}

Deno.test("routeInputsBySchema: splits inputs between global and method args", () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string(), account: z.string() }),
    { run: z.object({ instanceId: z.string() }) },
  );

  const result = routeInputsBySchema(
    { region: "us-east-1", account: "123", instanceId: "i-abc" },
    "run",
    modelDef,
  );

  assertEquals("error" in result, false);
  if (!("error" in result)) {
    assertEquals(result.globalArguments, {
      region: "us-east-1",
      account: "123",
    });
    assertEquals(result.methodArguments, { instanceId: "i-abc" });
  }
});

Deno.test("routeInputsBySchema: method args take precedence on ambiguous keys", () => {
  const modelDef = createTestModelDef(
    z.object({ name: z.string() }),
    { run: z.object({ name: z.string() }) },
  );

  const result = routeInputsBySchema({ name: "test" }, "run", modelDef);

  assertEquals("error" in result, false);
  if (!("error" in result)) {
    assertEquals(result.methodArguments, { name: "test" });
    assertEquals(result.globalArguments, {});
  }
});

Deno.test("routeInputsBySchema: rejects unknown keys", () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );

  const result = routeInputsBySchema(
    { region: "us-east-1", id: "123", bogus: "value" },
    "run",
    modelDef,
  );

  assertEquals("error" in result, true);
  if ("error" in result) {
    assertStringIncludes(result.error.message, "bogus");
    assertStringIncludes(result.error.message, "Unknown input");
  }
});

Deno.test("routeInputsBySchema: a :json key for a valid input gets the command-line hint, other unknown keys do not", () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ env: z.record(z.string(), z.string()) }) },
  );

  const result = routeInputsBySchema(
    { "env:json": '{"TOKEN":"hunter2"}', "region:json": '"x"', bogus: "v" },
    "run",
    modelDef,
  );

  assertEquals("error" in result, true);
  if ("error" in result) {
    const message = result.error.message;
    assertStringIncludes(
      message,
      "Unknown input(s): env:json, region:json, bogus",
    );
    assertStringIncludes(message, "env:json: the :json suffix only works");
    assertStringIncludes(message, "give env its value directly");
    assertStringIncludes(message, "give region its value directly");
    assertEquals(message.includes("give bogus"), false);
    assertEquals(message.includes("hunter2"), false);
  }
});

Deno.test("routeInputsBySchema: returns error for unknown method", () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({}) },
  );

  const result = routeInputsBySchema({}, "nonexistent", modelDef);

  assertEquals("error" in result, true);
  if ("error" in result) {
    assertStringIncludes(result.error.message, "Unknown method");
  }
});

Deno.test("routeInputsBySchema: handles no global args schema", () => {
  const modelDef = createTestModelDef(
    undefined,
    { run: z.object({ id: z.string() }) },
  );

  const result = routeInputsBySchema({ id: "abc" }, "run", modelDef);

  assertEquals("error" in result, false);
  if (!("error" in result)) {
    assertEquals(result.methodArguments, { id: "abc" });
    assertEquals(result.globalArguments, {});
  }
});

Deno.test("routeInputsBySchema: handles empty inputs", () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string().optional() }),
    { run: z.object({}) },
  );

  const result = routeInputsBySchema({}, "run", modelDef);

  assertEquals("error" in result, false);
  if (!("error" in result)) {
    assertEquals(result.methodArguments, {});
    assertEquals(result.globalArguments, {});
  }
});

Deno.test("routeInputsBySchema: z.record() method routes non-global keys to method args", () => {
  const modelDef = createTestModelDef(
    z.object({ baseUrl: z.string(), apiKey: z.string() }),
    { send: z.record(z.string(), z.string()) },
  );

  const result = routeInputsBySchema(
    { baseUrl: "https://example.com", someKey: "someValue", other: "data" },
    "send",
    modelDef,
  );

  assertEquals("error" in result, false);
  if (!("error" in result)) {
    assertEquals(result.globalArguments, { baseUrl: "https://example.com" });
    assertEquals(result.methodArguments, {
      someKey: "someValue",
      other: "data",
    });
  }
});

Deno.test("routeInputsBySchema: z.record() method with no global args routes all to method", () => {
  const modelDef = createTestModelDef(
    undefined,
    { send: z.record(z.string(), z.string()) },
  );

  const result = routeInputsBySchema(
    { foo: "bar", baz: "qux" },
    "send",
    modelDef,
  );

  assertEquals("error" in result, false);
  if (!("error" in result)) {
    assertEquals(result.methodArguments, { foo: "bar", baz: "qux" });
    assertEquals(result.globalArguments, {});
  }
});

Deno.test("resolveOrCreateDefinition: auto-creates definition with routed globalArgs", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string(), account: z.string() }),
    { deploy: z.object({ target: z.string() }) },
  );
  const resolvedType = ModelType.create("test/deploy");
  let savedDefinition: Definition | null = null;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: (_type, def) => {
        savedDefinition = def;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/deploy/${id}.yaml`,
    },
    "test/deploy",
    "my-deployer",
    "deploy",
    { region: "us-east-1", account: "123456", target: "prod" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.created, true);
    assertEquals(result.definition.name, "my-deployer");
    assertEquals(result.routedInputs.globalArguments, {
      region: "us-east-1",
      account: "123456",
    });
    assertEquals(result.routedInputs.methodArguments, { target: "prod" });
    assertEquals(savedDefinition !== null, true);
  }
});

Deno.test("resolveOrCreateDefinition: refuses a parent-scoped deferred reference in global arguments", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { deploy: z.object({ target: z.string() }) },
  );
  const reference = deferredExpressionReference(crypto.randomUUID());
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/deploy/${id}.yaml`,
    },
    "test/deploy",
    "my-deployer",
    "deploy",
    { region: reference, target: "prod" },
    ModelType.create("test/deploy"),
    modelDef,
    undefined,
    undefined,
    new Set([reference]),
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.code, "validation_failed");
    assertStringIncludes(result.error.message, "region");
    assertStringIncludes(
      result.error.message,
      "scoped to the calling workflow run",
    );
  }
  assertEquals(saved, false);
});

Deno.test("resolveOrCreateDefinition: updates globalArgs when they differ on existing definition", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { region: "us-west-2" },
  });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({
          definition: existingDef,
          type: resolvedType,
        }),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "existing-model",
    "run",
    { region: "us-east-1", id: "abc" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.created, false);
    assertEquals(result.definition.id, existingDef.id);
    assertEquals(
      result.definition.globalArguments as Record<string, unknown>,
      { region: "us-east-1" },
    );
    assertEquals(result.globalArgsUpdated, true);
    assertEquals(saved, true);
  }
});

Deno.test("resolveOrCreateDefinition: reports the stored definition's expressions before caller args are applied", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string(), token: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { region: "${{ env.REGION }}", token: "literal" },
  });

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "existing-model",
    "run",
    // Caller-supplied args arrive post-substitution: they must not become
    // authored provenance even though they overwrite the stored args.
    {
      region: "${{ env.REGION }}",
      token: "${{ vault.get('injected') }}",
      id: "abc",
    },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.globalArgsUpdated, true);
    assertEquals([...result.authoredExpressions], ["${{ env.REGION }}"]);
  }
});

Deno.test("resolveOrCreateDefinition: refuses to persist global-arg expression text the caller cannot vouch for", async () => {
  // A workflow caller's inputs have been through CEL substitution. Expression
  // text outside its authored set is data content; persisting it would let
  // the next invocation promote it into authored provenance and resolve it.
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  let saved = 0;
  const deps = {
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: () => modelDef,
    saveDefinition: () => {
      saved++;
      return Promise.resolve();
    },
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) =>
      `/tmp/models/test/model/${id}.yaml`,
  };
  const inputs = { region: "${{ env.HOME }}", id: "abc" };

  const created = await resolveOrCreateDefinition(
    deps,
    "test/model",
    "injected",
    "run",
    inputs,
    resolvedType,
    modelDef,
    undefined,
    undefined,
    new Set(["${{ inputs.other }}"]),
  );
  assertEquals(created.ok, false);
  if (!created.ok) {
    assertEquals(created.error.code, "validation_failed");
    assertStringIncludes(created.error.message, "${{ env.HOME }}");
  }

  const existingDef = Definition.create({
    name: "injected",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { region: "literal" },
  });
  const updated = await resolveOrCreateDefinition(
    {
      ...deps,
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
    },
    "test/model",
    "injected",
    "run",
    inputs,
    resolvedType,
    modelDef,
    undefined,
    undefined,
    new Set(),
  );
  assertEquals(updated.ok, false);
  assertEquals(saved, 0);
  assertEquals(existingDef.globalArguments, { region: "literal" });

  const vouched = await resolveOrCreateDefinition(
    deps,
    "test/model",
    "authored",
    "run",
    inputs,
    resolvedType,
    modelDef,
    undefined,
    undefined,
    new Set(["${{ env.HOME }}"]),
  );
  assertEquals(vouched.ok, true);
  assertEquals(saved, 1);
});

Deno.test("resolveOrCreateDefinition: stores unvouched foreign global-arg text wrapped in literal()", async () => {
  // another templating system's text from data is stored as a literal() call
  // evaluating to the same text, so no later load evaluates what it holds
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const saved: Definition[] = [];
  const deps = {
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: () => modelDef,
    saveDefinition: (_type: ModelType, definition: Definition) => {
      saved.push(definition);
      return Promise.resolve();
    },
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) =>
      `/tmp/models/test/model/${id}.yaml`,
  };
  // The quoted swamp reference inside the last occurrence's string is part
  // of that one occurrence. The others would evaluate if stored bare.
  const occurrences = [
    "${{ github.sha }}",
    "${{ true || github.sha }}",
    "${{ toJSON(matrix) }}",
    "${{ needs.build-env.outputs.url }}",
    "${{ needs.build-2.result }}",
    "${{ needs.e2e-tests.result }}",
    "${{ matrix.os-2022 }}",
    '${{ github.title == \'${{ vault.get("v", "k") }}\' }}',
  ];
  const region = occurrences.join(" on ");
  const stored = occurrences.map(literalOccurrence).join(" on ");
  const data = {
    inputs: ProvenanceMap.authored().withWholeData("region"),
    globalArgs: ProvenanceMap.authored(),
  };
  const run = (existing: Definition | null) =>
    resolveOrCreateDefinition(
      {
        ...deps,
        lookupDefinition: () =>
          Promise.resolve(
            existing && { definition: existing, type: resolvedType },
          ),
      },
      "test/model",
      "foreign",
      "run",
      { region, id: "abc" },
      resolvedType,
      modelDef,
      undefined,
      undefined,
      new Set(),
      undefined,
      data,
    );

  const created = await run(null);
  assertEquals(created.ok, true);
  assertEquals(saved.length, 1);
  assertEquals(saved[0].globalArguments, { region: stored });
  if (created.ok) {
    assertEquals(created.definition.globalArguments, { region });
  }

  const existingDef = Definition.create({
    name: "foreign",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { region: "plain" },
  });
  const updated = await run(existingDef);
  assertEquals(updated.ok, true);
  assertEquals(saved.length, 2);
  assertEquals(saved[1].globalArguments, { region: stored });
  assertEquals(existingDef.globalArguments, { region: "plain" });
  if (updated.ok) {
    assertEquals(updated.definition.globalArguments, { region });
  }

  const again = await run(saved[1]);
  assertEquals(again.ok, true);
  assertEquals(saved.length, 2);
  if (again.ok) assertEquals(again.globalArgsUpdated, false);
});

// foreign text may be stored but never in a sensitive field, as any constant in
// it would be written in cleartext; a record key outside plain identifier
// characters must still be found
const SENSITIVE_TEXT = "${{ github.x == 'ghp_TOKEN' }}";
for (
  const [name, field, value] of [
    ["field", "apiKey", SENSITIVE_TEXT],
    ["record key", "headers", { "x api:key": SENSITIVE_TEXT }],
  ] as const
) {
  Deno.test(`resolveOrCreateDefinition: refuses unvouched foreign text in a sensitive global arg (${name})`, async () => {
    const modelDef = createTestModelDef(
      z.object({
        region: z.string().optional(),
        apiKey: z.string().meta({ sensitive: true }).optional(),
        headers: z.record(z.string(), z.string().meta({ sensitive: true }))
          .optional(),
      }),
      { run: z.object({ id: z.string() }) },
    );
    const resolvedType = ModelType.create("test/model");
    let saved = 0;
    const deps = {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved++;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type: ModelType, id: string) =>
        `/tmp/models/test/model/${id}.yaml`,
    };
    const data = {
      inputs: ProvenanceMap.authored().withWholeData(field),
      globalArgs: ProvenanceMap.authored(),
    };
    const run = (
      lookupDefinition: () => Promise<
        { definition: Definition; type: ModelType } | null
      >,
    ) =>
      resolveOrCreateDefinition(
        { ...deps, lookupDefinition },
        "test/model",
        "keyed",
        "run",
        { [field]: value, id: "abc" },
        resolvedType,
        modelDef,
        undefined,
        undefined,
        new Set(),
        undefined,
        data,
      );

    const created = await run(deps.lookupDefinition);
    assertEquals(created.ok, false);
    if (!created.ok) {
      assertStringIncludes(created.error.message, field);
      assertStringIncludes(created.error.message, "sensitive");
      assertEquals(created.error.message.includes("ghp_TOKEN"), false);
    }

    const existingDef = Definition.create({
      name: "keyed",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { region: "plain" },
    });
    const updated = await run(() =>
      Promise.resolve({ definition: existingDef, type: resolvedType })
    );
    assertEquals(updated.ok, false);
    assertEquals(saved, 0);
    assertEquals(existingDef.globalArguments, { region: "plain" });
  });
}

Deno.test("resolveOrCreateDefinition: refuses global-arg data text swamp would own", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  let saved = 0;
  const deps = {
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: () => modelDef,
    saveDefinition: () => {
      saved++;
      return Promise.resolve();
    },
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) =>
      `/tmp/models/test/model/${id}.yaml`,
  };
  const data = {
    inputs: ProvenanceMap.authored().withWholeData("region"),
    globalArgs: ProvenanceMap.authored(),
  };

  for (
    const refused of [
      "${{ inputs.version }}",
      "${{ env.HOME }}",
      '${{ github.sha || vault.get("v", "k") }}',
      "${{ steps.build-data.outputs.x }}",
      "${{ 1 + 1 }}",
      "${{ a | b }}",
      "${{ needs.build-vault.outputs.url }}",
      "${{ jobs.build-vault.result }}",
      "${{ matrix.node-18x }}",
      "${{ needs.deploy-1a.result }}",
    ]
  ) {
    // The stored text is refused by position even when the author wrote the
    // same text elsewhere.
    for (const authored of [new Set<string>(), new Set([refused])]) {
      const result = await resolveOrCreateDefinition(
        deps,
        "test/model",
        "refused",
        "run",
        { region: `${refused} beside \${{ github.sha }}`, id: "abc" },
        resolvedType,
        modelDef,
        undefined,
        undefined,
        authored,
        undefined,
        data,
      );
      assertEquals(result.ok, false, refused);
      if (!result.ok) {
        assertStringIncludes(result.error.message, `region: ${refused} (`);
        assertEquals(
          result.error.message.includes("region: ${{ github.sha }}"),
          false,
        );
      }
    }
  }
  assertEquals(saved, 0);
});

Deno.test("resolveOrCreateDefinition: does not save when globalArgs match", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { region: "us-east-1" },
  });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({
          definition: existingDef,
          type: resolvedType,
        }),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "existing-model",
    "run",
    { region: "us-east-1", id: "abc" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.created, false);
    assertEquals(result.globalArgsUpdated, false);
    assertEquals(saved, false);
  }
});

Deno.test("resolveOrCreateDefinition: removes stale keys when globalArgs change", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { region: "us-west-2", staleKey: "leftover" },
  });

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({
          definition: existingDef,
          type: resolvedType,
        }),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "existing-model",
    "run",
    { region: "us-east-1", id: "abc" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(
      result.definition.globalArguments as Record<string, unknown>,
      { region: "us-east-1" },
    );
    assertEquals(result.globalArgsUpdated, true);
  }
});

async function runLeavingOut(options: {
  stored: Record<string, unknown>;
  inputs: Record<string, unknown>;
  globalArgs?: Record<string, unknown>;
  auto?: boolean;
  method?: string;
}) {
  const modelDef = createTestModelDef(
    z.object({
      region: z.string().optional(),
      force: z.boolean().optional(),
      host: z.string().optional(),
    }),
    { run: z.object({}), connect: z.object({ host: z.string() }) },
  );
  const type = ModelType.create("test/model");
  const definition = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: options.stored,
  });
  const saved: unknown[] = [];
  let autoChecks = 0;
  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve({ definition, type }),
      getModelDef: () => modelDef,
      saveDefinition: (_type, def) => {
        saved.push({ ...def.globalArguments });
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
      isAutoDefinition: () => {
        autoChecks++;
        return Promise.resolve(options.auto ?? true);
      },
    },
    "test/model",
    "existing-model",
    options.method ?? "run",
    options.inputs,
    type,
    modelDef,
    options.globalArgs,
  );
  assert(result.ok);
  return {
    ranWith: result.definition.globalArguments as Record<string, unknown>,
    updated: result.globalArgsUpdated,
    saved,
    autoChecks,
  };
}

const LEFT_OUT_STORED = { region: "us", force: true };

for (
  const [form, given] of [
    ["inputs", { inputs: { region: "us" } }],
    ["globalArgs", { inputs: {}, globalArgs: { region: "us" } }],
  ] as const
) {
  Deno.test(`resolveOrCreateDefinition: a global argument left out of ${form} is dropped from an auto-definition though the given one is unchanged`, async () => {
    const run = await runLeavingOut({ stored: LEFT_OUT_STORED, ...given });
    assertEquals(run.ranWith, { region: "us" });
    assertEquals(run.saved, [{ region: "us" }]);
    assertEquals(run.updated, true);
  });
}

Deno.test("resolveOrCreateDefinition: a definition someone wrote keeps the global arguments a run leaves out while the given ones match", async () => {
  const run = await runLeavingOut({
    stored: LEFT_OUT_STORED,
    inputs: { region: "us" },
    auto: false,
  });
  assertEquals(run.ranWith, LEFT_OUT_STORED);
  assertEquals(run.saved, []);
  assertEquals(run.updated, false);
});

Deno.test("resolveOrCreateDefinition: a run giving no global arguments keeps an auto-definition's stored ones", async () => {
  for (const globalArgs of [undefined, {}]) {
    const run = await runLeavingOut({
      stored: LEFT_OUT_STORED,
      inputs: {},
      globalArgs,
    });
    assertEquals(run.ranWith, LEFT_OUT_STORED);
    assertEquals(run.saved, []);
  }
});

Deno.test("resolveOrCreateDefinition: a run giving every stored global argument unchanged never asks whether the definition is auto-created", async () => {
  const run = await runLeavingOut({
    stored: LEFT_OUT_STORED,
    inputs: { region: "us", force: true },
  });
  assertEquals(run.saved, []);
  assertEquals(run.autoChecks, 0);
});

Deno.test("resolveOrCreateDefinition: a global argument the method's own argument hides is not left out by inputs, but is by globalArgs", async () => {
  const stored = { region: "us", host: "a" };
  const inputs = await runLeavingOut({
    stored,
    method: "connect",
    inputs: { region: "us", host: "b" },
  });
  assertEquals(inputs.ranWith, stored);
  assertEquals(inputs.saved, []);

  for (const region of ["us", "eu"]) {
    const replaced = await runLeavingOut({
      stored: { ...stored, force: true },
      method: "connect",
      inputs: { region, host: "b" },
    });
    assertEquals(replaced.ranWith, { region, host: "a" });
    assertEquals(replaced.saved, [{ region, host: "a" }]);
  }

  const explicit = await runLeavingOut({
    stored,
    method: "connect",
    inputs: { host: "b" },
    globalArgs: { region: "us" },
  });
  assertEquals(explicit.ranWith, { region: "us" });
  assertEquals(explicit.saved, [{ region: "us" }]);
});

Deno.test("resolveOrCreateDefinition: rejects type mismatch", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({}) },
  );
  const requestedType = ModelType.create("test/new-type");
  const existingType = ModelType.create("test/old-type");
  const existingDef = Definition.create({
    name: "my-model",
    type: "test/old-type",
    typeVersion: "2026.01.01.1",
  });

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({
          definition: existingDef,
          type: existingType,
        }),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/${id}.yaml`,
    },
    "test/new-type",
    "my-model",
    "run",
    {},
    requestedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "Type mismatch");
    assertStringIncludes(result.error.message, "test/old-type");
  }
});

Deno.test("resolveOrCreateDefinition: succeeds with required globalArgs when none provided (direct exec get)", async () => {
  const modelDef = createTestModelDef(
    z.object({ Bucket: z.string(), PolicyDocument: z.string() }),
    { get: z.object({ identifier: z.string() }) },
  );
  const resolvedType = ModelType.create("test/bucket-policy");
  let savedDefinition: Definition | null = null;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: (_type, def) => {
        savedDefinition = def;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/${id}.yaml`,
    },
    "test/bucket-policy",
    "policy-lookup",
    "get",
    { identifier: "my-bucket" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.created, true);
    assertEquals(result.routedInputs.globalArguments, {});
    assertEquals(result.routedInputs.methodArguments, {
      identifier: "my-bucket",
    });
    assertEquals(savedDefinition !== null, true);
  }
});

Deno.test("resolveOrCreateDefinition: still rejects invalid types on provided globalArgs", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string(), account: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/typed-model");

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/${id}.yaml`,
    },
    "test/typed-model",
    "my-model",
    "run",
    { region: 12345, id: "abc" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "Invalid global arguments");
  }
});

Deno.test("resolveOrCreateDefinition: refuses a literal sensitive global arg on auto-create", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().meta({ sensitive: true }),
      region: z.string(),
    }),
    { run: z.object({}) },
  );
  const resolvedType = ModelType.create("test/model");
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "leaky",
    "run",
    { apiKey: "SUPERSECRET123", region: "us-east-1" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "apiKey");
    assertStringIncludes(result.error.message, "vault.get");
  }
  assertEquals(saved, false);
});

Deno.test("resolveOrCreateDefinition: refuses a literal sensitive global arg on update", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().meta({ sensitive: true }),
      region: z.string(),
    }),
    { run: z.object({}) },
  );
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: {
      apiKey: "${{ vault.get('v', 'k') }}",
      region: "us-west-2",
    },
  });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "existing-model",
    "run",
    { apiKey: "NOW-A-LITERAL", region: "us-west-2" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "apiKey");
  }
  assertEquals(saved, false);
});

Deno.test("resolveOrCreateDefinition: refuses a stored literal sensitive global arg when the run passes no globals (swamp-club#3555)", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().meta({ sensitive: true }).optional(),
      region: z.string().optional(),
    }),
    { run: z.object({}) },
  );
  const resolvedType = ModelType.create("test/model");
  // Edited by hand, so the save-time refusal never saw it.
  const existingDef = Definition.create({
    name: "hand-edited",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { apiKey: "HAND-EDITED-SECRET", region: "us-west-2" },
  });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "hand-edited",
    "run",
    {},
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "'apiKey'");
    assertEquals(result.error.message.includes("HAND-EDITED-SECRET"), false);
  }
  assertEquals(saved, false);
});

Deno.test("resolveOrCreateDefinition: refuses a stored literal an upgrade moves into a sensitive global arg (swamp-club#3555)", async () => {
  const modelDef: ModelDefinition = {
    ...createTestModelDef(
      z.object({ apiKey: z.string().meta({ sensitive: true }).optional() }),
      { run: z.object({}) },
    ),
    version: "2026.02.01.1",
    upgrades: [{
      toVersion: "2026.02.01.1",
      description: "Rename token to apiKey",
      upgradeAttributes: (old: Record<string, unknown>) => {
        const { token, ...rest } = old;
        return { ...rest, apiKey: token };
      },
    }],
  };
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "stale-token",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { token: "HAND-EDITED-SECRET" },
  });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "stale-token",
    "run",
    {},
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "'apiKey'");
    assertEquals(result.error.message.includes("HAND-EDITED-SECRET"), false);
  }
  assertEquals(saved, false);
});

Deno.test("resolveOrCreateDefinition: reuses a definition whose sensitive global holds a data-read secret's vault reference (swamp-club#3555)", async () => {
  const modelDef = createTestModelDef(
    z.object({ token: z.string().meta({ sensitive: true }) }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const values = new RunSensitiveValues();
  const sentinel = new VaultSecretBag(values.sentinels).addDataReference({
    vaultName: "prod",
    key: "api-token",
  }, "inputs.token");
  const existingDef = Definition.create({
    name: "auto-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { token: "${{ vault.get('prod', 'api-token') }}" },
  });

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
    },
    "test/model",
    "auto-model",
    "run",
    { token: sentinel, id: "abc" },
    resolvedType,
    modelDef,
    undefined,
    undefined,
    new Set(),
    values,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.definition.globalArguments.token, sentinel);
  }
});

Deno.test("resolveOrCreateDefinition: refuses a constant expression for a sensitive global arg on update", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().meta({ sensitive: true }),
      region: z.string(),
    }),
    { run: z.object({}) },
  );
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: {
      apiKey: "${{ vault.get('v', 'k') }}",
      region: "us-west-2",
    },
  });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "existing-model",
    "run",
    { apiKey: "${{ literal('SUPERSECRET123') }}", region: "us-east-1" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "apiKey");
    assertStringIncludes(result.error.message, "constant expression");
  }
  assertEquals(saved, false);
});

Deno.test("resolveOrCreateDefinition: uses explicit globalArgs and treats inputs as method-only", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string(), account: z.string() }),
    { deploy: z.object({ target: z.string() }) },
  );
  const resolvedType = ModelType.create("test/deploy");
  let savedDefinition: Definition | null = null;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: (_type, def) => {
        savedDefinition = def;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/deploy/${id}.yaml`,
    },
    "test/deploy",
    "my-deployer",
    "deploy",
    { target: "prod" },
    resolvedType,
    modelDef,
    { region: "us-east-1", account: "123456" },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.created, true);
    assertEquals(result.routedInputs.globalArguments, {
      region: "us-east-1",
      account: "123456",
    });
    assertEquals(result.routedInputs.methodArguments, { target: "prod" });
    assertEquals(savedDefinition !== null, true);
    assertEquals(
      savedDefinition!.globalArguments as Record<string, unknown>,
      { region: "us-east-1", account: "123456" },
    );
  }
});

Deno.test("resolveOrCreateDefinition: explicit globalArgs updates existing definition", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const existingDef = Definition.create({
    name: "existing-model",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    globalArguments: { region: "us-west-2" },
  });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existingDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "existing-model",
    "run",
    { id: "abc" },
    resolvedType,
    modelDef,
    { region: "us-east-1" },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.created, false);
    assertEquals(result.globalArgsUpdated, true);
    assertEquals(
      result.definition.globalArguments as Record<string, unknown>,
      { region: "us-east-1" },
    );
    assertEquals(saved, true);
  }
});

Deno.test("resolveOrCreateDefinition: accepts a vault.get expression for a sensitive global arg", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().meta({ sensitive: true }),
      region: z.string(),
    }),
    { run: z.object({}) },
  );
  const resolvedType = ModelType.create("test/model");
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "vaulted",
    "run",
    { apiKey: "${{ vault.get('creds', 'apiKey') }}", region: "us-east-1" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  assertEquals(saved, true);
});

Deno.test("resolveOrCreateDefinition: explicit globalArgs object is not mutated by coercion", async () => {
  const modelDef = createTestModelDef(
    z.object({ port: z.number() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/repro");
  const callerGlobalArgs: Record<string, unknown> = { port: "42" };

  await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/repro/${id}.yaml`,
    },
    "test/repro",
    "repro-model",
    "run",
    { id: "abc" },
    resolvedType,
    modelDef,
    callerGlobalArgs,
  );

  assertEquals(
    callerGlobalArgs.port,
    "42",
    "caller's explicitGlobalArgs must not be mutated by coercion",
  );
});

Deno.test("resolveOrCreateDefinition: refuses to auto-create a definition with an invalid name", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "ShUpper",
    "run",
    { region: "us-east-1", id: "abc" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.code, "validation_failed");
    assertStringIncludes(
      result.error.message,
      "Invalid behavior name: ShUpper.",
    );
    assertStringIncludes(
      result.error.message,
      "must be lowercase alphanumeric",
    );
  }
  assertEquals(saved, false);
});

Deno.test("resolveOrCreateDefinition: adopts an existing definition whose legacy name predates the naming rule", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const legacyDef = Definition.fromData({
    id: crypto.randomUUID(),
    name: "LegacyModel",
    type: "test/model",
    typeVersion: "2026.01.01.1",
    version: 1,
    tags: {},
    globalArguments: { region: "us-east-1" },
    methods: {},
    inputs: undefined,
  });

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: legacyDef, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/models/test/model/${id}.yaml`,
    },
    "test/model",
    "LegacyModel",
    "run",
    { region: "us-east-1", id: "abc" },
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.created, false);
    assertEquals(result.definition.name, "LegacyModel");
  }
});

Deno.test("autoDefinitionLockKey: simple name", () => {
  assertEquals(
    autoDefinitionLockKey("my-model"),
    ".auto-definition-create/my-model.lock",
  );
});

Deno.test("autoDefinitionLockKey: scoped name flattens slashes", () => {
  assertEquals(
    autoDefinitionLockKey("@collective/model-name"),
    ".auto-definition-create/@collective--model-name.lock",
  );
});

Deno.test("autoDefinitionLockKey: deeply scoped name flattens all slashes", () => {
  assertEquals(
    autoDefinitionLockKey("@org/nested/deep"),
    ".auto-definition-create/@org--nested--deep.lock",
  );
});

Deno.test("createAutoDefinitionLock: retries promptly on brief contention", () => {
  const lock = createAutoDefinitionLock("/unused", "fan-model");

  // the create lock is held for milliseconds, so the first retry must not sleep
  // through a release; asserted on configuration, not elapsed time
  assertEquals(lock.retryIntervalMs, AUTO_DEFINITION_LOCK_RETRY_INTERVAL_MS);
});

async function withTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-direct-exec-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("resolveOrCreateDefinition: with lockDir creates definition under lock", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      undefined,
      { run: z.object({}) },
    );
    const resolvedType = ModelType.create("test/model");
    let saveCount = 0;

    const result = await resolveOrCreateDefinition(
      {
        lookupDefinition: () => Promise.resolve(null),
        getModelDef: () => modelDef,
        saveDefinition: () => {
          saveCount++;
          return Promise.resolve();
        },
        ...AUTO_CREATED,
        getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      },
      "test/model",
      "locked-model",
      "run",
      {},
      resolvedType,
      modelDef,
      undefined,
      lockDir,
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.created, true);
      assertEquals(result.definition.name, "locked-model");
    }
    assertEquals(saveCount, 1);
  });
});

Deno.test("resolveOrCreateDefinition: with lockDir skips lock when definition exists (fast path)", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      z.object({ region: z.string() }),
      { run: z.object({}) },
    );
    const resolvedType = ModelType.create("test/model");
    const existingDef = Definition.create({
      name: "existing",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { region: "us-east-1" },
    });

    const result = await resolveOrCreateDefinition(
      {
        lookupDefinition: () =>
          Promise.resolve({ definition: existingDef, type: resolvedType }),
        getModelDef: () => modelDef,
        saveDefinition: () => Promise.resolve(),
        ...AUTO_CREATED,
        getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      },
      "test/model",
      "existing",
      "run",
      { region: "us-east-1" },
      resolvedType,
      modelDef,
      undefined,
      lockDir,
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.created, false);
      assertEquals(result.definition.id, existingDef.id);
    }
  });
});

Deno.test("resolveOrCreateDefinition: with lockDir adopts race winner's definition", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      undefined,
      { run: z.object({}) },
    );
    const resolvedType = ModelType.create("test/model");
    const winnerDef = Definition.create({
      name: "racy",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { token: "${{ env.WINNER_TOKEN }}" },
    });
    let lookupCount = 0;

    const result = await resolveOrCreateDefinition(
      {
        lookupDefinition: () => {
          lookupCount++;
          if (lookupCount === 1) return Promise.resolve(null);
          return Promise.resolve({
            definition: winnerDef,
            type: resolvedType,
          });
        },
        getModelDef: () => modelDef,
        saveDefinition: () => {
          throw new Error("should not save — race winner exists");
        },
        ...AUTO_CREATED,
        getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      },
      "test/model",
      "racy",
      "run",
      {},
      resolvedType,
      modelDef,
      undefined,
      lockDir,
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.created, false);
      assertEquals(result.definition.id, winnerDef.id);
      // The adopted definition's own expressions are provenance, exactly as
      // on the sequential existing-definition path.
      assertEquals(
        result.authoredExpressions.has("${{ env.WINNER_TOKEN }}"),
        true,
      );
    }
    assertEquals(lookupCount, 2);
  });
});

function raceLoserDeps(
  winner: Definition,
  resolvedType: ModelType,
  modelDef: ModelDefinition,
  saved: Definition[],
) {
  let lookupCount = 0;
  return {
    lookupDefinition: () => {
      lookupCount++;
      if (lookupCount === 1) return Promise.resolve(null);
      return Promise.resolve({ definition: winner, type: resolvedType });
    },
    getModelDef: () => modelDef,
    saveDefinition: (_type: ModelType, def: Definition) => {
      saved.push(def);
      return Promise.resolve();
    },
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) => `/tmp/${id}.yaml`,
  };
}

Deno.test("resolveOrCreateDefinition: with lockDir race loser applies its own globalArgs to the winner's definition", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      z.object({ message: z.string() }),
      { record: z.object({ label: z.string() }) },
    );
    const resolvedType = ModelType.create("test/model");
    const winnerDef = Definition.create({
      name: "shared",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { message: "a", note: "${{ env.WINNER_NOTE }}" },
    });
    const saved: Definition[] = [];

    const result = await resolveOrCreateDefinition(
      raceLoserDeps(winnerDef, resolvedType, modelDef, saved),
      "test/model",
      "shared",
      "record",
      { label: "b" },
      resolvedType,
      modelDef,
      { message: "b" },
      lockDir,
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.created, false);
      assertEquals(result.definition.id, winnerDef.id);
      assertEquals(result.definition.globalArguments, { message: "b" });
      assertEquals(result.globalArgsUpdated, true);
      // Provenance is the winner's stored expressions, collected before the
      // loser's arguments replaced them.
      assertEquals(
        result.authoredExpressions.has("${{ env.WINNER_NOTE }}"),
        true,
      );
    }
    assertEquals(saved.length, 1);
    assertEquals(saved[0].globalArguments, { message: "b" });
  });
});

Deno.test("resolveOrCreateDefinition: with lockDir race loser stores data text in the winner's definition wrapped in literal()", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      z.object({ message: z.string() }),
      { record: z.object({ label: z.string() }) },
    );
    const resolvedType = ModelType.create("test/model");
    const winnerDef = Definition.create({
      name: "shared",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { message: "a" },
    });
    const saved: Definition[] = [];
    const message = "sha ${{ github.sha }}";

    const result = await resolveOrCreateDefinition(
      raceLoserDeps(winnerDef, resolvedType, modelDef, saved),
      "test/model",
      "shared",
      "record",
      { label: "b" },
      resolvedType,
      modelDef,
      { message },
      lockDir,
      new Set(),
      undefined,
      {
        inputs: ProvenanceMap.authored(),
        globalArgs: ProvenanceMap.authored().withWholeData("message"),
      },
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.definition.globalArguments, { message });
    }
    assertEquals(saved.length, 1);
    assertEquals(saved[0].globalArguments, {
      message: `sha ${literalOccurrence("${{ github.sha }}")}`,
    });
  });
});

Deno.test("resolveOrCreateDefinition: with lockDir race loser with matching globalArgs does not save", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      z.object({ message: z.string() }),
      { record: z.object({ label: z.string() }) },
    );
    const resolvedType = ModelType.create("test/model");
    const winnerDef = Definition.create({
      name: "shared",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { message: "a" },
    });
    const saved: Definition[] = [];

    const result = await resolveOrCreateDefinition(
      raceLoserDeps(winnerDef, resolvedType, modelDef, saved),
      "test/model",
      "shared",
      "record",
      { label: "a" },
      resolvedType,
      modelDef,
      { message: "a" },
      lockDir,
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.definition.globalArguments, { message: "a" });
      assertEquals(result.globalArgsUpdated, false);
    }
    assertEquals(saved.length, 0);
  });
});

Deno.test("resolveOrCreateDefinition: with lockDir race loser removes global args it does not supply", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      z.object({ message: z.string(), region: z.string() }),
      { record: z.object({ label: z.string() }) },
    );
    const resolvedType = ModelType.create("test/model");
    const winnerDef = Definition.create({
      name: "shared",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { message: "a", region: "us-east-1" },
    });
    const saved: Definition[] = [];

    const result = await resolveOrCreateDefinition(
      raceLoserDeps(winnerDef, resolvedType, modelDef, saved),
      "test/model",
      "shared",
      "record",
      { label: "b" },
      resolvedType,
      modelDef,
      { message: "b" },
      lockDir,
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.definition.globalArguments, { message: "b" });
      assertEquals(result.globalArgsUpdated, true);
    }
    assertEquals(saved.length, 1);
    assertEquals(saved[0].globalArguments, { message: "b" });
  });
});

for (const locked of [true, false]) {
  Deno.test(`resolveOrCreateDefinition: ${locked ? "with" : "without"} lockDir a run whose create is refused drops the stored global arg it leaves out, and keeps one the method hides`, async () => {
    await withTempDir(async (lockDir) => {
      const modelDef = createTestModelDef(
        z.object({
          region: z.string(),
          force: z.boolean().optional(),
          host: z.string().optional(),
        }),
        { connect: z.object({ host: z.string() }) },
      );
      const type = ModelType.create("test/model");
      const winner = Definition.create({
        name: "shared",
        type: "test/model",
        typeVersion: "2026.01.01.1",
        globalArguments: { region: "us", force: true, host: "a" },
      });
      let refused = false;
      const saved: unknown[] = [];
      const result = await resolveOrCreateDefinition(
        {
          lookupDefinition: () =>
            Promise.resolve(refused ? { definition: winner, type } : null),
          getModelDef: () => modelDef,
          saveDefinition: (_type, definition, creates) => {
            if (creates) {
              refused = true;
              return Promise.reject(new DefinitionNameTakenError("shared"));
            }
            saved.push({ ...definition.globalArguments });
            return Promise.resolve();
          },
          ...AUTO_CREATED,
          getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
          isAutoDefinition: () => Promise.resolve(true),
        },
        "test/model",
        "shared",
        "connect",
        { region: "us", host: "b" },
        type,
        modelDef,
        undefined,
        locked ? lockDir : undefined,
      );
      assert(result.ok);
      assertEquals(result.definition.id, winner.id);
      assertEquals(result.definition.globalArguments, {
        region: "us",
        host: "a",
      });
      assertEquals(saved, [{ region: "us", host: "a" }]);
    });
  });
}

Deno.test("resolveOrCreateDefinition: with lockDir race loser removes a global arg it leaves out though the one it gives matches", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(
      z.object({ message: z.string(), force: z.boolean().optional() }),
      { record: z.object({ label: z.string() }) },
    );
    const resolvedType = ModelType.create("test/model");
    const winnerDef = Definition.create({
      name: "shared",
      type: "test/model",
      typeVersion: "2026.01.01.1",
      globalArguments: { message: "a", force: true },
    });
    const saved: Definition[] = [];

    const result = await resolveOrCreateDefinition(
      {
        ...raceLoserDeps(winnerDef, resolvedType, modelDef, saved),
        isAutoDefinition: () => Promise.resolve(true),
      },
      "test/model",
      "shared",
      "record",
      { label: "b" },
      resolvedType,
      modelDef,
      { message: "a" },
      lockDir,
    );

    assert(result.ok);
    assertEquals(result.definition.globalArguments, { message: "a" });
    assertEquals(saved.map((d) => d.globalArguments), [{ message: "a" }]);
  });
});

Deno.test("resolveOrCreateDefinition: stores a data-read secret as its vault reference and runs with the value (swamp-club#2171)", async () => {
  const modelDef = createTestModelDef(
    z.object({ token: z.string(), region: z.string() }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/model");
  const values = new RunSensitiveValues();
  const sentinel = new VaultSecretBag(values.sentinels).addDataReference({
    vaultName: "prod",
    key: "api-token",
  }, "inputs.token");
  const reference = "${{ vault.get('prod', 'api-token') }}";
  const store: { definition?: Definition } = {};
  const deps = {
    lookupDefinition: () =>
      Promise.resolve(
        store.definition
          ? { definition: store.definition, type: resolvedType }
          : null,
      ),
    getModelDef: () => modelDef,
    saveDefinition: (_type: ModelType, def: Definition) => {
      store.definition = Definition.fromData(def.toData());
      return Promise.resolve();
    },
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) => `/tmp/${id}.yaml`,
  };
  const resolve = () =>
    resolveOrCreateDefinition(
      deps,
      "test/model",
      "auto-model",
      "run",
      { token: sentinel, region: "eu", id: "abc" },
      resolvedType,
      modelDef,
      undefined,
      undefined,
      new Set(),
      values,
    );

  const created = await resolve();
  assertEquals(created.ok, true);
  if (!created.ok) return;
  assertEquals(store.definition?.globalArguments, {
    token: reference,
    region: "eu",
  });
  assertEquals(created.definition.globalArguments.token, sentinel);

  const reused = await resolve();
  assertEquals(reused.ok, true);
  if (!reused.ok) return;
  assertEquals(reused.globalArgsUpdated, false);
  assertEquals(reused.definition.globalArguments.token, sentinel);
  assertEquals(store.definition?.globalArguments.token, reference);
});

Deno.test("resolveOrCreateDefinition: validates a refined globalArguments schema instead of crashing on partial() (swamp-club#2766)", async () => {
  const modelDef = createTestModelDef(
    z.object({ region: z.string(), account: z.string() }).refine(() => true),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/refined-model");
  const deps = {
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: () => modelDef,
    saveDefinition: () => Promise.resolve(),
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) =>
      `/tmp/models/test/${id}.yaml`,
  };

  const valid = await resolveOrCreateDefinition(
    deps,
    "test/refined-model",
    "my-model",
    "run",
    { region: "us-east-1", id: "abc" },
    resolvedType,
    modelDef,
  );
  assertEquals(valid.ok, true);

  const invalid = await resolveOrCreateDefinition(
    deps,
    "test/refined-model",
    "my-model",
    "run",
    { region: 12345, id: "abc" },
    resolvedType,
    modelDef,
  );
  assertEquals(invalid.ok, false);
  if (!invalid.ok) {
    assertStringIncludes(invalid.error.message, "region:");
  }
});

Deno.test("resolveOrCreateDefinition: enforces an object-level globalArguments refinement unless a field holds an expression (swamp-club#2783)", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().optional(),
      token: z.string().optional(),
    }).superRefine((v, ctx) => {
      if (!v.apiKey && !v.token) {
        ctx.addIssue({ code: "custom", message: "apiKey or token required" });
      }
    }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/refined-model");
  const deps = {
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: () => modelDef,
    saveDefinition: () => Promise.resolve(),
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) =>
      `/tmp/models/test/${id}.yaml`,
  };
  const resolve = (args: Record<string, unknown>) =>
    resolveOrCreateDefinition(
      deps,
      "test/refined-model",
      "my-model",
      "run",
      args,
      resolvedType,
      modelDef,
    );

  const invalid = await resolve({ id: "abc" });
  assertEquals(invalid.ok, false);
  if (!invalid.ok) {
    assertStringIncludes(invalid.error.message, "apiKey or token required");
  }
  assertEquals((await resolve({ token: "t", id: "abc" })).ok, true);
  assertEquals(
    (await resolve({
      apiKey: "${{ vault.get('main', 'api-key') }}",
      id: "abc",
    })).ok,
    true,
  );
});

Deno.test("resolveOrCreateDefinition: a refinement that echoes a sensitive global argument into an issue beside it is described in Zod's words (swamp-club#3681)", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().meta({ sensitive: true }),
      confirm: z.string().optional(),
    }).superRefine((v, ctx) => {
      ctx.addIssue({
        code: "custom",
        path: ["confirm"],
        message: `confirm must equal ${v.apiKey}`,
      });
    }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/echoing-model");
  const deps = {
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: () => modelDef,
    saveDefinition: () => Promise.resolve(),
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) =>
      `/tmp/models/test/${id}.yaml`,
  };
  const invalid = await resolveOrCreateDefinition(
    deps,
    "test/echoing-model",
    "my-model",
    "run",
    { apiKey: "hunter2-long", confirm: "x", id: "abc" },
    resolvedType,
    modelDef,
  );
  assertEquals(invalid.ok, false);
  if (!invalid.ok) {
    assertStringIncludes(invalid.error.message, "confirm: Invalid input");
    assertEquals(invalid.error.message.includes("hunter2-long"), false);
  }
});

Deno.test("resolveOrCreateDefinition: a schema that throws while parsing a sensitive global argument has its message withheld (swamp-club#3681)", async () => {
  const modelDef = createTestModelDef(
    z.object({
      apiKey: z.string().meta({ sensitive: true }).transform(
        (text): string => {
          throw new TypeError(`normalized key rejected: ${text.toUpperCase()}`);
        },
      ),
    }),
    { run: z.object({ id: z.string() }) },
  );
  const resolvedType = ModelType.create("test/throwing-model");
  const deps = {
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: () => modelDef,
    saveDefinition: () => Promise.resolve(),
    ...AUTO_CREATED,
    getDefinitionPath: (_type: ModelType, id: string) =>
      `/tmp/models/test/${id}.yaml`,
  };
  const invalid = await resolveOrCreateDefinition(
    deps,
    "test/throwing-model",
    "my-model",
    "run",
    { apiKey: "hunter2-long", id: "abc" },
    resolvedType,
    modelDef,
  );
  assertEquals(invalid.ok, false);
  if (!invalid.ok) {
    assertStringIncludes(
      invalid.error.message,
      "the schema threw TypeError while parsing them, and its message is withheld",
    );
    assertEquals(invalid.error.message.includes("HUNTER2-LONG"), false);
  }
});

Deno.test("resolveOrCreateDefinition: a creation exports its lookups, lock and save as enrollment phases", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(undefined, { run: z.object({}) });
    const resolvedType = ModelType.create("test/model");
    await withObservedSpans(async (spans) => {
      const result = await withDiagnosticArea(
        "enrollment",
        () =>
          resolveOrCreateDefinition(
            {
              lookupDefinition: () =>
                observeDiagnosticPhase(
                  "definition_lookup",
                  {},
                  () => Promise.resolve(null),
                ),
              getModelDef: () => modelDef,
              saveDefinition: () => Promise.resolve(),
              ...AUTO_CREATED,
              getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
            },
            "test/model",
            "phased-model",
            "run",
            {},
            resolvedType,
            modelDef,
            undefined,
            lockDir,
          ),
      );
      assertEquals(result.ok, true);

      const wait = findSpan(spans, "swamp.diagnostic.lock_wait");
      const held = findSpan(spans, "swamp.diagnostic.lock_held");
      const save = findSpan(spans, "swamp.diagnostic.definition_save");
      assertEquals(
        wait.attributes["swamp.diagnostic.lock_kind"],
        "auto_definition",
      );
      assertEquals(
        held.attributes["swamp.diagnostic.lock_kind"],
        "auto_definition",
      );
      assert(isChildOf(save, held));
      assertEquals(
        save.attributes["swamp.diagnostic.definition_outcome"],
        "created",
      );

      const [initial, recheck] = diagnosticPhases(spans, "definition_lookup");
      assertEquals(
        initial.attributes["swamp.diagnostic.lookup_attempt"],
        "initial",
      );
      assertEquals(
        recheck.attributes["swamp.diagnostic.lookup_attempt"],
        "recheck",
      );
      assert(isChildOf(recheck, held));
    });
  });
});

Deno.test("resolveOrCreateDefinition: adopting a stored definition is a definition_adopt phase", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(undefined, { run: z.object({}) });
    const resolvedType = ModelType.create("test/model");
    const existing = Definition.create({
      name: "stored-model",
      type: "test/model",
      typeVersion: "2026.01.01.1",
    });
    await withObservedSpans(async (spans) => {
      const result = await withDiagnosticArea(
        "enrollment",
        () =>
          resolveOrCreateDefinition(
            {
              lookupDefinition: () =>
                Promise.resolve({ definition: existing, type: resolvedType }),
              getModelDef: () => modelDef,
              saveDefinition: () => Promise.resolve(),
              ...AUTO_CREATED,
              getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
            },
            "test/model",
            "stored-model",
            "run",
            {},
            resolvedType,
            modelDef,
            undefined,
            lockDir,
          ),
      );
      assertEquals(result.ok, true);
      const adopt = findSpan(spans, "swamp.diagnostic.definition_adopt");
      assertEquals(
        adopt.attributes["swamp.diagnostic.definition_outcome"],
        "reused",
      );
      assertEquals(diagnosticPhases(spans, "lock_wait").length, 0);
      assertEquals(diagnosticPhases(spans, "definition_save").length, 0);
    });
  });
});

Deno.test("resolveOrCreateDefinition: a race loser adopts the winner's definition under the lock", async () => {
  await withTempDir(async (lockDir) => {
    const modelDef = createTestModelDef(undefined, { run: z.object({}) });
    const resolvedType = ModelType.create("test/model");
    const winner = Definition.create({
      name: "raced-model",
      type: "test/model",
      typeVersion: "2026.01.01.1",
    });
    let lookups = 0;
    await withObservedSpans(async (spans) => {
      const result = await withDiagnosticArea(
        "enrollment",
        () =>
          resolveOrCreateDefinition(
            {
              lookupDefinition: () =>
                Promise.resolve(
                  lookups++ === 0
                    ? null
                    : { definition: winner, type: resolvedType },
                ),
              getModelDef: () => modelDef,
              saveDefinition: () => Promise.resolve(),
              ...AUTO_CREATED,
              getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
            },
            "test/model",
            "raced-model",
            "run",
            {},
            resolvedType,
            modelDef,
            undefined,
            lockDir,
          ),
      );
      assertEquals(result.ok, true);
      const held = findSpan(spans, "swamp.diagnostic.lock_held");
      const adopt = findSpan(spans, "swamp.diagnostic.definition_adopt");
      assert(isChildOf(adopt, held));
      assertEquals(
        adopt.attributes["swamp.diagnostic.definition_outcome"],
        "reused",
      );
      assertEquals(diagnosticPhases(spans, "definition_save").length, 0);
    });
  });
});

Deno.test("resolveOrCreateDefinition: concurrent first runs of an integration reach one definition", async () => {
  const create = (typeName: string) => {
    const type = ModelType.create(typeName);
    return resolveOrCreateDefinition(
      {
        lookupDefinition: () => Promise.resolve(null),
        getModelDef: () => Promise.resolve(undefined),
        saveDefinition: () => Promise.resolve(),
        ...AUTO_CREATED,
        getDefinitionPath: () => "unused",
      },
      typeName,
      "integration-app",
      "go",
      {},
      type,
      {
        type,
        version: "2026.01.01.1",
        methods: {
          go: {
            description: "go",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
      } as unknown as ModelDefinition,
    );
  };
  const idOf = (result: Awaited<ReturnType<typeof create>>) => {
    assert(result.ok);
    return result.definition.id;
  };
  const [one, two] = await Promise.all([
    create("swamp/integration"),
    create("swamp/integration"),
  ]);
  assertEquals(idOf(one), idOf(two));
  const [three, four] = await Promise.all([
    create("test/other"),
    create("test/other"),
  ]);
  assertEquals(idOf(three) === idOf(four), false);
});

Deno.test("resolveOrCreateDefinition: refuses to create a name whose data is recorded under an id no definition holds", async () => {
  const modelDef = createTestModelDef(undefined, { run: z.object({}) });
  const resolvedType = ModelType.create("test/model");
  let saved = false;
  const asked: string[] = [];

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      findOrphanedOwners: (name, type) => {
        asked.push(`${type.normalized}/${name}`);
        return Promise.resolve([{
          modelType: "test/model",
          modelId: "46407732-d828-4573-a35b-d95c86faa7ef",
          modelName: "item-1",
        }]);
      },
    },
    "test/model",
    "item-1",
    "run",
    {},
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.code, "behavior_orphaned");
    assertStringIncludes(
      result.error.message,
      "46407732-d828-4573-a35b-d95c86faa7ef",
    );
    assertStringIncludes(result.error.message, "reconnect item-1");
  }
  assertEquals(saved, false);
  assertEquals(asked, ["test/model/item-1"]);
});

Deno.test("resolveOrCreateDefinition: creates when no orphaned data is recorded under the name", async () => {
  const modelDef = createTestModelDef(undefined, { run: z.object({}) });
  let saved = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => {
        saved = true;
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      findOrphanedOwners: () => Promise.resolve([]),
    },
    "test/model",
    "item-2",
    "run",
    {},
    ModelType.create("test/model"),
    modelDef,
  );

  assertEquals(result.ok, true);
  assertEquals(saved, true);
});

Deno.test("resolveOrCreateDefinition: an existing definition is adopted without asking about orphaned data", async () => {
  const modelDef = createTestModelDef(undefined, { run: z.object({}) });
  const resolvedType = ModelType.create("test/model");
  const existing = Definition.create({ name: "item-3", type: "test/model" });
  let asked = false;

  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition: existing, type: resolvedType }),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      findOrphanedOwners: () => {
        asked = true;
        return Promise.resolve([]);
      },
    },
    "test/model",
    "item-3",
    "run",
    {},
    resolvedType,
    modelDef,
  );

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.definition.id, existing.id);
  assertEquals(asked, false);
});

Deno.test("resolveOrCreateDefinition: on a datastore where reconnect refuses, the orphan refusal warns off data prune", async () => {
  const modelDef = createTestModelDef(undefined, { run: z.object({}) });
  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      orphansReconnectable: false,
      findOrphanedOwners: () =>
        Promise.resolve([{
          modelType: "test/model",
          modelId: "46407732-d828-4573-a35b-d95c86faa7ef",
          modelName: "item-1",
        }]),
    },
    "test/model",
    "item-1",
    "run",
    {},
    ModelType.create("test/model"),
    modelDef,
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.code, "behavior_orphaned");
    assertEquals(result.error.message.includes("reconnect"), false);
    assertStringIncludes(
      result.error.message,
      "Do not run 'swamp data prune' until you know whose data this is.",
    );
  }
});

Deno.test("resolveOrCreateDefinition: a lookup that could not reach the datastore refuses without suggesting a prune", async () => {
  const modelDef = createTestModelDef(undefined, { run: z.object({}) });
  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      datastoreUnchecked: () => true,
      findOrphanedOwners: () =>
        Promise.resolve([{
          modelType: "test/model",
          modelId: "46407732-d828-4573-a35b-d95c86faa7ef",
          modelName: "item-1",
        }]),
    },
    "test/model",
    "item-1",
    "run",
    {},
    ModelType.create("test/model"),
    modelDef,
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.code, "behavior_orphaned");
    assertEquals(result.error.message.includes("prune"), false);
    assertStringIncludes(result.error.message, "could not reach the datastore");
  }
});

async function resolveWithTags(
  lookups: Array<Definition | null>,
  tags: Record<string, string> | undefined,
  lockDir?: string,
) {
  const modelDef = createTestModelDef(z.object({}));
  const type = ModelType.create("test/tagged");
  const saved: Definition[] = [];
  const queue = [...lookups];
  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => {
        const definition = queue.shift() ?? null;
        return Promise.resolve(definition && { definition, type });
      },
      getModelDef: () => modelDef,
      saveDefinition: (_type, definition) => {
        saved.push(definition);
        return Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `${id}.yaml`,
    },
    "test/tagged",
    "item-1",
    "run",
    {},
    type,
    modelDef,
    undefined,
    lockDir,
    undefined,
    undefined,
    undefined,
    tags && { tags },
  );
  return { result, saved };
}

const taggedItem = (tags: Record<string, string>) =>
  Definition.create({ name: "item-1", type: "test/tagged", tags });

Deno.test("resolveOrCreateDefinition: a created definition has the requested tags, and none when none were asked for", async () => {
  const tagged = await resolveWithTags([null], { factory: "a" });
  assert(tagged.result.ok && tagged.result.created);
  assertEquals(tagged.saved.map((d) => d.tags), [{ factory: "a" }]);
  assertEquals(tagged.result.unheldTags, undefined);

  const untagged = await resolveWithTags([null], undefined);
  assertEquals(untagged.saved.map((d) => d.tags), [{}]);
});

Deno.test("resolveOrCreateDefinition: an existing definition keeps its tags and reports the ones it lacks", async () => {
  const { result, saved } = await resolveWithTags(
    [taggedItem({ factory: "b", env: "prod" })],
    { factory: "a", env: "prod" },
  );
  assert(result.ok && !result.created);
  assertEquals(saved, []);
  assertEquals(result.definition.tags, { factory: "b", env: "prod" });
  assertEquals(result.unheldTags, ["factory"]);
});

Deno.test("resolveOrCreateDefinition: a creation race loser reports the tags the winner lacks", async () => {
  const lockDir = await Deno.makeTempDir({ prefix: "swamp-creation-tags-" });
  try {
    const { result, saved } = await resolveWithTags(
      [null, taggedItem({})],
      { factory: "a" },
      lockDir,
    );
    assert(result.ok && !result.created);
    assertEquals(saved, []);
    assertEquals(result.unheldTags, ["factory"]);
  } finally {
    await Deno.remove(lockDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("resolveOrCreateDefinition: a tag it cannot store is refused before anything is saved", async () => {
  const { result, saved } = await resolveWithTags([null], { specName: "x" });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "reserved");
  assertEquals(saved, []);
});

Deno.test("resolveOrCreateDefinition: the orphan refusal names the definition files that could not be read, not a prune", async () => {
  const modelDef = createTestModelDef(undefined, { run: z.object({}) });
  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () => Promise.resolve(null),
      getModelDef: () => modelDef,
      saveDefinition: () => Promise.resolve(),
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      findOrphanedOwners: () =>
        Promise.resolve([{
          modelType: "test/model",
          modelId: "id-1",
          modelName: "item-1",
        }]),
      unreadableDefinitions: () =>
        Promise.resolve({
          text: "models/item-1.yaml (empty)",
          paths: ["models/item-1.yaml"],
        }),
    },
    "test/model",
    "item-1",
    "run",
    {},
    ModelType.create("test/model"),
    modelDef,
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.code, "behavior_orphaned");
    assertStringIncludes(result.error.message, "models/item-1.yaml (empty)");
    assertEquals(result.error.message.includes("prune"), false);
  }
});

/** a run of a name whose create was refused after its data landed */
async function runRefused(
  options: {
    readonly save?: () => Promise<void>;
    readonly saved?: boolean;
    readonly liveAfterRefresh?: boolean;
    readonly found?: RefusedCreateFound;
  },
) {
  const type = ModelType.create("test/model");
  const modelDef = createTestModelDef(undefined, { run: z.object({}) });
  const definition = Definition.create({ name: "job", type: type.normalized });
  let refreshed = false;
  const creates: boolean[] = [];
  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve(
          refreshed && options.liveAfterRefresh ? { definition, type } : null,
        ),
      getModelDef: () => modelDef,
      saveDefinition: (_type, _definition, created) => {
        creates.push(created);
        return options.save?.() ?? Promise.resolve();
      },
      ...AUTO_CREATED,
      getDefinitionPath: (_type, id) => `/tmp/${id}.yaml`,
      findOrphanedOwners: () =>
        Promise.resolve([{
          modelType: type.normalized,
          modelId: definition.id,
          modelName: "job",
        }]),
      refusedCreates: {
        find: () =>
          Promise.resolve(
            options.found ?? { kind: "ready", definition, type },
          ),
        refusedBefore: () => Promise.resolve(false),
        saved: () => Promise.resolve(options.saved ?? true),
        refresh: () => {
          refreshed = true;
          return Promise.resolve();
        },
      },
    },
    "test/model",
    "job",
    "run",
    {},
    type,
    modelDef,
  );
  return { result, creates, id: definition.id };
}

Deno.test("resolveOrCreateDefinition: brings a refused create back under its own id, as a create (swamp-club#6615)", async () => {
  const { result, creates, id } = await runRefused({});
  assert(result.ok);
  assertEquals(result.definition.id, id);
  assertEquals(result.broughtBack, { id });
  assertEquals(creates, [true]);
});

Deno.test("resolveOrCreateDefinition: a refused create that was only queued again runs nothing (swamp-club#6615)", async () => {
  const { result } = await runRefused({ saved: false });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "once serve is reachable");
});

Deno.test("resolveOrCreateDefinition: a refused create whose save finds the definition landed uses that one, and fails when it did not (swamp-club#6615)", async () => {
  const save = () => Promise.reject(new Error("the head moved"));
  const { result, id } = await runRefused({ save, liveAfterRefresh: true });
  assert(result.ok);
  assertEquals([result.definition.id, result.broughtBack], [id, undefined]);
  await assertRejects(() => runRefused({ save }), Error, "the head moved");
});

const RUN_ONLY_TYPE = ModelType.create("test/run-only");

async function runAuthored(options: {
  stored: Record<string, unknown>;
  given?: Record<string, unknown>;
  globalArgs?: Record<string, unknown>;
  modelDef?: Partial<ModelDefinition>;
  schema?: z.ZodTypeAny;
  auto?: boolean;
  authored?: ReadonlySet<string>;
  refuse?: Error;
  typeVersion?: string;
  replays?: boolean;
}) {
  const modelDef = {
    ...createTestModelDef(
      options.schema ??
        z.object({ v: z.string().optional(), w: z.string().optional() }),
      { run: z.object({}) },
    ),
    type: RUN_ONLY_TYPE,
    ...options.modelDef,
  } as ModelDefinition;
  const definition = Definition.create({
    name: "job",
    type: RUN_ONLY_TYPE.normalized,
    typeVersion: options.typeVersion ?? "2026.01.01.1",
    globalArguments: options.stored,
  });
  const before = JSON.stringify(definition.toData());
  const saved: Record<string, unknown>[] = [];
  const asked: string[][] = [];
  const result = await resolveOrCreateDefinition(
    {
      lookupDefinition: () =>
        Promise.resolve({ definition, type: RUN_ONLY_TYPE }),
      getModelDef: () => modelDef,
      saveDefinition: (_type, def) => {
        saved.push(def.globalArguments);
        return Promise.resolve();
      },
      getDefinitionPath: (_type, _id, authored) =>
        authored ? "models/job.yaml" : "auto/job.yaml",
      isAutoDefinition: () => Promise.resolve(options.auto === true),
      authorizeRunOnlyArgs: (_modelDef, _definition, names) => {
        asked.push([...names]);
        if (options.refuse) throw options.refuse;
      },
    },
    RUN_ONLY_TYPE.normalized,
    "job",
    "run",
    options.given ?? {},
    RUN_ONLY_TYPE,
    modelDef,
    options.globalArgs,
    undefined,
    options.authored ?? "unrestricted",
    undefined,
    undefined,
    undefined,
    options.replays,
  );
  assertEquals(JSON.stringify(definition.toData()), before);
  return { result, saved, asked, definition };
}

Deno.test("resolveOrCreateDefinition: a models/ definition's other argument is used for this run only, over the stored ones", async () => {
  for (const form of ["given", "globalArgs"] as const) {
    const { result, saved, asked } = await runAuthored({
      stored: { v: "authored", w: "kept" },
      [form]: { v: "given" },
    });
    assert(result.ok);
    assertEquals(result.definition.globalArguments, { v: "given", w: "kept" });
    assertEquals(result.runOnlyArguments, ["v"]);
    assertEquals(result.definitionPath, "models/job.yaml");
    assertEquals(result.globalArgsUpdated, false);
    assertEquals(saved, []);
    assertEquals(asked, [["v"]]);
  }
});

Deno.test("resolveOrCreateDefinition: only the arguments that differ from models/ count as this run's own", async () => {
  const some = await runAuthored({
    stored: { v: "a", w: "kept" },
    given: { v: "b", w: "kept" },
  });
  assert(some.result.ok);
  assertEquals(some.result.runOnlyArguments, ["v"]);

  const none = await runAuthored({
    stored: { v: "a", w: "kept" },
    given: { v: "a" },
  });
  assert(none.result.ok);
  assertEquals(none.result.runOnlyArguments, undefined);
  assertEquals(none.asked, []);
});

Deno.test("resolveOrCreateDefinition: an auto-definition's other argument is saved and asks nothing about this run only", async () => {
  const { result, saved, asked } = await runAuthored({
    stored: { v: "a", w: "dropped" },
    given: { v: "b" },
    auto: true,
  });
  assert(result.ok);
  assertEquals(saved, [{ v: "b" }]);
  assertEquals(result.definitionPath, "auto/job.yaml");
  assertEquals(result.runOnlyArguments, undefined);
  assertEquals(asked, []);
});

Deno.test("resolveOrCreateDefinition: a refused run-only argument stops the run", async () => {
  await assertRejects(
    () =>
      runAuthored({
        stored: { v: "a" },
        given: { v: "b" },
        refuse: new Error("not yours to change"),
      }),
    Error,
    "not yours to change",
  );
});

Deno.test("resolveOrCreateDefinition: a literal sensitive value given for one run is refused without showing it", async () => {
  const { result, asked } = await runAuthored({
    schema: z.object({
      key: z.string().meta({ sensitive: true }),
      w: z.string(),
    }),
    stored: { key: "${{ vault.get('v', 'k') }}", w: "kept" },
    given: { key: "hunter2-long" },
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "key");
  assertEquals(result.error.message.includes("hunter2-long"), false);
  assertEquals(asked, []);
});

Deno.test("resolveOrCreateDefinition: expression text nobody vouched for is refused for one run too", async () => {
  const { result } = await runAuthored({
    stored: { v: "a" },
    given: { v: "${{ vault.get('v', 'k') }}" },
    authored: new Set(),
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "Refusing to run");
  assertStringIncludes(
    result.error.message,
    "a global argument cannot hold it",
  );
});

Deno.test("resolveOrCreateDefinition: a parent-scoped expression is refused as run or persist, as the definition's tier has it", async () => {
  for (const [auto, verb] of [[false, "run"], [true, "persist"]] as const) {
    const { result } = await runAuthored({
      stored: { v: "a" },
      globalArgs: { v: deferredExpressionReference(crypto.randomUUID()) },
      auto,
    });
    assert(!result.ok);
    assertStringIncludes(
      result.error.message,
      `Refusing to ${verb} definition 'job'`,
    );
  }
});

Deno.test("resolveOrCreateDefinition: a stored expression the run leaves out stays the author's", async () => {
  const w = "${{ vault.get('v', 'k') }}";
  const { result } = await runAuthored({
    stored: { v: "a", w },
    given: { v: "b" },
    authored: new Set(),
  });
  assert(result.ok);
  assertEquals(result.definition.globalArguments, { v: "b", w });
  assertEquals([...result.authoredExpressions], [w]);
});

Deno.test("resolveOrCreateDefinition: a rule a given value breaks together with a stored one names both sides", async () => {
  const { result } = await runAuthored({
    schema: z.object({ v: z.string().optional(), w: z.string().optional() })
      .refine((a) => !(a.v === "b" && a.w === "kept"), "v and w clash"),
    stored: { v: "a", w: "kept" },
    given: { v: "b" },
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "v and w clash");
  assertStringIncludes(result.error.message, "This run gave v.");
  assertStringIncludes(result.error.message, "supplied w.");
});

const RENAMES_V_TO_W = {
  version: "2026.02.01.1",
  upgrades: [{
    toVersion: "2026.02.01.1",
    description: "v is now w",
    upgradeAttributes: ({ v, ...rest }: Record<string, unknown>) => ({
      ...rest,
      w: v,
    }),
  }],
};

Deno.test("resolveOrCreateDefinition: a type upgrade cannot replace the value a run gave with the stored one", async () => {
  const renames = RENAMES_V_TO_W;
  const given = await runAuthored({
    stored: { v: "stored" },
    given: { w: "given" },
    modelDef: renames,
  });
  assert(given.result.ok);
  assertEquals(given.result.definition.globalArguments, { w: "given" });
  assertEquals(given.result.definition.typeVersion, "2026.02.01.1");

  const same = await runAuthored({
    stored: { v: "stored" },
    given: { w: "stored" },
    modelDef: renames,
  });
  assert(same.result.ok);
  assertEquals(same.result.runOnlyArguments, undefined);
  // the content an approval was given for, not the upgraded copy
  assertEquals(same.result.definition, same.definition);
  assertEquals(same.result.persistedDefinition, same.definition);
  assertEquals(same.result.definitionPath, undefined);
});

Deno.test("resolveOrCreateDefinition: a run-only argument waits for a pending upgrade of a definition that holds an expression", async () => {
  const stored = { v: "${{ vault.get('v', 'k') }}" };
  const refused = await runAuthored({
    stored,
    given: { w: "given" },
    modelDef: RENAMES_V_TO_W,
  });
  assert(!refused.result.ok);
  assertStringIncludes(
    refused.result.error.message,
    "Run it once without them",
  );
  assertEquals(refused.asked, []);

  for (
    const options of [
      { stored, modelDef: RENAMES_V_TO_W },
      {
        stored,
        given: { w: "given" },
        modelDef: RENAMES_V_TO_W,
        typeVersion: RENAMES_V_TO_W.version,
      },
    ]
  ) {
    assert((await runAuthored(options)).result.ok);
  }
});

Deno.test("resolveOrCreateDefinition: a replay leaves a models/ definition as stored and asks nothing", async () => {
  const { result, saved, asked, definition } = await runAuthored({
    stored: { v: "authored", w: "kept" },
    given: { v: "given" },
    refuse: new Error("not yours to change"),
    replays: true,
  });
  assert(result.ok);
  assertEquals(result.definition, definition);
  assertEquals(result.persistedDefinition, definition);
  assertEquals(result.runOnlyArguments, undefined);
  assertEquals([saved, asked], [[], []]);
});

Deno.test("resolveOrCreateDefinition: a refused create with no readable copy left runs and saves nothing, and does not suggest deleting its data (swamp-club#6652)", async () => {
  const { result, creates } = await runRefused({
    found: { kind: "unreadable" },
  });
  assert(!result.ok);
  assertEquals(result.error.code, "behavior_orphaned");
  assertStringIncludes(result.error.message, "no readable copy");
  assertEquals(result.error.message.includes("--include-others"), false);
  assertEquals(creates, []);
});

Deno.test("resolveOrCreateDefinition: while the refused list is unknown an orphan's run stops with that, never with advice to use another name (swamp-club#6652)", async () => {
  const { result, creates } = await runRefused({
    found: { kind: "unknown", error: new UserError("queue", "list_unknown") },
  });
  assert(!result.ok);
  assertEquals(result.error, { code: "list_unknown", message: "queue" });
  assertEquals(creates, []);
});
