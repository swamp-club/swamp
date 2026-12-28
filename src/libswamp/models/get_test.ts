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

import type { AdoptResult } from "../../domain/models/lifecycle_adopt.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { z } from "zod";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import { modelGet, type ModelGetDeps, type ModelGetEvent } from "./get.ts";
import { userErrorFromSwampError } from "../errors.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { Logger } from "@logtape/logtape";
import { messageFor } from "../../domain/behavior_wording.ts";
import {
  LifecycleDefinitionSchema,
  lifecycleGraph,
} from "../../domain/models/lifecycle.ts";
import { modelRegistry } from "../../domain/models/model.ts";

function completedData(events: ModelGetEvent[]) {
  const completed = events.find((e) => e.kind === "completed");
  if (!completed || completed.kind !== "completed") {
    throw new Error("expected a completed event");
  }
  return completed.data;
}

function makeDeps(overrides: {
  lookupResult?:
    | { definition: object; type: object; autoCreated?: boolean }
    | null;
  modelDef?: object | undefined;
}): ModelGetDeps {
  return {
    lookupDefinition: () =>
      Promise.resolve(
        overrides.lookupResult as Awaited<
          ReturnType<ModelGetDeps["lookupDefinition"]>
        >,
      ),
    getModelDef: () =>
      overrides.modelDef as ReturnType<ModelGetDeps["getModelDef"]>,
  };
}

const testDefinition = {
  id: "def-1",
  name: "my-model",
  version: 3,
  tags: { env: "prod" },
  globalArguments: { region: "us-east-1" },
  methodData: {},
};

const testModelType = {
  normalized: "aws/s3-bucket",
};

Deno.test("modelGet yields resolving -> completed with model data on success", async () => {
  const deps = makeDeps({
    lookupResult: { definition: testDefinition, type: testModelType },
    modelDef: undefined,
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "my-model"),
  );

  assertEquals(events, [
    { kind: "resolving" },
    {
      kind: "completed",
      data: {
        id: "def-1",
        name: "my-model",
        description: undefined,
        type: "aws/s3-bucket",
        version: 3,
        tags: { env: "prod" },
        globalArguments: { region: "us-east-1" },
        autoCreated: undefined,
        typeVersion: undefined,
        currentTypeVersion: undefined,
        staleness: undefined,
        globalArgumentsSchema: undefined,
        methods: undefined,
        configuredMethods: undefined,
      },
    },
  ]);
});

Deno.test("modelGet: surfaces description when definition has one", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: { ...testDefinition, description: "A test model" },
      type: testModelType,
    },
    modelDef: undefined,
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "my-model"),
  );

  assertEquals(completedData(events).description, "A test model");
});

Deno.test("modelGet: surfaces autoCreated flag when lookup returns it", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: testDefinition,
      type: testModelType,
      autoCreated: true,
    },
    modelDef: undefined,
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "my-model"),
  );

  assertEquals(completedData(events).autoCreated, true);
});

Deno.test("modelGet redacts sensitive global arguments when the schema is known", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: {
        id: "def-2",
        name: "secret-model",
        version: 1,
        tags: {},
        globalArguments: { apiKey: "SUPERSECRET123", region: "us-east-1" },
        methodData: {},
      },
      type: { normalized: "acme/widget" },
    },
    modelDef: {
      version: "2026.05.28.1",
      globalArguments: z.object({
        apiKey: z.string().meta({ sensitive: true }),
        region: z.string(),
      }),
      methods: {},
    },
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "secret-model"),
  );

  assertEquals(completedData(events).globalArguments, {
    apiKey: "***",
    region: "us-east-1",
  });
});

Deno.test("modelGet redacts a sensitive field inside an array element (swamp-club#3275)", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: {
        id: "def-3",
        name: "users-model",
        version: 1,
        tags: {},
        globalArguments: {
          users: [
            { userId: "a", password: "${{ vault.get('creds', 'a') }}" },
            { userId: "b", password: "SUPERSECRET123" },
          ],
        },
        methodData: {},
      },
      type: { normalized: "acme/widget" },
    },
    modelDef: {
      version: "2026.05.28.1",
      globalArguments: z.object({
        users: z.array(z.object({
          userId: z.string(),
          password: z.string().meta({ sensitive: true }),
        })),
      }),
      methods: {},
    },
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "users-model"),
  );

  assertEquals(completedData(events).globalArguments, {
    users: [
      { userId: "a", password: "***" },
      { userId: "b", password: "***" },
    ],
  });
});

Deno.test("modelGet: exposes configured method arguments and redacts sensitive values", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: {
        ...testDefinition,
        methodData: {
          import: {
            arguments: {
              chunkSize: 1000,
              credentials: { token: "SUPERSECRET123", account: "primary" },
            },
          },
        },
      },
      type: testModelType,
    },
    modelDef: {
      version: "2026.05.28.1",
      globalArguments: z.object({}),
      methods: {
        import: {
          arguments: z.object({
            chunkSize: z.number(),
            credentials: z.object({
              token: z.string().meta({ sensitive: true }),
              account: z.string(),
            }),
          }),
        },
      },
    },
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "my-model"),
  );

  assertEquals(completedData(events).configuredMethods, {
    import: {
      arguments: {
        chunkSize: 1000,
        credentials: { token: "***", account: "primary" },
      },
    },
  });
});

Deno.test("modelGet reports each method's kind and where it came from", async () => {
  const deps = makeDeps({
    lookupResult: { definition: testDefinition, type: testModelType },
    modelDef: {
      version: "2026.06.01.1",
      methods: {
        probe: { kind: "list", arguments: z.object({}) },
        get: { arguments: z.object({}) },
        run: { arguments: z.object({}) },
      },
    },
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "my-model"),
  );

  const methods = completedData(events).methods ?? [];
  assertEquals(
    methods.map((m) => [m.name, m.kind, m.kindSource]),
    [
      ["probe", "list", "declared"],
      ["get", "read", "inferred"],
      ["run", undefined, "none"],
    ],
  );
});

Deno.test("modelGet passes global arguments through unredacted when the model type is unavailable", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: {
        id: "def-3",
        name: "uninstalled-model",
        version: 1,
        tags: {},
        globalArguments: { apiKey: "SUPERSECRET123" },
        methodData: {},
      },
      type: { normalized: "acme/widget" },
    },
    modelDef: undefined,
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "uninstalled-model"),
  );

  assertEquals(completedData(events).globalArguments, {
    apiKey: "SUPERSECRET123",
  });
});

Deno.test("modelGet: exposes configured method arguments when the model type is unavailable", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: {
        ...testDefinition,
        methodData: {
          import: { arguments: { apiKey: "SUPERSECRET123" } },
        },
      },
      type: testModelType,
    },
    modelDef: undefined,
  });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "my-model"),
  );

  assertEquals(completedData(events).configuredMethods, {
    import: { arguments: { apiKey: "SUPERSECRET123" } },
  });
});

Deno.test("modelGet yields resolving -> error with not_found when model does not exist", async () => {
  const deps = makeDeps({ lookupResult: null });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "missing-model"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<ModelGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_found");
});

Deno.test("modelGet: a missing behavior reaches userErrorFromSwampError in both spellings", async () => {
  const deps = makeDeps({ lookupResult: null });

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "missing-model"),
  );

  const last = events[1] as Extract<ModelGetEvent, { kind: "error" }>;
  const error = userErrorFromSwampError(last.error);
  assertEquals(error.message, "Behavior not found: missing-model");
  assertEquals(messageFor(error, "model"), "Model not found: missing-model");
  assertEquals(
    messageFor(error, "behavior"),
    "Behavior not found: missing-model",
  );
});

const staleDefinition = {
  ...testDefinition,
  typeVersion: "2026.01.01.1",
};

async function getData(deps: ModelGetDeps) {
  return completedData(
    await collect<ModelGetEvent>(
      modelGet(createLibSwampContext(), deps, "my-model"),
    ),
  );
}

Deno.test("modelGet: reports the definition's own typeVersion, not the model's", async () => {
  const deps = makeDeps({
    lookupResult: { definition: staleDefinition, type: testModelType },
    modelDef: { version: "2026.06.01.1", methods: {} },
  });

  const data = await getData(deps);

  assertEquals(data.typeVersion, "2026.01.01.1");
  assertEquals(data.currentTypeVersion, "2026.06.01.1");
});

Deno.test("modelGet: reports stranded when the model bumped with no upgrade chain", async () => {
  const deps = makeDeps({
    lookupResult: { definition: staleDefinition, type: testModelType },
    modelDef: { version: "2026.06.01.1", methods: {} },
  });

  assertEquals((await getData(deps)).staleness, "stranded");
});

Deno.test("modelGet: reports upgradable when the chain covers the gap", async () => {
  const deps = makeDeps({
    lookupResult: { definition: staleDefinition, type: testModelType },
    modelDef: {
      version: "2026.06.01.1",
      methods: {},
      upgrades: [{ toVersion: "2026.06.01.1" }],
    },
  });

  assertEquals((await getData(deps)).staleness, "upgradable");
});

Deno.test("modelGet: reports current when the definition matches the model", async () => {
  const deps = makeDeps({
    lookupResult: {
      definition: { ...testDefinition, typeVersion: "2026.06.01.1" },
      type: testModelType,
    },
    modelDef: { version: "2026.06.01.1", methods: {} },
  });

  assertEquals((await getData(deps)).staleness, "current");
});

Deno.test("modelGet: reports unknown for a definition with no recorded version", async () => {
  const deps = makeDeps({
    lookupResult: { definition: testDefinition, type: testModelType },
    modelDef: { version: "2026.06.01.1", methods: {} },
  });

  const data = await getData(deps);
  assertEquals(data.typeVersion, undefined);
  assertEquals(data.staleness, "unknown");
});

Deno.test("modelGet: describes a definition whose typeVersion is malformed", async () => {
  // model get is used to diagnose a broken definition, so it must not fail on
  // one
  const deps = makeDeps({
    lookupResult: {
      definition: { ...testDefinition, typeVersion: "1.0.0" },
      type: testModelType,
    },
    modelDef: { version: "2026.06.01.1", methods: {} },
  });

  const data = await getData(deps);
  assertEquals(data.typeVersion, "1.0.0");
  assertEquals(data.currentTypeVersion, "2026.06.01.1");
  assertEquals(data.staleness, "invalid");
});

Deno.test("modelGet: byId resolves through lookupDefinitionById, never the name-first lookup", async () => {
  const id = crypto.randomUUID();
  const calls: string[] = [];
  const deps: ModelGetDeps = {
    lookupDefinition: (idOrName) => {
      calls.push(`name:${idOrName}`);
      return Promise.resolve({
        definition: { ...testDefinition, id: "decoy", name: id },
        type: testModelType,
      } as unknown as Awaited<ReturnType<ModelGetDeps["lookupDefinition"]>>);
    },
    lookupDefinitionById: (lookupId) => {
      calls.push(`id:${lookupId}`);
      return Promise.resolve({
        definition: { ...testDefinition, id },
        type: testModelType,
      } as unknown as Awaited<ReturnType<ModelGetDeps["lookupDefinition"]>>);
    },
    getModelDef: () => undefined,
  };

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, id, { byId: true }),
  );

  assertEquals(completedData(events).id, id);
  assertEquals(calls, [`id:${id}`]);
});

Deno.test("modelGet: byId without lookupDefinitionById fails instead of falling back to name lookup", async () => {
  let nameLookups = 0;
  const deps: ModelGetDeps = {
    lookupDefinition: () => {
      nameLookups++;
      return Promise.resolve({
        definition: testDefinition,
        type: testModelType,
      } as unknown as Awaited<ReturnType<ModelGetDeps["lookupDefinition"]>>);
    },
    getModelDef: () => undefined,
  };

  await assertRejects(
    () =>
      collect<ModelGetEvent>(
        modelGet(createLibSwampContext(), deps, crypto.randomUUID(), {
          byId: true,
        }),
      ),
    Error,
    "none is wired",
  );
  assertEquals(nameLookups, 0);
});

Deno.test("modelGet: without byId uses the name-first lookup", async () => {
  let idLookups = 0;
  const deps: ModelGetDeps = {
    ...makeDeps({
      lookupResult: { definition: testDefinition, type: testModelType },
    }),
    lookupDefinitionById: () => {
      idLookups++;
      return Promise.resolve(null);
    },
  };

  const events = await collect<ModelGetEvent>(
    modelGet(createLibSwampContext(), deps, "my-model"),
  );

  assertEquals(completedData(events).id, "def-1");
  assertEquals(idLookups, 0);
});

const STORED_TYPE = ModelType.create("test/stored");
const VAULT_REFERENCE = "${{ vault.get('prod', 'token') }}";

async function storedReply(
  data: Parameters<typeof Definition.create>[0],
  options: {
    allowed?: boolean;
    modelDef?: object;
  } = {},
) {
  const definition = Definition.create(data);
  const asked: [Definition, ModelType][] = [];
  const reply = completedData(
    await collect<ModelGetEvent>(
      modelGet(
        createLibSwampContext(),
        makeDeps({
          lookupResult: { definition, type: STORED_TYPE },
          modelDef: options.modelDef,
        }),
        definition.name,
        options.allowed === undefined ? {} : {
          mayReturnDefinition: (...args) => {
            asked.push(args);
            return options.allowed!;
          },
        },
      ),
    ),
  );
  return { definition, reply, asked };
}

const STORED_MODEL_DEF = {
  version: "2026.01.01.1",
  globalArguments: z.object({ token: z.string().meta({ sensitive: true }) }),
  methods: {},
};

Deno.test("modelGet: returns the stored definition only when the predicate allows the definition it loaded", async () => {
  const data = {
    name: "stored",
    globalArguments: { token: VAULT_REFERENCE },
    inputs: { properties: { size: { type: "string" as const } } },
    checks: { skip: ["slow"] },
  };
  const modelDef = STORED_MODEL_DEF;
  const allowed = await storedReply(data, { allowed: true, modelDef });
  assertEquals(allowed.asked, [[allowed.definition, STORED_TYPE]]);
  assertEquals(
    allowed.reply.definition,
    JSON.parse(JSON.stringify({
      ...allowed.definition.toData(),
      type: STORED_TYPE.normalized,
    })),
  );
  assertEquals(allowed.reply.globalArguments, { token: "***" });
  for (const allowed of [false, undefined]) {
    const { reply } = await storedReply(data, { allowed, modelDef });
    assertEquals(reply.definition, undefined);
  }
});

Deno.test("modelGet: leaves out a definition the rule refuses, of an unloaded type or that does not build, and still answers", async () => {
  for (
    const [data, modelDef] of [
      [{ globalArguments: { token: "hunter2" } }, STORED_MODEL_DEF],
      [{ methods: { gone: { arguments: { a: "b" } } } }, STORED_MODEL_DEF],
      [{}, undefined],
      [{ type: "test/another" }, STORED_MODEL_DEF],
    ] as const
  ) {
    const { reply } = await storedReply({ name: "stored", ...data }, {
      allowed: true,
      modelDef,
    });
    assertEquals(reply.name, "stored");
    assertEquals(reply.definition, undefined);
  }
});

Deno.test("modelGet: a schema that throws while it is judged leaves the definition out and no value in the log", async () => {
  const logged: unknown[] = [];
  const logger = {
    debug: (...args: unknown[]) => logged.push(args),
  } as unknown as Logger;
  let judging = false;
  const methods = Object.defineProperty({}, "run", {
    enumerable: true,
    get: () => {
      if (judging) throw new Error("hunter2");
      return { arguments: z.object({}), description: "" };
    },
  });
  const definition = Definition.create({
    name: "stored",
    globalArguments: { token: VAULT_REFERENCE },
  });
  const reply = completedData(
    await collect<ModelGetEvent>(
      modelGet(
        createLibSwampContext({ logger }),
        makeDeps({
          lookupResult: { definition, type: STORED_TYPE },
          modelDef: { ...STORED_MODEL_DEF, methods },
        }),
        "stored",
        { mayReturnDefinition: () => judging = true },
      ),
    ),
  );
  assert(judging);
  assertEquals(reply.definition, undefined);
  assertEquals(logged.length, 1);
  assert(JSON.stringify(logged).includes("stored"));
  assert(!JSON.stringify(logged).includes("hunter2"));
});

Deno.test("modelGet: a miss whose name or id still holds data reports it orphaned", async () => {
  const deps: ModelGetDeps = {
    ...makeDeps({ lookupResult: null }),
    findOrphanedOwners: (idOrName) =>
      Promise.resolve(
        idOrName === "item-1"
          ? [{
            modelType: "command/shell",
            modelId: "46407732-d828-4573-a35b-d95c86faa7ef",
            modelName: "item-1",
          }]
          : [],
      ),
  };

  const events = await collect(
    modelGet(createLibSwampContext(), deps, "item-1"),
  );
  const error = events.find((e) => e.kind === "error");
  assert(error?.kind === "error");
  assertEquals(error.error.code, "behavior_orphaned");
  assert(
    error.error.message.includes("46407732-d828-4573-a35b-d95c86faa7ef"),
  );

  const absent = await collect(
    modelGet(createLibSwampContext(), deps, "never-ran"),
  );
  const notFound = absent.find((e) => e.kind === "error");
  assert(notFound?.kind === "error");
  assertEquals(notFound.error.code, "not_found");
});

const LIFECYCLE_TYPE = ModelType.create("@test/lifecycle-get");

function lifecycleModelDef(lifecycle?: object) {
  return {
    type: LIFECYCLE_TYPE,
    version: "2026.12.12.1",
    methods: {
      submit: {
        description: "Submit",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
      approve: {
        description: "Approve",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
    ...(lifecycle ? { lifecycle } : {}),
  };
}

const GET_LIFECYCLE = {
  states: ["draft", "in_review", "approved"],
  initial: "draft",
  final: ["approved"],
  transitions: {
    submit: { from: ["draft"], to: "in_review" },
    approve: { from: ["in_review"], to: "approved" },
  },
};

function lifecycleDeps(
  modelDef: object,
  stored: Awaited<ReturnType<NonNullable<ModelGetDeps["readLifecycle"]>>>,
): { deps: ModelGetDeps; reads: string[] } {
  const reads: string[] = [];
  return {
    deps: {
      ...makeDeps({
        lookupResult: { definition: testDefinition, type: LIFECYCLE_TYPE },
        modelDef,
      }),
      readLifecycle: (_type, modelId) => {
        reads.push(modelId);
        return Promise.resolve(stored);
      },
    },
    reads,
  };
}

async function getLifecycle(deps: ModelGetDeps) {
  return completedData(
    await collect<ModelGetEvent>(
      modelGet(createLibSwampContext(), deps, "my-model"),
    ),
  );
}

const RECORD = {
  previousState: "draft",
  method: "submit",
  lifecycleOwner: "@test/lifecycle-get",
  runId: "run-1",
};

Deno.test("modelGet: a lifecycle type with no record shows its initial state", async () => {
  const { deps, reads } = lifecycleDeps(lifecycleModelDef(GET_LIFECYCLE), {});
  const data = await getLifecycle(deps);
  assertEquals(data.lifecycle, {
    state: "draft",
    since: null,
    isFinal: false,
    allowedMethods: [{ method: "submit", to: ["in_review"] }],
    owner: "@test/lifecycle-get",
  });
  assertEquals(reads, ["def-1"]);
});

Deno.test("modelGet: after transitions, and in a final state", async () => {
  const review = lifecycleDeps(lifecycleModelDef(GET_LIFECYCLE), {
    record: {
      ...RECORD,
      state: "in_review",
      transitionedAt: "2026-12-12T01:00:00.000Z",
    },
  });
  const data = await getLifecycle(review.deps);
  assertEquals(data.lifecycle?.state, "in_review");
  assertEquals(data.lifecycle?.since, "2026-12-12T01:00:00.000Z");
  assertEquals(data.lifecycle?.allowedMethods, [
    { method: "approve", to: ["approved"] },
  ]);

  const done = lifecycleDeps(lifecycleModelDef(GET_LIFECYCLE), {
    record: {
      ...RECORD,
      state: "approved",
      transitionedAt: "2026-12-12T02:00:00.000Z",
    },
  });
  const final = await getLifecycle(done.deps);
  assertEquals(final.lifecycle?.isFinal, true);
  assertEquals(final.lifecycle?.allowedMethods, []);
});

Deno.test("modelGet: an unsettled intent no record answers shows a pending transition", async () => {
  const { deps } = lifecycleDeps(lifecycleModelDef(GET_LIFECYCLE), {
    intent: {
      runId: "run-9",
      method: "submit",
      from: "draft",
      to: "in_review",
      startedAt: "2026-12-12T03:00:00.000Z",
      settled: false,
    },
  });
  const pending = (await getLifecycle(deps)).lifecycle?.pendingTransition;
  assertEquals(pending?.method, "submit");
  assertEquals(pending?.startedAt, "2026-12-12T03:00:00.000Z");
});

Deno.test("modelGet: a type without a lifecycle reads nothing and has no lifecycle key", async () => {
  const { deps, reads } = lifecycleDeps(lifecycleModelDef(), {});
  const data = await getLifecycle(deps);
  assertEquals(reads, []);
  assertEquals("lifecycle" in data, false);
});

Deno.test("modelGet: an unreadable record shows as an error, not as the initial state", async () => {
  const { deps } = lifecycleDeps(lifecycleModelDef(GET_LIFECYCLE), {
    unreadable: "_lifecycle",
  });
  const view = (await getLifecycle(deps)).lifecycle;
  assertEquals(view?.state, null);
  assertEquals(view?.allowedMethods, []);
  assertEquals(
    view?.error?.includes("swamp behavior lifecycle set my-model <state>"),
    true,
  );
});

Deno.test("modelGet: a pending transition's note names the exact repair command", async () => {
  const { deps } = lifecycleDeps(lifecycleModelDef(GET_LIFECYCLE), {
    intent: {
      runId: "run-9",
      method: "submit",
      from: "draft",
      to: "in_review",
      startedAt: "2026-12-12T03:00:00.000Z",
      settled: false,
    },
  });
  const note = (await getLifecycle(deps)).lifecycle?.pendingTransition?.note;
  assertEquals(
    note?.includes("swamp behavior lifecycle set my-model <state>"),
    true,
  );
});

function adoptingDeps(
  adopt: (() => string | undefined) | undefined,
  stored: Awaited<ReturnType<NonNullable<ModelGetDeps["readLifecycle"]>>>,
  result: AdoptResult,
) {
  const { deps, reads } = lifecycleDeps(
    lifecycleModelDef(adopt ? { ...GET_LIFECYCLE, adopt } : GET_LIFECYCLE),
    stored,
  );
  const adopted: string[] = [];
  deps.adoptLifecycle = (_lifecycle, _type, behavior) => {
    adopted.push(behavior.name);
    return Promise.resolve(result);
  };
  return { deps, reads, adopted };
}

Deno.test("modelGet: a behavior with no record shows adopt's state, marked adopted", async () => {
  const { deps, adopted } = adoptingDeps(() => "in_review", {}, {
    kind: "adopted",
    state: "in_review",
  });
  const view = (await getLifecycle(deps)).lifecycle;
  assertEquals(adopted, ["my-model"]);
  assertEquals([view?.state, view?.adopted, view?.since], [
    "in_review",
    true,
    null,
  ]);
  assertEquals(view?.allowedMethods.map((m) => m.method), ["approve"]);
});

Deno.test("modelGet: a failing adopt shows an error, not the initial state", async () => {
  const { deps } = adoptingDeps(() => "x", {}, {
    kind: "invalid",
    reason: "adopt threw: boom",
  });
  const view = (await getLifecycle(deps)).lifecycle;
  assertEquals(view?.state, null);
  assertEquals(view?.error?.includes("adopt threw: boom"), true);
});

Deno.test("modelGet: adopt is not called when a record exists", async () => {
  const { deps, adopted } = adoptingDeps(() => "in_review", {
    record: {
      ...RECORD,
      state: "approved",
      transitionedAt: "2026-12-12T00:00:00.000Z",
    },
  }, { kind: "adopted", state: "in_review" });
  const view = (await getLifecycle(deps)).lifecycle;
  assertEquals(adopted, []);
  assertEquals([view?.state, view?.adopted], ["approved", undefined]);
});

Deno.test("modelGet: a lifecycle without adopt never calls the adopter", async () => {
  const { deps, adopted, reads } = adoptingDeps(undefined, {}, {
    kind: "adopted",
    state: "in_review",
  });
  const view = (await getLifecycle(deps)).lifecycle;
  assertEquals(adopted, []);
  assertEquals(reads.length, 1);
  assertEquals([view?.state, view?.adopted], ["draft", undefined]);
});

async function getWithGraph(deps: ModelGetDeps, withLifecycleGraph: boolean) {
  return completedData(
    await collect<ModelGetEvent>(
      modelGet(createLibSwampContext(), deps, "my-model", {
        withLifecycleGraph,
      }),
    ),
  );
}

Deno.test("modelGet: withLifecycleGraph adds the graph type describe shows, and without it the block is unchanged", async () => {
  const lifecycle = LifecycleDefinitionSchema.parse(GET_LIFECYCLE);
  const modelDef = lifecycleModelDef(lifecycle);
  const { deps } = lifecycleDeps(modelDef, {});
  const without = await getWithGraph(deps, false);
  assertEquals("graph" in (without.lifecycle ?? {}), false);
  assertEquals(without, await getLifecycle(deps));
  const withGraph = await getWithGraph(deps, true);
  assertEquals(
    withGraph.lifecycle?.graph,
    lifecycleGraph(
      { type: LIFECYCLE_TYPE, lifecycle },
      modelDef.methods as Record<string, { kind?: never }>,
    ),
  );
  assertEquals(withGraph.lifecycle?.graph?.states, [
    "draft",
    "in_review",
    "approved",
  ]);
  const { graph: _graph, ...rest } = withGraph.lifecycle!;
  assertEquals(rest, without.lifecycle);
});

Deno.test("modelGet: withLifecycleGraph graphs the attached lifecycle this behavior's name selects, not the type's", async () => {
  const type = ModelType.create(
    `@test/graph-${crypto.randomUUID().slice(0, 8)}`,
  );
  const lifecycle = (initial: string) =>
    LifecycleDefinitionSchema.parse({
      states: [initial, "done"],
      initial,
      final: ["done"],
      transitions: { submit: { from: [initial], to: "done" } },
    });
  modelRegistry.recordLifecycleAttachment(type, {
    sourcePath: "/ext/mine.ts",
    owner: "@test/mine",
    lifecycle: lifecycle("mine"),
    select: { name: "my-*" },
  });
  modelRegistry.recordLifecycleAttachment(type, {
    sourcePath: "/ext/other.ts",
    owner: "@test/other",
    lifecycle: lifecycle("other"),
    select: { name: "other-*" },
  });
  try {
    const deps: ModelGetDeps = {
      ...makeDeps({
        lookupResult: { definition: testDefinition, type },
        modelDef: { ...lifecycleModelDef(), type },
      }),
      readLifecycle: () => Promise.resolve({}),
    };
    const data = await getWithGraph(deps, true);
    assertEquals(data.lifecycle?.graph?.owner, "@test/mine");
    assertEquals(data.lifecycle?.graph?.initial, "mine");
    assertEquals(data.lifecycle?.graph?.select, { name: "my-*" });
  } finally {
    modelRegistry.removeLifecycleAttachments(type);
  }
});

Deno.test("modelGet: withLifecycleGraph still graphs a lifecycle whose record cannot be read", async () => {
  const lifecycle = LifecycleDefinitionSchema.parse(GET_LIFECYCLE);
  const { deps } = lifecycleDeps(lifecycleModelDef(lifecycle), {
    unreadable: "_lifecycle",
  });
  const data = await getWithGraph(deps, true);
  assertEquals(data.lifecycle?.state, null);
  assertEquals(data.lifecycle?.graph?.initial, "draft");
});

Deno.test("modelGet: an orphan report names the definition files that could not be read, asking only once data is orphaned", async () => {
  let asked = 0;
  const deps: ModelGetDeps = {
    ...makeDeps({ lookupResult: null }),
    findOrphanedOwners: (idOrName) =>
      Promise.resolve(
        idOrName === "sh1"
          ? [{ modelType: "command/shell", modelId: "id-1", modelName: "sh1" }]
          : [],
      ),
    unreadableDefinitions: () => {
      asked++;
      return Promise.resolve({
        text: "models/sh1.yaml (empty)",
        paths: ["models/sh1.yaml"],
      });
    },
  };
  await collect(modelGet(createLibSwampContext(), deps, "never-ran"));
  assertEquals(asked, 0);
  const events = await collect(modelGet(createLibSwampContext(), deps, "sh1"));
  const error = events.find((e) => e.kind === "error");
  assert(error?.kind === "error");
  assertEquals(error.error.code, "behavior_orphaned");
  assert(error.error.message.includes("models/sh1.yaml (empty)"));
  assertEquals(error.error.message.includes("prune"), false);
});
