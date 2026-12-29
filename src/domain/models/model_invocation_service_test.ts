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
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import type {
  DataHandle,
  InvocationTracking,
  MethodContext,
  ModelDefinition,
  RunModelResult,
} from "./model.ts";
import { defineModel, modelRegistry } from "./model.ts";
import type {
  MethodDeliveryOptions,
  MethodExecutionService,
} from "./method_execution_service.ts";
import type { CommonMethodContextDeps } from "./method_context.ts";
import type { ActiveRun } from "./active_run.ts";
import type { RunTrackerRepository } from "./run_tracker_repository.ts";
import {
  ModelInvocationService,
  type ModelInvocationServiceDeps,
  type NestedRunLock,
} from "./model_invocation_service.ts";
import { LockHolderMarker } from "../datastore/lock_holder_marker.ts";
import type { WrittenVersion } from "../datastore/datastore_sync_service.ts";
import { ModelType } from "./model_type.ts";
import { setAutoResolver } from "../extensions/auto_resolver_context.ts";
import { WORKER_RUN_TARGETS } from "./worker_run_targets.ts";
import { Definition } from "../definitions/definition.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { VaultService } from "../vaults/vault_service.ts";
import { SecretLoader } from "../vaults/secret_loader.ts";
import { SecretRedactor } from "../secrets/secret_redactor.ts";
import {
  RunVaultAccess,
  runWithVaultAccess,
} from "../vaults/run_vault_access.ts";
import { ExpressionEvaluationService } from "../expressions/expression_evaluation_service.ts";
import { literalOccurrence } from "../expressions/cel_grammar.ts";
import { ProvenanceMap } from "../expressions/provenance_map.ts";
import { DefaultMethodExecutionService } from "./method_execution_service.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { z } from "zod";
import { messageFor } from "../behavior_wording.ts";

await initializeLogging({});

type Evaluator = ModelInvocationServiceDeps["evaluationService"];
type RuntimeContext = Awaited<ReturnType<Evaluator["buildRuntimeContext"]>>;

const passthroughEvaluator: Evaluator = {
  hasDefinitionExpressions: () => false,
  evaluateDefinition: () => {
    throw new Error("no expressions to evaluate");
  },
  buildRuntimeContext: () => Promise.resolve({} as RuntimeContext),
  resolveRuntimeExpressionsInDefinition: (definition) =>
    Promise.resolve({
      definition,
      secretBag: new VaultSecretBag(new SecretBagRegistry()),
      provenance: ProvenanceMap.authored(),
    }),
  secretLoader: () =>
    new SecretLoader(() => Promise.resolve(new VaultService())),
};

function makeStubContext(
  overrides: Partial<MethodContext> = {},
): MethodContext {
  return {
    signal: AbortSignal.timeout(30_000),
    repoDir: "/tmp/test-repo",
    modelType: {
      normalized: "test/caller",
      raw: "test/caller",
    } as MethodContext["modelType"],
    modelId: "caller-def-id",
    globalArgs: {},
    definition: {
      id: "caller-def-id",
      name: "my-caller",
      version: 1,
      tags: {},
    },
    methodName: "invoke",
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    } as unknown as MethodContext["logger"],
    dataRepository: {} as MethodContext["dataRepository"],
    definitionRepository: {} as MethodContext["definitionRepository"],
    extensionFile: () => "",
    createCelEnvironment: () =>
      ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    ...overrides,
  };
}

function makeSvc(
  depOverrides: {
    definitionRepo?: Partial<CommonMethodContextDeps["definitionRepository"]>;
  } = {},
) {
  return new ModelInvocationService({
    executionService: {} as MethodExecutionService,
    commonDeps: {
      definitionRepository: {
        findByNameGlobal: () => Promise.resolve(null),
        findById: () => Promise.resolve(null),
        ...depOverrides.definitionRepo,
      },
    } as unknown as CommonMethodContextDeps,
    evaluationService: passthroughEvaluator,
    repoDir: "/tmp/test-repo",
  });
}

Deno.test("ModelInvocationService: rejects when depth limit exceeded", async () => {
  const svc = makeSvc();
  const tracking: InvocationTracking = {
    depth: 10,
    ancestors: new Set(),
    breadthCounter: { count: 0 },
  };

  const ctx = makeStubContext({ _invocationTracking: tracking });
  const result = await svc.invoke(
    { definition: "some-def", method: "read" },
    ctx,
  );

  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "Maximum cross-behavior invocation depth",
  );
});

Deno.test("ModelInvocationService: rejects when breadth limit exceeded", async () => {
  const svc = makeSvc();
  const tracking: InvocationTracking = {
    depth: 0,
    ancestors: new Set(),
    breadthCounter: { count: 100 },
  };

  const ctx = makeStubContext({ _invocationTracking: tracking });
  const result = await svc.invoke(
    { definition: "some-def", method: "read" },
    ctx,
  );

  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "Maximum cross-behavior invocation count",
  );
});

Deno.test("ModelInvocationService: breadth counter is shared across calls", async () => {
  const svc = makeSvc();
  const counter = { count: 98 };
  const tracking: InvocationTracking = {
    depth: 0,
    ancestors: new Set(),
    breadthCounter: counter,
  };

  const ctx = makeStubContext({ _invocationTracking: tracking });

  await svc.invoke({ definition: "a", method: "read" }, ctx);
  assertEquals(counter.count, 99);

  await svc.invoke({ definition: "b", method: "read" }, ctx);
  assertEquals(counter.count, 100);

  const result = await svc.invoke(
    { definition: "c", method: "read" },
    ctx,
  );
  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "Maximum cross-behavior invocation count",
  );
});

Deno.test("ModelInvocationService: returns error for nonexistent definition", async () => {
  const svc = makeSvc();
  const ctx = makeStubContext();
  const result = await svc.invoke(
    { definition: "does-not-exist", method: "greet" },
    ctx,
  );

  assertEquals(result.ok, false);
  const err = (result as RunModelResult & { ok: false }).error;
  assertStringIncludes(err.message, "does-not-exist");
  assertStringIncludes(err.message, "not found");
});

Deno.test("ModelInvocationService: initializes tracking when not present on context", async () => {
  const svc = makeSvc();
  const ctx = makeStubContext();
  assertEquals(ctx._invocationTracking, undefined);

  const result = await svc.invoke(
    { definition: "nonexistent", method: "read" },
    ctx,
  );

  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "not found",
  );

  assertEquals(ctx._invocationTracking !== undefined, true);
  assertEquals(ctx._invocationTracking!.breadthCounter.count, 1);
});

Deno.test("ModelInvocationService: breadth limit enforced from fresh context without pre-seeded tracking", async () => {
  const svc = makeSvc();
  const ctx = makeStubContext();

  for (let i = 0; i < 100; i++) {
    const result = await svc.invoke(
      { definition: `def-${i}`, method: "read" },
      ctx,
    );
    assertEquals(result.ok, false);
    assertStringIncludes(
      (result as RunModelResult & { ok: false }).error.message,
      "not found",
    );
  }

  const result = await svc.invoke(
    { definition: "one-too-many", method: "read" },
    ctx,
  );
  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "Maximum cross-behavior invocation count",
  );
});

Deno.test("ModelInvocationService: depth 0 with no tracking allows first call", async () => {
  const svc = makeSvc();
  const ctx = makeStubContext();

  const result = await svc.invoke(
    { definition: "nonexistent", method: "read" },
    ctx,
  );

  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "not found",
  );
});

Deno.test("ModelInvocationService: depth 9 allows call (under limit of 10)", async () => {
  const svc = makeSvc();
  const tracking: InvocationTracking = {
    depth: 9,
    ancestors: new Set(),
    breadthCounter: { count: 0 },
  };

  const ctx = makeStubContext({ _invocationTracking: tracking });
  const result = await svc.invoke(
    { definition: "nonexistent", method: "read" },
    ctx,
  );

  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "not found",
  );
});

const PROVENANCE_TARGET_TYPE = ModelType.create("test/provenance-target");
if (!modelRegistry.get(PROVENANCE_TARGET_TYPE)) {
  const targetModel: ModelDefinition = {
    type: PROVENANCE_TARGET_TYPE,
    version: "2026.07.11.1",
    methods: {
      greet: {
        description: "test method",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  defineModel(targetModel);
}

function makeProvenanceSvc(options: {
  captureContext: (ctx: MethodContext) => void;
  targetDefName: string;
  targetDef: Definition;
}) {
  const mockExecutionService: MethodExecutionService = {
    execute: () => Promise.resolve({ dataHandles: [] }),
    executeWorkflow: (_def, _modelDef, _method, ctx) => {
      options.captureContext(ctx);
      return Promise.resolve({ dataHandles: [] });
    },
  };

  const stubDataRepo = {
    findAllForModel: () => Promise.resolve([]),
    getContent: () => Promise.resolve(null),
  };

  return new ModelInvocationService({
    executionService: mockExecutionService,
    commonDeps: {
      dataRepository: stubDataRepo,
      definitionRepository: {
        findByNameGlobal: (name: string) => {
          if (name === options.targetDefName) {
            return Promise.resolve({
              definition: options.targetDef,
              type: PROVENANCE_TARGET_TYPE,
            });
          }
          return Promise.resolve(null);
        },
        findById: () => Promise.resolve(null),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    evaluationService: passthroughEvaluator,
    repoDir: "/tmp/test-repo",
  });
}

Deno.test("ModelInvocationService: sets _invocationProvenance on child context", async () => {
  let capturedContext: MethodContext | undefined;

  const targetDef = Definition.create({
    name: "target-def",
    type: "test/provenance-target",
    globalArguments: {},
  });

  const svc = makeProvenanceSvc({
    captureContext: (ctx) => {
      capturedContext = ctx;
    },
    targetDefName: "target-def",
    targetDef,
  });

  const callerCtx = makeStubContext({ _currentOutputId: "parent-output-123" });
  const result = await svc.invoke(
    { definition: "target-def", method: "greet" },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(capturedContext?._invocationProvenance?.triggeredBy, "model");
  assertEquals(
    capturedContext?._invocationProvenance?.parentOutputId,
    "parent-output-123",
  );
});

Deno.test("ModelInvocationService: calledBy names the immediate caller, frozen, not the caller's own caller", async () => {
  let capturedContext: MethodContext | undefined;
  const targetDef = Definition.create({
    name: "target-def",
    type: "test/provenance-target",
    globalArguments: {},
  });
  const svc = makeProvenanceSvc({
    captureContext: (ctx) => {
      capturedContext = ctx;
    },
    targetDefName: "target-def",
    targetDef,
  });

  const result = await svc.invoke(
    { definition: "target-def", method: "greet" },
    makeStubContext({
      modelType: ModelType.create("@Acme/Ledger.Findings"),
      calledBy: {
        kind: "behavior",
        modelType: "@acme/outer",
        modelName: "outer",
        method: "go",
      },
    }),
  );

  assertEquals(result.ok, true);
  assertEquals(capturedContext?.calledBy, {
    kind: "behavior",
    modelType: "@acme/ledger/findings",
    modelName: "my-caller",
    method: "invoke",
  });
  assertEquals(Object.isFrozen(capturedContext?.calledBy), true);
});

Deno.test("ModelInvocationService: parentOutputId is undefined when caller has no output", async () => {
  let capturedContext: MethodContext | undefined;

  const targetDef = Definition.create({
    name: "target-def-2",
    type: "test/provenance-target",
    globalArguments: {},
  });

  const svc = makeProvenanceSvc({
    captureContext: (ctx) => {
      capturedContext = ctx;
    },
    targetDefName: "target-def-2",
    targetDef,
  });

  const callerCtx = makeStubContext();
  const result = await svc.invoke(
    { definition: "target-def-2", method: "greet" },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(capturedContext?._invocationProvenance?.triggeredBy, "model");
  assertEquals(
    capturedContext?._invocationProvenance?.parentOutputId,
    undefined,
  );
});

Deno.test("ModelInvocationService: the child inherits the caller's run tags and workflow context, but not source", async () => {
  let capturedContext: MethodContext | undefined;

  const targetDef = Definition.create({
    name: "target-def-3",
    type: "test/provenance-target",
    globalArguments: {},
  });

  const svc = makeProvenanceSvc({
    captureContext: (ctx) => {
      capturedContext = ctx;
    },
    targetDefName: "target-def-3",
    targetDef,
  });

  const callerCtx = makeStubContext({
    _currentOutputId: "parent-output-456",
    runtimeTags: { env: "prod" },
    tagOverrides: {
      team: "infra",
      source: "step-output",
      workflow: "deploy",
      workflowId: "wf-1",
      workflowRunId: "run-1",
      job: "main",
      step: "audit",
      initiatedBy: "user:alice",
    },
  });
  const result = await svc.invoke(
    { definition: "target-def-3", method: "greet" },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(capturedContext?.runtimeTags, { env: "prod" });
  assertEquals(capturedContext?.tagOverrides, {
    team: "infra",
    workflow: "deploy",
    workflowId: "wf-1",
    workflowRunId: "run-1",
    job: "main",
    step: "audit",
    initiatedBy: "user:alice",
  });
  assertEquals(capturedContext?._invocationProvenance, {
    triggeredBy: "model",
    parentOutputId: "parent-output-456",
    callerExtension: undefined,
    initiatedBy: "user:alice",
    workflowId: "wf-1",
    workflowRunId: "run-1",
    stepName: "audit",
  });
});

Deno.test("ModelInvocationService: a caller with no tag overrides gives the child none", async () => {
  let capturedContext: MethodContext | undefined;

  const targetDef = Definition.create({
    name: "target-def-4",
    type: "test/provenance-target",
    globalArguments: {},
  });

  const svc = makeProvenanceSvc({
    captureContext: (ctx) => {
      capturedContext = ctx;
    },
    targetDefName: "target-def-4",
    targetDef,
  });

  const result = await svc.invoke(
    { definition: "target-def-4", method: "greet" },
    makeStubContext(),
  );

  assertEquals(result.ok, true);
  assertEquals(capturedContext?.tagOverrides, undefined);
  assertEquals(capturedContext?._invocationProvenance?.initiatedBy, undefined);
  assertEquals(
    capturedContext?._invocationProvenance?.workflowRunId,
    undefined,
  );
});

const ARG_ROUTING_TYPE = ModelType.create("test/arg-routing-target");
if (!modelRegistry.get(ARG_ROUTING_TYPE)) {
  const targetModel: ModelDefinition = {
    type: ARG_ROUTING_TYPE,
    version: "2026.07.11.1",
    globalArguments: z.object({
      region: z.string().default("us-east-1"),
    }),
    methods: {
      greet: {
        description: "test method with per-method args",
        arguments: z.object({
          name: z.string(),
        }),
        execute: (_args) => Promise.resolve({ dataHandles: [] }),
      },
      noargs: {
        description: "test method with no args",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  defineModel(targetModel);
}

function makeArgRoutingSvc(options: {
  captureDefinition: (def: Definition) => void;
  captureContext: (ctx: MethodContext) => void;
  targetDefName: string;
  targetDef: Definition;
  saveDefinition?: (type: unknown, def: Definition) => Promise<void>;
}) {
  const mockExecutionService: MethodExecutionService = {
    execute: () => Promise.resolve({ dataHandles: [] }),
    executeWorkflow: (def, _modelDef, _method, ctx) => {
      options.captureDefinition(def);
      options.captureContext(ctx);
      return Promise.resolve({ dataHandles: [] });
    },
  };

  const stubDataRepo = {
    findAllForModel: () => Promise.resolve([]),
    getContent: () => Promise.resolve(null),
  };

  return new ModelInvocationService({
    executionService: mockExecutionService,
    commonDeps: {
      dataRepository: stubDataRepo,
      definitionRepository: {
        findByNameGlobal: (name: string) => {
          if (name === options.targetDefName) {
            return Promise.resolve({
              definition: options.targetDef,
              type: ARG_ROUTING_TYPE,
            });
          }
          return Promise.resolve(null);
        },
        findById: () => Promise.resolve(null),
        save: options.saveDefinition ??
          (() => Promise.resolve()),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    evaluationService: passthroughEvaluator,
    repoDir: "/tmp/test-repo",
  });
}

Deno.test("ModelInvocationService: routes method args to child definition (by-definition)", async () => {
  let capturedDef: Definition | undefined;
  let capturedCtx: MethodContext | undefined;

  const targetDef = Definition.create({
    name: "routed-def",
    type: "test/arg-routing-target",
    globalArguments: { region: "eu-west-1" },
  });

  const svc = makeArgRoutingSvc({
    captureDefinition: (def) => {
      capturedDef = def;
    },
    captureContext: (ctx) => {
      capturedCtx = ctx;
    },
    targetDefName: "routed-def",
    targetDef,
  });

  const callerCtx = makeStubContext();
  const result = await svc.invoke(
    { definition: "routed-def", method: "greet", arguments: { name: "World" } },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(capturedDef!.getMethodArguments("greet"), { name: "World" });
  assertEquals(capturedCtx!.globalArgs, { region: "eu-west-1" });
});

Deno.test("ModelInvocationService: routes mixed global and method args (by-definition)", async () => {
  let capturedDef: Definition | undefined;
  let capturedCtx: MethodContext | undefined;

  const targetDef = Definition.create({
    name: "mixed-def",
    type: "test/arg-routing-target",
    globalArguments: { region: "us-east-1" },
  });

  const svc = makeArgRoutingSvc({
    captureDefinition: (def) => {
      capturedDef = def;
    },
    captureContext: (ctx) => {
      capturedCtx = ctx;
    },
    targetDefName: "mixed-def",
    targetDef,
  });

  const callerCtx = makeStubContext();
  const result = await svc.invoke(
    {
      definition: "mixed-def",
      method: "greet",
      arguments: { name: "World", region: "ap-south-1" },
    },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(capturedDef!.getMethodArguments("greet"), { name: "World" });
  assertEquals(capturedCtx!.globalArgs, { region: "ap-south-1" });
});

Deno.test("ModelInvocationService: unknown arguments return error", async () => {
  const targetDef = Definition.create({
    name: "unknown-def",
    type: "test/arg-routing-target",
    globalArguments: {},
  });

  const svc = makeArgRoutingSvc({
    captureDefinition: () => {},
    captureContext: () => {},
    targetDefName: "unknown-def",
    targetDef,
  });

  const callerCtx = makeStubContext();
  const result = await svc.invoke(
    {
      definition: "unknown-def",
      method: "greet",
      arguments: { bogus: "value" },
    },
    callerCtx,
  );

  assertEquals(result.ok, false);
  assertStringIncludes(
    (result as RunModelResult & { ok: false }).error.message,
    "Unknown argument(s): bogus",
  );
});

Deno.test("ModelInvocationService: no arguments preserves existing behavior", async () => {
  let capturedDef: Definition | undefined;
  let capturedCtx: MethodContext | undefined;

  const targetDef = Definition.create({
    name: "noargs-def",
    type: "test/arg-routing-target",
    globalArguments: { region: "us-west-2" },
  });

  const svc = makeArgRoutingSvc({
    captureDefinition: (def) => {
      capturedDef = def;
    },
    captureContext: (ctx) => {
      capturedCtx = ctx;
    },
    targetDefName: "noargs-def",
    targetDef,
  });

  const callerCtx = makeStubContext();
  const result = await svc.invoke(
    { definition: "noargs-def", method: "noargs" },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(capturedCtx!.globalArgs, { region: "us-west-2" });
  assertEquals(capturedDef!.getMethodArguments("noargs"), {});
});

Deno.test("ModelInvocationService: does not mutate original definition", async () => {
  const targetDef = Definition.create({
    name: "immutable-def",
    type: "test/arg-routing-target",
    globalArguments: { region: "eu-central-1" },
  });

  const svc = makeArgRoutingSvc({
    captureDefinition: () => {},
    captureContext: () => {},
    targetDefName: "immutable-def",
    targetDef,
  });

  const callerCtx = makeStubContext();
  await svc.invoke(
    {
      definition: "immutable-def",
      method: "greet",
      arguments: { name: "Test" },
    },
    callerCtx,
  );

  assertEquals(targetDef.getMethodArguments("greet"), {});
  assertEquals(targetDef.globalArguments, { region: "eu-central-1" });
});

Deno.test("ModelInvocationService: routes method args for by-type auto-creation", async () => {
  let capturedDef: Definition | undefined;
  let capturedCtx: MethodContext | undefined;
  let savedDef: Definition | undefined;

  const svc = makeArgRoutingSvc({
    captureDefinition: (def) => {
      capturedDef = def;
    },
    captureContext: (ctx) => {
      capturedCtx = ctx;
    },
    targetDefName: "__no_match__",
    targetDef: Definition.create({
      name: "unused",
      type: "test/arg-routing-target",
      globalArguments: {},
    }),
    saveDefinition: (_type, def) => {
      savedDef = def;
      return Promise.resolve();
    },
  });

  const callerCtx = makeStubContext();
  const result = await svc.invoke(
    {
      modelType: "test/arg-routing-target",
      name: "new-instance",
      method: "greet",
      arguments: { name: "World", region: "us-west-2" },
    },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(savedDef!.globalArguments, { region: "us-west-2" });
  assertEquals(capturedDef!.getMethodArguments("greet"), { name: "World" });
  assertEquals(capturedCtx!.globalArgs, { region: "us-west-2" });
});

Deno.test("ModelInvocationService: a missing method reads in behavior words, with the model spelling for swamp model", async () => {
  const svc = makeArgRoutingSvc({
    captureDefinition: () => {},
    captureContext: () => {},
    targetDefName: "__no_match__",
    targetDef: Definition.create({
      name: "unused",
      type: "test/arg-routing-target",
      globalArguments: {},
    }),
  });

  const result = await svc.invoke(
    {
      modelType: "test/arg-routing-target",
      name: "new-instance",
      method: "missing",
    },
    makeStubContext(),
  );

  assertEquals(result.ok, false);
  const error = (result as RunModelResult & { ok: false }).error;
  assertEquals(
    error.message,
    'Method "missing" not found on behavior type "test/arg-routing-target".',
  );
  assertEquals(
    messageFor(error, "model"),
    'Method "missing" not found on model type "test/arg-routing-target".',
  );
});

const RECORD_ROUTING_TYPE = ModelType.create("test/record-routing-target");
if (!modelRegistry.get(RECORD_ROUTING_TYPE)) {
  const recordModel: ModelDefinition = {
    type: RECORD_ROUTING_TYPE,
    version: "2026.07.24.1",
    globalArguments: z.object({
      baseUrl: z.string(),
      apiKey: z.string(),
    }),
    methods: {
      send: {
        description: "test method with z.record() args",
        arguments: z.record(z.string(), z.string()),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  defineModel(recordModel);
}

function makeRecordArgRoutingSvc(options: {
  captureDefinition: (def: Definition) => void;
  captureContext: (ctx: MethodContext) => void;
  targetDefName: string;
  targetDef: Definition;
}) {
  const mockExecutionService: MethodExecutionService = {
    execute: () => Promise.resolve({ dataHandles: [] }),
    executeWorkflow: (def, _modelDef, _method, ctx) => {
      options.captureDefinition(def);
      options.captureContext(ctx);
      return Promise.resolve({ dataHandles: [] });
    },
  };

  const stubDataRepo = {
    findAllForModel: () => Promise.resolve([]),
    getContent: () => Promise.resolve(null),
  };

  return new ModelInvocationService({
    executionService: mockExecutionService,
    commonDeps: {
      dataRepository: stubDataRepo,
      definitionRepository: {
        findByNameGlobal: (name: string) => {
          if (name === options.targetDefName) {
            return Promise.resolve({
              definition: options.targetDef,
              type: RECORD_ROUTING_TYPE,
            });
          }
          return Promise.resolve(null);
        },
        findById: () => Promise.resolve(null),
        save: () => Promise.resolve(),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    evaluationService: passthroughEvaluator,
    repoDir: "/tmp/test-repo",
  });
}

Deno.test("ModelInvocationService: z.record() method routes non-global keys to method args", async () => {
  let capturedDef: Definition | undefined;

  const targetDef = Definition.create({
    name: "record-def",
    type: "test/record-routing-target",
    globalArguments: { baseUrl: "https://example.com", apiKey: "key123" },
  });

  const svc = makeRecordArgRoutingSvc({
    captureDefinition: (def) => {
      capturedDef = def;
    },
    captureContext: () => {},
    targetDefName: "record-def",
    targetDef,
  });

  const callerCtx = makeStubContext();
  const result = await svc.invoke(
    {
      definition: "record-def",
      method: "send",
      arguments: { someKey: "someValue", other: "data" },
    },
    callerCtx,
  );

  assertEquals(result.ok, true);
  assertEquals(capturedDef!.getMethodArguments("send"), {
    someKey: "someValue",
    other: "data",
  });
});

// A per-run type name, so repeats register afresh in the global registry.
const RESOLVE_TYPE = ModelType.create(
  `test/resolve-target-${crypto.randomUUID()}`,
);

interface ResolveCall {
  globalArgs: Record<string, unknown>;
  args: Record<string, unknown>;
  selfName: string;
}

const resolveCalls: ResolveCall[] = [];

defineModel({
  type: RESOLVE_TYPE,
  version: "2026.10.11.1",
  globalArguments: z.object({
    url: z.string(),
    label: z.string().optional(),
    token: z.string().meta({ sensitive: true }).optional(),
  }),
  methods: {
    show: {
      description: "records what it received",
      arguments: z.object({ note: z.string().optional() }),
      execute: (args, context) => {
        resolveCalls.push({
          globalArgs: { ...context.globalArgs },
          args: { ...(args as Record<string, unknown>) },
          selfName: context.definition.name,
        });
        return Promise.resolve({ dataHandles: [] });
      },
    },
    other: {
      description: "an unrelated method",
      arguments: z.object({ value: z.string().optional() }),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
  },
});

const DATED_TYPE = ModelType.create(`test/dated-target-${crypto.randomUUID()}`);

defineModel({
  type: DATED_TYPE,
  version: "2026.10.27.1",
  globalArguments: z.object({
    when: z.date(),
    label: z.string().optional(),
  }),
  methods: {
    show: {
      description: "records what it received",
      arguments: z.object({}),
      execute: (args, context) => {
        resolveCalls.push({
          globalArgs: { ...context.globalArgs },
          args: { ...(args as Record<string, unknown>) },
          selfName: context.definition.name,
        });
        return Promise.resolve({ dataHandles: [] });
      },
    },
  },
});

async function withResolvingSvc(
  fn: (env: {
    svc: ModelInvocationService;
    definitionRepo: YamlDefinitionRepository;
    redactor: SecretRedactor;
    save: (def: Definition) => Promise<void>;
    repoDir: string;
  }) => Promise<void>,
): Promise<void> {
  const tempDir = await Deno.makeTempDir({ prefix: "swamp-invoke-resolve-" });
  try {
    const definitionRepo = new YamlDefinitionRepository(tempDir);
    const vaultService = new VaultService();
    vaultService.registerVault({ name: "v", type: "mock", config: {} });
    await vaultService.put("v", "api_url", "https://example.invalid");
    await vaultService.put("v", "token", "s3cret-token-value");
    const redactor = new SecretRedactor();
    const executionService = new DefaultMethodExecutionService();
    const svc = new ModelInvocationService({
      executionService,
      commonDeps: {
        dataRepository: {
          findAllForModel: () => Promise.resolve([]),
          getContent: () => Promise.resolve(null),
        },
        definitionRepository: definitionRepo,
        vaultService,
        createCelEnvironment: () =>
          ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
      } as unknown as CommonMethodContextDeps,
      evaluationService: new ExpressionEvaluationService(
        definitionRepo,
        tempDir,
        { vaultService },
      ),
      repoDir: tempDir,
    });
    resolveCalls.length = 0;
    await fn({
      svc,
      definitionRepo,
      redactor,
      save: (def) => definitionRepo.save(RESOLVE_TYPE, def),
      repoDir: tempDir,
    });
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
}

function errorOf(result: RunModelResult): string {
  return (result as RunModelResult & { ok: false }).error.message;
}

Deno.test("ModelInvocationService: target global arguments resolve vault.get and CEL on self", async () => {
  await withResolvingSvc(async ({ svc, save, redactor }) => {
    await save(Definition.create({
      name: "target-a",
      type: RESOLVE_TYPE.normalized,
      globalArguments: {
        url: "${{ vault.get(v, api_url) }}",
        label: '${{ "label-" + self.name }}',
        token: '${{ vault.get("v", "token") }}',
      },
    }));

    const result = await svc.invoke(
      { definition: "target-a", method: "show" },
      makeStubContext({ redactor }),
    );

    assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
    assertEquals(resolveCalls.length, 1);
    assertEquals(resolveCalls[0].globalArgs, {
      url: "https://example.invalid",
      label: "label-target-a",
      token: "s3cret-token-value",
    });
    assertEquals(
      redactor.redact("t=s3cret-token-value").includes("s3cret-token-value"),
      false,
    );
  });
});

Deno.test("ModelInvocationService: a vault.get in the target's method arguments resolves", async () => {
  await withResolvingSvc(async ({ svc, save }) => {
    const def = Definition.create({
      name: "target-m",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid" },
    });
    def.setMethodArgument("show", "note", '${{ vault.get("v", "api_url") }}');
    await save(def);

    const result = await svc.invoke(
      { definition: "target-m", method: "show" },
      makeStubContext(),
    );

    assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
    assertEquals(resolveCalls[0].args, { note: "https://example.invalid" });
  });
});

Deno.test("ModelInvocationService: caller arguments arrive literally, never evaluated", async () => {
  await withResolvingSvc(async ({ svc, save }) => {
    const authored = '${{ "label-" + self.name }}';
    await save(Definition.create({
      name: "target-lit",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid", label: authored },
    }));

    for (
      const note of [
        '${{ vault.get("v", "token") }}',
        authored,
      ]
    ) {
      resolveCalls.length = 0;
      const result = await svc.invoke(
        { definition: "target-lit", method: "show", arguments: { note } },
        makeStubContext(),
      );
      assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
      assertEquals(resolveCalls[0].args, { note });
      assertEquals(resolveCalls[0].globalArgs.label, "label-target-lit");
    }
  });
});

Deno.test("ModelInvocationService: refuses global arguments holding expression text swamp could evaluate", async () => {
  await withResolvingSvc(async ({ svc, save, definitionRepo }) => {
    await save(Definition.create({
      name: "target-ref",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid" },
    }));

    for (
      const url of [
        '${{ vault.get("v", "token") }}',
        "${{ env.HOME }}",
        '${{ file.contents("m", "f") }}',
        "${{ model.other.resource.x }}",
        '${{ data.latest("m", "d").attributes.x }}',
        "${{ self.name }}",
        "${{ inputs.region }}",
        "${{ inputs.?region }}",
        "${{ steps.build.outputs.sha }}",
        '${{ github.sha || data.latest("m", "d") }}',
        "${{ 1 }}",
        "x-${{ not valid cel !!! }}",
        // The read guard takes the hyphen for subtraction.
        "${{ needs.build-vault.outputs.url }}",
        "${{ jobs.build-vault.result }}",
        "${{ matrix.node-18x }}",
        "${{ needs.deploy-1a.result }}",
      ]
    ) {
      resolveCalls.length = 0;
      const byDefinition = await svc.invoke(
        { definition: "target-ref", method: "show", arguments: { url } },
        makeStubContext(),
      );
      assertEquals(byDefinition.ok, false, url);
      assertStringIncludes(errorOf(byDefinition), "Refusing to run");
      assertStringIncludes(
        errorOf(byDefinition),
        "Resolve the value in the calling method",
      );
      assertStringIncludes(
        errorOf(byDefinition),
        `url: ${url.slice(url.indexOf("${{"))}`,
      );

      const name = `auto-${crypto.randomUUID()}`;
      const byType = await svc.invoke(
        {
          modelType: RESOLVE_TYPE.normalized,
          name,
          method: "show",
          arguments: { url },
        },
        makeStubContext(),
      );
      assertEquals(byType.ok, false, url);
      assertEquals(await definitionRepo.findByNameGlobal(name), null, url);
      assertEquals(resolveCalls.length, 0, url);
    }
  });
});

Deno.test("ModelInvocationService: auto-creation stores another system's text wrapped in literal(), and every later run receives the text", async () => {
  await withResolvingSvc(async ({ svc, definitionRepo }) => {
    for (
      const url of [
        "${{ github.sha }}",
        "${{ true || github.sha }}",
        "pre ${{ false ? github.sha : 'x' }} post",
        "${{ toJSON(matrix) }}",
        "${{ startsWith(github.ref, 'refs/tags') }}",
        "${{ matrix.os || size('ab') == 2 }}",
        "${{ needs.build-env.outputs.url }}",
        "${{ needs.build-2.result }}",
        "${{ needs.e2e-tests.result }}",
        "${{ matrix.os-2022 }}",
        `\${{ github.${"a".repeat(5000)} }}`,
        "${{ github.title == 'it\\'s \"q\" }} \\n' }}",
      ]
    ) {
      const label = url.slice(0, 60);
      resolveCalls.length = 0;
      const name = `auto-${crypto.randomUUID()}`;
      const byType = await svc.invoke(
        {
          modelType: RESOLVE_TYPE.normalized,
          name,
          method: "show",
          arguments: { url },
        },
        makeStubContext(),
      );
      assertEquals(byType.ok, true, byType.ok ? label : errorOf(byType));
      assertEquals(resolveCalls[0].globalArgs.url, url, label);

      const stored = await definitionRepo.findByNameGlobal(name);
      const storedUrl = stored?.definition.globalArguments.url as string;
      assertStringIncludes(storedUrl, "literal(", label);
      assertNotEquals(storedUrl, url, label);

      resolveCalls.length = 0;
      const byDefinition = await svc.invoke(
        { definition: name, method: "show" },
        makeStubContext(),
      );
      assertEquals(
        byDefinition.ok,
        true,
        byDefinition.ok ? label : errorOf(byDefinition),
      );
      assertEquals(resolveCalls[0].globalArgs.url, url, label);
    }
  });
});

async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test("ModelInvocationService: a behavior created by type is saved in auto-definitions, where other clones sharing the datastore find it, and not in models/", async () => {
  await withResolvingSvc(async ({ svc, definitionRepo, repoDir }) => {
    const name = `auto-${crypto.randomUUID()}`;
    const result = await svc.invoke(
      { modelType: RESOLVE_TYPE.normalized, name, method: "show" },
      makeStubContext(),
    );
    assertEquals(result.ok, true, result.ok ? "" : errorOf(result));

    const typeDir = RESOLVE_TYPE.toDirectoryPath();
    assertEquals(
      await fileExists(
        join(repoDir, ".swamp", "auto-definitions", typeDir, `${name}.yaml`),
      ),
      true,
    );
    assertEquals(
      await fileExists(join(repoDir, "models", typeDir, `${name}.yaml`)),
      false,
    );
    const found = await definitionRepo.findByNameGlobal(name);
    assertEquals(found?.definition.name, name);
  });
});

Deno.test("ModelInvocationService: a behavior by type that already has a definition in models/ is reused there, and no copy is created", async () => {
  await withResolvingSvc(async ({ svc, save, repoDir }) => {
    const name = `authored-${crypto.randomUUID()}`;
    const authored = Definition.create({
      name,
      type: RESOLVE_TYPE.normalized,
      globalArguments: {},
    });
    await save(authored);
    resolveCalls.length = 0;

    const result = await svc.invoke(
      { modelType: RESOLVE_TYPE.normalized, name, method: "show" },
      makeStubContext(),
    );
    assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
    assertEquals(resolveCalls[0].selfName, name);

    const typeDir = RESOLVE_TYPE.toDirectoryPath();
    assertEquals(
      await fileExists(join(repoDir, "models", typeDir, `${name}.yaml`)),
      true,
    );
    assertEquals(
      await fileExists(
        join(repoDir, ".swamp", "auto-definitions", typeDir, `${name}.yaml`),
      ),
      false,
    );
  });
});

Deno.test("ModelInvocationService: auto-creation saves a global argument that is not plain data as it is", async () => {
  await withResolvingSvc(async ({ svc, definitionRepo }) => {
    const when = new Date("2026-10-27T12:00:00.000Z");
    for (
      const [label, stored] of [
        [undefined, undefined],
        ["${{ github.sha }}", literalOccurrence("${{ github.sha }}")],
      ] as const
    ) {
      resolveCalls.length = 0;
      const name = `auto-${crypto.randomUUID()}`;
      const result = await svc.invoke(
        {
          modelType: DATED_TYPE.normalized,
          name,
          method: "show",
          arguments: label === undefined ? { when } : { when, label },
        },
        makeStubContext(),
      );
      assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
      const saved = await definitionRepo.findByNameGlobal(name);
      const globals = saved?.definition.globalArguments ?? {};
      // The YAML store reads a date back as its timestamp text; flattened,
      // it would have been saved as an empty object.
      assertEquals(
        new Date(globals.when as string | Date).getTime(),
        when.getTime(),
        String(label),
      );
      assertEquals(globals.label, stored);
      assertEquals(
        (resolveCalls[0].globalArgs.when as Date).getTime(),
        when.getTime(),
      );
    }
  });
});

Deno.test("ModelInvocationService: auto-creation refuses expression text in a sensitive global argument without repeating it", async () => {
  await withResolvingSvc(async ({ svc, save, definitionRepo }) => {
    const token = "${{ secrets.DEPLOY_TOKEN == 'ghp_TOKEN' }}";
    const name = `auto-${crypto.randomUUID()}`;
    resolveCalls.length = 0;
    const byType = await svc.invoke(
      {
        modelType: RESOLVE_TYPE.normalized,
        name,
        method: "show",
        arguments: { url: "https://plain.invalid", token },
      },
      makeStubContext(),
    );
    assertEquals(byType.ok, false);
    assertStringIncludes(errorOf(byType), "token: (value withheld)");
    assertStringIncludes(errorOf(byType), "sensitive field");
    assertEquals(errorOf(byType).includes("ghp_TOKEN"), false);
    assertEquals(errorOf(byType).includes("DEPLOY_TOKEN"), false);
    assertEquals(await definitionRepo.findByNameGlobal(name), null);
    assertEquals(resolveCalls.length, 0);

    await save(Definition.create({
      name: "target-sensitive",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid" },
    }));
    const byDefinition = await svc.invoke(
      { definition: "target-sensitive", method: "show", arguments: { token } },
      makeStubContext(),
    );
    assertEquals(
      byDefinition.ok,
      true,
      byDefinition.ok ? "" : errorOf(byDefinition),
    );
    assertEquals(resolveCalls[0].globalArgs.token, token);
  });
});

Deno.test("ModelInvocationService: another templating system's text in a global argument arrives literally", async () => {
  await withResolvingSvc(async ({ svc, save }) => {
    await save(Definition.create({
      name: "target-gh",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid" },
    }));

    const url = "https://x.invalid/${{ github.sha }}";
    const result = await svc.invoke(
      { definition: "target-gh", method: "show", arguments: { url } },
      makeStubContext(),
    );

    assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
    assertEquals(resolveCalls[0].globalArgs.url, url);
  });
});

Deno.test("ModelInvocationService: routed global arguments reach the method without changing the stored definition", async () => {
  await withResolvingSvc(async ({ svc, save, definitionRepo }) => {
    await save(Definition.create({
      name: "target-g",
      type: RESOLVE_TYPE.normalized,
      globalArguments: {
        url: "https://stored.invalid",
        label: '${{ "label-" + self.globalArguments.url }}',
      },
    }));

    const result = await svc.invoke(
      {
        definition: "target-g",
        method: "show",
        arguments: { url: "https://caller.invalid" },
      },
      makeStubContext(),
    );
    assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
    assertEquals(resolveCalls[0].globalArgs, {
      url: "https://caller.invalid",
      label: "label-https://caller.invalid",
    });

    const byType = await svc.invoke(
      {
        modelType: RESOLVE_TYPE.normalized,
        name: "target-g",
        method: "show",
        arguments: { url: "https://typed.invalid" },
      },
      makeStubContext(),
    );
    assertEquals(byType.ok, true, byType.ok ? "" : errorOf(byType));
    assertEquals(resolveCalls[1].globalArgs.url, "https://typed.invalid");

    const stored = await definitionRepo.findByNameGlobal("target-g");
    assertEquals(
      stored!.definition.globalArguments.url,
      "https://stored.invalid",
    );
  });
});

Deno.test("ModelInvocationService: a failed expression in the invoked method's arguments returns ok false", async () => {
  await withResolvingSvc(async ({ svc, save }) => {
    const def = Definition.create({
      name: "target-fail",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid" },
    });
    def.setMethodArgument("show", "note", "${{ self.nope.deeper }}");
    await save(def);

    const result = await svc.invoke(
      { definition: "target-fail", method: "show" },
      makeStubContext(),
    );
    assertEquals(result.ok, false);
    assertStringIncludes(errorOf(result), "note");
    assertEquals(resolveCalls.length, 0);

    const overridden = await svc.invoke(
      {
        definition: "target-fail",
        method: "show",
        arguments: { note: "replaced" },
      },
      makeStubContext(),
    );
    assertEquals(overridden.ok, true, overridden.ok ? "" : errorOf(overridden));
    assertEquals(resolveCalls[0].args, { note: "replaced" });
  });
});

Deno.test("ModelInvocationService: the caller's vault scope applies to the target's vault reads, and a reference in a method not invoked is never read", async () => {
  await withResolvingSvc(async ({ svc, save }) => {
    await save(Definition.create({
      name: "target-scoped",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: '${{ vault.get("v", "api_url") }}' },
    }));
    const unrelated = Definition.create({
      name: "target-unrelated",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid" },
    });
    unrelated.setMethodArgument(
      "other",
      "value",
      '${{ vault.get("v", "token") }}',
    );
    await save(unrelated);

    const access = RunVaultAccess.create({
      allowedVaults: ["some-other-vault"],
      allowListSource: "scoped-wf",
    });
    const scoped = await runWithVaultAccess(
      access,
      () =>
        svc.invoke(
          { definition: "target-scoped", method: "show" },
          makeStubContext(),
        ),
    );
    assertEquals(scoped.ok, false);
    assertStringIncludes(errorOf(scoped), "Reading vault 'v' is refused");
    assertEquals(resolveCalls.length, 0);

    const unrelatedResult = await runWithVaultAccess(
      access,
      () =>
        svc.invoke(
          { definition: "target-unrelated", method: "show" },
          makeStubContext(),
        ),
    );
    assertEquals(
      unrelatedResult.ok,
      true,
      unrelatedResult.ok ? "" : errorOf(unrelatedResult),
    );
    assertEquals(resolveCalls.length, 1);
    assertEquals(resolveCalls[0].globalArgs.url, "https://plain.invalid");
  });
});

Deno.test("ModelInvocationService: a target with no expressions runs with its stored arguments", async () => {
  await withResolvingSvc(async ({ svc, save }) => {
    await save(Definition.create({
      name: "target-plain",
      type: RESOLVE_TYPE.normalized,
      globalArguments: { url: "https://plain.invalid", label: "l" },
    }));

    const result = await svc.invoke(
      { definition: "target-plain", method: "show" },
      makeStubContext(),
    );
    assertEquals(result.ok, true, result.ok ? "" : errorOf(result));
    assertEquals(resolveCalls[0].globalArgs, {
      url: "https://plain.invalid",
      label: "l",
    });
  });
});

Deno.test("ModelInvocationService: a nested invocation runs on an independent registry that inherits the caller's typed-secrets option", async () => {
  for (const typed of [true, false, undefined]) {
    const callerRegistry = typed === undefined
      ? undefined
      : new SecretBagRegistry();
    const callerBag = callerRegistry && new VaultSecretBag(callerRegistry);
    const callerSentinel = callerBag?.addSecret(
      { vaultName: "v", key: "k" },
      "methods.invoke.arguments.x",
    );
    const seen: SecretBagRegistry[] = [];
    const evaluator: Evaluator = {
      hasDefinitionExpressions: () => false,
      evaluateDefinition: () => {
        throw new Error("no expressions to evaluate");
      },
      buildRuntimeContext: (_definition, sensitiveValues) => {
        seen.push(sensitiveValues.sentinels);
        return Promise.resolve({} as RuntimeContext);
      },
      resolveRuntimeExpressionsInDefinition: (
        definition,
        _redactor,
        _context,
        _authored,
        options,
      ) => {
        seen.push(options!.secretBag!.registry);
        return Promise.resolve({
          definition,
          secretBag: options!.secretBag!,
          provenance: ProvenanceMap.authored(),
        });
      },
      secretLoader: () =>
        new SecretLoader(() => Promise.resolve(new VaultService())),
    };
    let delivered: MethodContext | undefined;
    const targetDef = Definition.create({
      name: "typed-target",
      type: "test/provenance-target",
      globalArguments: {},
    });
    const svc = new ModelInvocationService({
      executionService: {
        execute: () => Promise.resolve({ dataHandles: [] }),
        executeWorkflow: (_def, _modelDef, _method, ctx) => {
          delivered = ctx;
          return Promise.resolve({ dataHandles: [] });
        },
      },
      commonDeps: {
        dataRepository: {
          findAllForModel: () => Promise.resolve([]),
          getContent: () => Promise.resolve(null),
        },
        definitionRepository: {
          findByNameGlobal: (name: string) =>
            Promise.resolve(
              name === "typed-target"
                ? { definition: targetDef, type: PROVENANCE_TARGET_TYPE }
                : null,
            ),
          findById: () => Promise.resolve(null),
        },
        createCelEnvironment: () =>
          ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
      } as unknown as CommonMethodContextDeps,
      evaluationService: evaluator,
      repoDir: "/tmp/test-repo",
    });

    const result = await svc.invoke(
      { definition: "typed-target", method: "greet" },
      makeStubContext({ vaultSecrets: callerBag }),
    );
    assertEquals(result.ok, true, String(typed));

    assertEquals(seen.length, 2, String(typed));
    const nested = seen[0];
    assertEquals(seen[1], nested);
    assertEquals(delivered?.vaultSecrets?.registry, nested);
    if (callerRegistry) {
      assertEquals(nested === callerRegistry, false);
      assertEquals(nested.isEmpty, true);
      assertEquals(nested.drewPrefixOf(callerSentinel!), false);
    }
  }
});

Deno.test("ModelInvocationService: a nested invocation's runtime pass is scoped to the invoked method", async () => {
  let seenMethod: string | undefined;
  const evaluator: Evaluator = {
    hasDefinitionExpressions: () => false,
    evaluateDefinition: () => {
      throw new Error("no expressions to evaluate");
    },
    buildRuntimeContext: () => Promise.resolve({} as RuntimeContext),
    resolveRuntimeExpressionsInDefinition: (
      definition,
      _redactor,
      _context,
      _authored,
      options,
    ) => {
      seenMethod = options?.methodName;
      return Promise.resolve({
        definition,
        secretBag: options!.secretBag!,
        provenance: ProvenanceMap.authored(),
      });
    },
    secretLoader: () =>
      new SecretLoader(() => Promise.resolve(new VaultService())),
  };
  const targetDef = Definition.create({
    name: "scoped-target",
    type: "test/provenance-target",
    globalArguments: {},
  });
  const svc = new ModelInvocationService({
    executionService: {
      execute: () => Promise.resolve({ dataHandles: [] }),
      executeWorkflow: () => Promise.resolve({ dataHandles: [] }),
    },
    commonDeps: {
      dataRepository: {
        findAllForModel: () => Promise.resolve([]),
        getContent: () => Promise.resolve(null),
      },
      definitionRepository: {
        findByNameGlobal: (name: string) =>
          Promise.resolve(
            name === "scoped-target"
              ? { definition: targetDef, type: PROVENANCE_TARGET_TYPE }
              : null,
          ),
        findById: () => Promise.resolve(null),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    evaluationService: evaluator,
    repoDir: "/tmp/test-repo",
  });

  const result = await svc.invoke(
    { definition: "scoped-target", method: "greet" },
    makeStubContext(),
  );
  assertEquals(result.ok, true);
  assertEquals(seenMethod, "greet");
});

Deno.test("ModelInvocationService: a nested invocation hands its run's unread references to the delivery (swamp-club#3806)", async () => {
  const reference = "${{ vault.get('infra', 'ticket-key') }}";
  let runSensitiveValues:
    | Parameters<Evaluator["buildRuntimeContext"]>[1]
    | undefined;
  const evaluator: Evaluator = {
    hasDefinitionExpressions: () => false,
    evaluateDefinition: () => {
      throw new Error("no expressions to evaluate");
    },
    buildRuntimeContext: (_definition, sensitiveValues) => {
      runSensitiveValues = sensitiveValues;
      sensitiveValues.recordUnread({
        vaultName: "infra",
        key: "ticket-key",
        text: reference,
        fieldPath: "ticket",
        reason: "op: command not found",
      });
      return Promise.resolve({} as RuntimeContext);
    },
    resolveRuntimeExpressionsInDefinition: (
      definition,
      _redactor,
      _context,
      _authored,
      options,
    ) =>
      Promise.resolve({
        definition,
        secretBag: options!.secretBag!,
        provenance: ProvenanceMap.authored(),
      }),
    secretLoader: () =>
      new SecretLoader(() => Promise.resolve(new VaultService())),
  };
  const targetDef = Definition.create({
    name: "unread-target",
    type: "test/provenance-target",
    globalArguments: {},
  });
  let delivered: MethodDeliveryOptions | undefined;
  const svc = new ModelInvocationService({
    executionService: {
      execute: () => Promise.resolve({ dataHandles: [] }),
      executeWorkflow: (_definition, _modelDef, _method, _context, options) => {
        delivered = options;
        return Promise.resolve({ dataHandles: [] });
      },
    },
    commonDeps: {
      dataRepository: {
        findAllForModel: () => Promise.resolve([]),
        getContent: () => Promise.resolve(null),
      },
      definitionRepository: {
        findByNameGlobal: (name: string) =>
          Promise.resolve(
            name === "unread-target"
              ? { definition: targetDef, type: PROVENANCE_TARGET_TYPE }
              : null,
          ),
        findById: () => Promise.resolve(null),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    evaluationService: evaluator,
    repoDir: "/tmp/test-repo",
  });

  const result = await svc.invoke(
    { definition: "unread-target", method: "greet" },
    makeStubContext(),
  );
  assertEquals(result.ok, true);
  assertEquals(delivered?.unreadReferences, runSensitiveValues);
  assertEquals(
    delivered?.unreadReferences?.unreadReferenceFor(reference)?.reason,
    "op: command not found",
  );
});

function registerExtensionType(
  rawType: string,
  extensionName: string,
): ModelType {
  const type = ModelType.create(rawType);
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    methods: {
      run: {
        description: "cross-extension test method",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
    extensionName,
  });
  return type;
}

function crossExtensionService(
  targetDef: Definition,
  targetType: ModelType,
): ModelInvocationService {
  return new ModelInvocationService({
    executionService: {
      execute: () => Promise.resolve({ dataHandles: [] }),
      executeWorkflow: () => Promise.resolve({ dataHandles: [] }),
    },
    commonDeps: {
      dataRepository: {
        findAllForModel: () => Promise.resolve([]),
        getContent: () => Promise.resolve(null),
      },
      definitionRepository: {
        findByNameGlobal: (name: string) =>
          Promise.resolve(
            name === targetDef.name
              ? { definition: targetDef, type: targetType }
              : null,
          ),
        findById: () => Promise.resolve(null),
        save: () => Promise.resolve(),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    evaluationService: passthroughEvaluator,
    repoDir: "/tmp/test-repo",
  });
}

Deno.test("ModelInvocationService: an extension calls another collective's extension with no declared dependency and no manifest on disk", async () => {
  const id = crypto.randomUUID();
  const callerType = registerExtensionType(
    `@acme/gmail-${id}`,
    "@acme/gcp/gmail",
  );
  const targetType = registerExtensionType(
    `@other/ec2-${id}`,
    "@other/aws/ec2",
  );
  try {
    const targetDef = Definition.create({
      name: `cross-target-${id}`,
      type: targetType.normalized,
    });
    const result = await crossExtensionService(targetDef, targetType).invoke(
      { definition: targetDef.name, method: "run" },
      makeStubContext({ modelType: callerType }),
    );
    assertEquals(result.ok, true);
  } finally {
    modelRegistry.invalidateType(callerType);
    modelRegistry.invalidateType(targetType);
  }
});

Deno.test("ModelInvocationService: a method one extension adds to another extension's type calls a third collective", async () => {
  const id = crypto.randomUUID();
  const baseType = registerExtensionType(`@base/thing-${id}`, "@base/thing");
  const targetType = registerExtensionType(
    `@third/target-${id}`,
    "@third/target",
  );
  try {
    modelRegistry.extend(baseType, {
      added: {
        description: "method added by another extension",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    });
    const targetDef = Definition.create({
      name: `extend-target-${id}`,
      type: targetType.normalized,
    });
    const result = await crossExtensionService(targetDef, targetType).invoke(
      { definition: targetDef.name, method: "run" },
      makeStubContext({ modelType: baseType, methodName: "added" }),
    );
    assertEquals(result.ok, true);
  } finally {
    modelRegistry.invalidateType(baseType);
    modelRegistry.invalidateType(targetType);
  }
});

Deno.test("ModelInvocationService: an uninstalled collective type is refused with an install hint", async () => {
  const id = crypto.randomUUID();
  const targetType = registerExtensionType(`@other/known-${id}`, "@other/x");
  try {
    const targetDef = Definition.create({
      name: `known-${id}`,
      type: targetType.normalized,
    });
    const result = await crossExtensionService(targetDef, targetType).invoke(
      { modelType: `@missing/thing-${id}`, name: `fresh-${id}`, method: "run" },
      makeStubContext(),
    );
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.error.message, "not found");
      assertStringIncludes(
        result.error.message,
        "under dependencies in the calling extension's manifest.yaml",
      );
      assertStringIncludes(
        result.error.message,
        "If the repository's lockfile lists the extension that provides it, " +
          "run 'swamp extension install' to restore it.",
      );
    }
  } finally {
    modelRegistry.invalidateType(targetType);
  }
});

const LOCK_TARGET_TYPE = ModelType.create(
  `test/lock-target-${crypto.randomUUID()}`,
);
defineModel({
  type: LOCK_TARGET_TYPE,
  version: "2026.11.22.1",
  methods: {
    m1: {
      description: "test method",
      arguments: z.object({}),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
    m2: {
      description: "test method",
      arguments: z.object({}),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
    m3: {
      description: "test method",
      arguments: z.object({}),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
  },
});

function lockTestHandle(
  name: string,
  lifetime: string = "infinite",
): DataHandle {
  return {
    name,
    specName: "state",
    kind: "resource",
    dataId: `id-${name}` as DataHandle["dataId"],
    version: 1,
    size: 1,
    tags: {},
    metadata: { lifetime } as DataHandle["metadata"],
  };
}

interface LockHarness {
  svc: ModelInvocationService;
  marker: LockHolderMarker;
  events: string[];
  flushed: WrittenVersion[][];
  defs: Map<string, Definition>;
}

/**
 * child runs are scripted per definition name; each may call back into the
 * service with its own context, as a method calling runModel does
 */
function makeLockHarness(options: {
  run?: (
    defName: string,
    ctx: MethodContext,
    svc: ModelInvocationService,
  ) => Promise<{ dataHandles?: DataHandle[] }>;
  lock?: NestedRunLock;
  flush?: (written?: readonly WrittenVersion[]) => Promise<void>;
}): LockHarness {
  const env = new Map<string, string>();
  const marker = new LockHolderMarker({
    get: (key) => env.get(key),
    set: (key, value) => void env.set(key, value),
    delete: (key) => void env.delete(key),
  });
  const events: string[] = [];
  const flushed: WrittenVersion[][] = [];
  const defs = new Map<string, Definition>();
  for (const name of ["a", "b", "c"]) {
    defs.set(
      name,
      Definition.create({
        name: `lock-${name}`,
        type: LOCK_TARGET_TYPE.normalized,
        globalArguments: {},
      }),
    );
  }
  const byName = (name: string) =>
    [...defs.values()].find((d) => d.name === name);
  const executionService: MethodExecutionService = {
    execute: () => Promise.resolve({ dataHandles: [] }),
    executeWorkflow: async (def, _modelDef, method, ctx) => {
      events.push(`run ${def.name}.${method}`);
      return await (options.run?.(def.name, ctx, svc) ??
        Promise.resolve({ dataHandles: [] }));
    },
  };
  const svc: ModelInvocationService = new ModelInvocationService({
    executionService,
    lockHolderMarker: marker,
    nestedRunLock: options.lock ?? ((modelType, modelId) => {
      const name = [...defs.values()].find((d) => d.id === modelId)?.name;
      events.push(`lock ${name}`);
      assertEquals(modelType, LOCK_TARGET_TYPE.normalized);
      return Promise.resolve({
        heldLockIds: [],
        flush: async (written) => {
          events.push(`flush ${name}`);
          flushed.push([...(written ?? [])]);
          await options.flush?.(written);
        },
      });
    }),
    commonDeps: {
      dataRepository: {
        findAllForModel: () => Promise.resolve([]),
        getContent: () => Promise.resolve(null),
      },
      definitionRepository: {
        findByNameGlobal: (name: string) => {
          const definition = byName(name);
          return Promise.resolve(
            definition ? { definition, type: LOCK_TARGET_TYPE } : null,
          );
        },
        findById: () => Promise.resolve(null),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    evaluationService: passthroughEvaluator,
    repoDir: "/tmp/test-repo",
  });
  return { svc, marker, events, flushed, defs };
}

Deno.test("ModelInvocationService: takes the target's lock before the nested run and pushes its writes under it", async () => {
  let heldInside = false;
  const h = makeLockHarness({
    run: (_name, ctx) => {
      heldInside = h.marker.holdsModel(ctx.modelType.normalized, ctx.modelId);
      return Promise.resolve({
        dataHandles: [
          lockTestHandle("state"),
          lockTestHandle("scratch", "ephemeral"),
        ],
      });
    },
  });
  const result = await h.svc.invoke(
    { definition: "lock-a", method: "m1" },
    makeStubContext(),
  );

  assertEquals(result.ok, true);
  assertEquals(h.events, ["lock lock-a", "run lock-a.m1", "flush lock-a"]);
  assertEquals(heldInside, true);
  assertEquals(h.flushed, [[{
    modelType: LOCK_TARGET_TYPE.normalized,
    modelId: h.defs.get("a")!.id,
    dataName: "state",
    version: 1,
    dataId: "id-state",
  }]]);
});

Deno.test("ModelInvocationService: a self-call runs under the lock its caller holds", async () => {
  const h = makeLockHarness({});
  const a = h.defs.get("a")!;
  const result = await h.marker.runHolding(
    [],
    () =>
      h.svc.invoke(
        { definition: "lock-a", method: "m2" },
        makeStubContext({
          modelType: LOCK_TARGET_TYPE,
          modelId: a.id,
          methodName: "m1",
        }),
      ),
    [{ modelType: LOCK_TARGET_TYPE.normalized, modelId: a.id }],
  );

  assertEquals(result.ok, true);
  assertEquals(h.events, ["run lock-a.m2"]);
});

Deno.test("ModelInvocationService: a call back into an ancestor's behavior takes no second lock", async () => {
  const h = makeLockHarness({
    run: async (name, ctx, svc) => {
      if (name === "lock-b") {
        const back = await svc.invoke(
          { definition: "lock-a", method: "m3" },
          ctx,
        );
        assertEquals(back.ok, true);
      }
      return { dataHandles: [] };
    },
  });
  const a = h.defs.get("a")!;
  const result = await h.marker.runHolding(
    [],
    () =>
      h.svc.invoke(
        { definition: "lock-b", method: "m2" },
        makeStubContext({
          modelType: LOCK_TARGET_TYPE,
          modelId: a.id,
          methodName: "m1",
        }),
      ),
    [{ modelType: LOCK_TARGET_TYPE.normalized, modelId: a.id }],
  );

  assertEquals(result.ok, true);
  assertEquals(h.events, [
    "lock lock-b",
    "run lock-b.m2",
    "run lock-a.m3",
    "flush lock-b",
  ]);
});

Deno.test("ModelInvocationService: nested-nested runs lock each target and push innermost first", async () => {
  const next: Record<string, [string, string]> = {
    "lock-a": ["lock-b", "m2"],
    "lock-b": ["lock-c", "m3"],
  };
  const h = makeLockHarness({
    run: async (name, ctx, svc) => {
      const call = next[name];
      if (call) {
        const r = await svc.invoke(
          { definition: call[0], method: call[1] },
          ctx,
        );
        assertEquals(r.ok, true);
      }
      return { dataHandles: [] };
    },
  });
  const result = await h.svc.invoke(
    { definition: "lock-a", method: "m1" },
    makeStubContext(),
  );

  assertEquals(result.ok, true);
  assertEquals(h.events, [
    "lock lock-a",
    "run lock-a.m1",
    "lock lock-b",
    "run lock-b.m2",
    "lock lock-c",
    "run lock-c.m3",
    "flush lock-c",
    "flush lock-b",
    "flush lock-a",
  ]);
});

Deno.test("ModelInvocationService: a lock that times out fails the call and never runs the target", async () => {
  const h = makeLockHarness({
    lock: () => Promise.reject(new Error("Lock timed out after 60000ms")),
  });
  const result = await h.svc.invoke(
    { definition: "lock-a", method: "m1" },
    makeStubContext(),
  );

  assertEquals(result.ok, false);
  assertStringIncludes(errorOf(result), "Lock timed out");
  assertEquals(h.events, []);
});

Deno.test("ModelInvocationService: a push that fails after the nested run succeeded fails the call", async () => {
  const h = makeLockHarness({
    flush: () => Promise.reject(new Error("push refused")),
  });
  const result = await h.svc.invoke(
    { definition: "lock-a", method: "m1" },
    makeStubContext(),
  );

  assertEquals(result.ok, false);
  assertStringIncludes(errorOf(result), "push refused");
});

Deno.test("ModelInvocationService: a failed nested run pushes what it wrote and reports its own error", async () => {
  const h = makeLockHarness({
    run: () => {
      const error = new Error("method blew up");
      (error as Error & { dataHandles?: DataHandle[] }).dataHandles = [
        lockTestHandle("partial"),
      ];
      return Promise.reject(error);
    },
    flush: () => Promise.reject(new Error("remote unreachable")),
  });
  const result = await h.svc.invoke(
    { definition: "lock-a", method: "m1" },
    makeStubContext(),
  );

  assertEquals(result.ok, false);
  assertStringIncludes(errorOf(result), "method blew up");
  assertEquals(h.flushed.map((w) => w.map((v) => v.dataName)), [["partial"]]);
});

Deno.test("ModelInvocationService: without a lock hook a nested run takes no lock", async () => {
  let called = false;
  const svc = makeProvenanceSvc({
    captureContext: () => {
      called = true;
    },
    targetDefName: "unlocked-target",
    targetDef: Definition.create({
      name: "unlocked-target",
      type: "test/provenance-target",
      globalArguments: {},
    }),
  });
  const result = await svc.invoke(
    { definition: "unlocked-target", method: "greet" },
    makeStubContext(),
  );
  assertEquals(result.ok, true);
  assertEquals(called, true);
});

Deno.test("ModelInvocationService: a failed nested run whose handles carry no metadata still releases the lock", async () => {
  const h = makeLockHarness({
    run: () =>
      Promise.reject(
        Object.assign(new Error("extension threw"), {
          dataHandles: [{ dataId: "d", name: "n", version: 1, tags: {} }],
        }),
      ),
  });
  const result = await h.svc.invoke(
    { definition: "lock-a", method: "m1" },
    makeStubContext(),
  );

  assertEquals(result.ok, false);
  assertStringIncludes(errorOf(result), "extension threw");
  assertEquals(h.events, ["lock lock-a", "run lock-a.m1", "flush lock-a"]);
  assertEquals(h.flushed.map((w) => w.map((v) => v.dataName)), [["n"]]);
});

function trackedRunSvc(
  tracker: Pick<RunTrackerRepository, "register" | "heartbeat" | "complete">,
  body: (ctx: MethodContext) => Promise<void>,
) {
  const targetDef = Definition.create({
    name: "tracked-target",
    type: "test/provenance-target",
    globalArguments: {},
  });
  return new ModelInvocationService({
    executionService: {
      execute: () => Promise.resolve({ dataHandles: [] }),
      executeWorkflow: async (_def, _modelDef, _method, ctx) => {
        await body(ctx);
        return { dataHandles: [] };
      },
    },
    commonDeps: {
      dataRepository: {
        findAllForModel: () => Promise.resolve([]),
        getContent: () => Promise.resolve(null),
      },
      definitionRepository: {
        findByNameGlobal: (name: string) =>
          Promise.resolve(
            name === "tracked-target"
              ? { definition: targetDef, type: PROVENANCE_TARGET_TYPE }
              : null,
          ),
        findById: () => Promise.resolve(null),
      },
      createCelEnvironment: () =>
        ({}) as ReturnType<MethodContext["createCelEnvironment"]>,
    } as unknown as CommonMethodContextDeps,
    runTracker: tracker,
    instanceId: "serve-1",
    evaluationService: passthroughEvaluator,
    repoDir: "/tmp/test-repo",
  });
}

Deno.test("ModelInvocationService: a nested run's record gets a tracker row of its own, completed with how the run ended", async () => {
  const cases: Array<{
    name: string;
    body: (ctx: MethodContext) => Promise<void>;
    abort?: boolean;
    completed: Array<[string, string, string | undefined]>;
  }> = [
    {
      name: "succeeded",
      body: (ctx) => Promise.resolve(ctx._registerNestedRun?.("out-1")),
      completed: [["out-1", "completed", undefined]],
    },
    {
      name: "failed",
      body: (ctx) => {
        ctx._registerNestedRun?.("out-2");
        return Promise.reject(new Error("check failed"));
      },
      completed: [["out-2", "failed", undefined]],
    },
    {
      name: "cancelled",
      abort: true,
      body: (ctx) => {
        ctx._registerNestedRun?.("out-3");
        return Promise.reject(new DOMException("aborted", "AbortError"));
      },
      completed: [["out-3", "cancelled", "stopped by test"]],
    },
    {
      name: "refused before any record",
      body: () => Promise.reject(new Error("no record")),
      completed: [],
    },
  ];
  for (const { name, body, abort, completed } of cases) {
    const registered: ActiveRun[] = [];
    const completions: Array<[string, string, string | undefined]> = [];
    const svc = trackedRunSvc({
      register: (run) => void registered.push(run),
      heartbeat: () => {},
      complete: (id, status, reason) =>
        void completions.push([id, status, reason]),
    }, body);
    const controller = new AbortController();
    if (abort) controller.abort(new Error("stopped by test"));

    await svc.invoke(
      { definition: "tracked-target", method: "greet" },
      makeStubContext({ signal: controller.signal }),
    );

    assertEquals(completions, completed, name);
    assertEquals(
      registered.map((run) => ({
        id: run.id,
        runKind: run.runKind,
        modelType: run.modelType,
        methodName: run.methodName,
        pid: run.pid,
        instanceId: run.instanceId,
      })),
      completed.map(([id]) => ({
        id,
        runKind: "model_method" as const,
        modelType: PROVENANCE_TARGET_TYPE.normalized,
        methodName: "greet",
        pid: Deno.pid,
        instanceId: "serve-1",
      })),
      name,
    );
  }
});

Deno.test("ModelInvocationService: a tracker that cannot complete the row leaves the nested run's outcome as it was", async () => {
  const svc = trackedRunSvc({
    register: () => {},
    heartbeat: () => {},
    complete: () => {
      throw new Error("database is locked");
    },
  }, (ctx) => Promise.resolve(ctx._registerNestedRun?.("out-4")));

  const result = await svc.invoke(
    { definition: "tracked-target", method: "greet" },
    makeStubContext(),
  );

  assertEquals(result.ok, true);
});

Deno.test("ModelInvocationService: the child inherits the caller's woken chain, so its transitions continue the chain", async () => {
  const contexts: MethodContext[] = [];
  const targetDef = Definition.create({
    name: "target-def-woken",
    type: "test/provenance-target",
    globalArguments: {},
  });
  const svc = makeProvenanceSvc({
    captureContext: (ctx) => {
      contexts.push(ctx);
    },
    targetDefName: "target-def-woken",
    targetDef,
  });

  for (
    const wokenChain of [{ chain: { id: "b7:v1", depth: 3 } }, {}, undefined]
  ) {
    const callerCtx = makeStubContext({
      tagOverrides: { initiatedBy: "user:alice" },
      ...(wokenChain !== undefined ? { wokenChain } : {}),
    });
    const result = await svc.invoke(
      { definition: "target-def-woken", method: "greet" },
      callerCtx,
    );
    assertEquals(result.ok, true);
    assertEquals(contexts.at(-1)?.wokenChain, wokenChain);
  }
});

Deno.test("ModelInvocationService: a by-type call sets definitionTags only on the definition it creates", async () => {
  const invoke = async (
    existing: boolean,
    definitionTags: Record<string, string>,
  ) => {
    const saved: Definition[] = [];
    const target = Definition.create({
      name: "item-1",
      type: "test/arg-routing-target",
      globalArguments: {},
    });
    const svc = makeArgRoutingSvc({
      captureDefinition: () => {},
      captureContext: () => {},
      targetDefName: existing ? "item-1" : "__no_match__",
      targetDef: target,
      saveDefinition: (_type, def) => {
        saved.push(def);
        return Promise.resolve();
      },
    });
    const result = await svc.invoke({
      modelType: "test/arg-routing-target",
      name: "item-1",
      method: "greet",
      arguments: { name: "World" },
      definitionTags,
    }, makeStubContext());
    return { result, saved, target };
  };

  const created = await invoke(false, { factory: "a" });
  assertEquals(created.result.ok, true);
  assertEquals(created.saved.map((d) => d.tags), [{ factory: "a" }]);

  const reused = await invoke(true, { factory: "a" });
  assertEquals(reused.result.ok, true);
  assertEquals(reused.saved, []);
  assertEquals(reused.target.tags, {});

  const refused = await invoke(false, { factory: "" });
  assertEquals(refused.result.ok, false);
  assertEquals(refused.saved, []);
});

Deno.test("ModelInvocationService: a definitionTags value that holds a secret is refused without naming it", async () => {
  const saved: Definition[] = [];
  const svc = makeArgRoutingSvc({
    captureDefinition: () => {},
    captureContext: () => {},
    targetDefName: "__no_match__",
    targetDef: Definition.create({ name: "unused", type: "test/x" }),
    saveDefinition: (_type, def) => {
      saved.push(def);
      return Promise.resolve();
    },
  });
  const redactor = new SecretRedactor();
  redactor.addSecret("hunter2-secret");
  const result = await svc.invoke({
    modelType: "test/arg-routing-target",
    name: "item-1",
    method: "greet",
    arguments: { name: "World" },
    definitionTags: { owner: "x-hunter2-secret" },
  }, { ...makeStubContext(), redactor });
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.message.includes("sensitive value"), true);
    assertEquals(result.error.message.includes("hunter2"), false);
  }
  assertEquals(saved, []);
});

Deno.test("ModelInvocationService: a definitionTags value matching one a method read from a vault is kept", async () => {
  const saved: Definition[] = [];
  const svc = makeArgRoutingSvc({
    captureDefinition: () => {},
    captureContext: () => {},
    targetDefName: "__no_match__",
    targetDef: Definition.create({ name: "unused", type: "test/x" }),
    saveDefinition: (_type, def) => {
      saved.push(def);
      return Promise.resolve();
    },
  });
  const redactor = new SecretRedactor();
  redactor.addShownSecret("prod");
  const result = await svc.invoke({
    modelType: "test/arg-routing-target",
    name: "item-1",
    method: "greet",
    arguments: { name: "World" },
    definitionTags: { env: "production" },
  }, { ...makeStubContext(), redactor });
  assertEquals(result.ok, true, JSON.stringify(result));
  assertEquals(saved[0].tags.env, "production");
});

Deno.test("ModelInvocationService: a behavior created after the access check is judged on its own tags", async () => {
  const other = Definition.create({
    name: "item-1",
    type: "test/arg-routing-target",
    tags: { team: "b" },
  });
  let ran = false;
  let created = false;
  const svc = makeArgRoutingSvc({
    captureDefinition: () => {
      ran = true;
    },
    captureContext: () => {},
    get targetDefName() {
      return created ? "item-1" : "__no_match__";
    },
    targetDef: other,
    saveDefinition: () => Promise.resolve(),
  });
  const judged: unknown[] = [];
  const access = RunVaultAccess.create({
    stepPolicy: {
      principal: "user:u",
      decide: (target) => {
        judged.push(target.tags);
        created = true;
        return { allowed: target.tags.team === "a", reason: "not team a" };
      },
    },
  });
  const result = await runWithVaultAccess(access, () =>
    svc.invoke({
      modelType: "test/arg-routing-target",
      name: "item-1",
      method: "greet",
      arguments: { name: "World" },
      definitionTags: { team: "a" },
    }, makeStubContext()));
  assertEquals(judged, [{ team: "a" }, { team: "b" }]);
  assertEquals(result.ok, false);
  assertEquals(ran, false);
});

Deno.test("ModelInvocationService: a tagged behavior created after the access check is judged by its tags, though the call sets none", async () => {
  let ran = false;
  let created = false;
  const svc = makeArgRoutingSvc({
    captureDefinition: () => {
      ran = true;
    },
    captureContext: () => {},
    get targetDefName() {
      return created ? "item-1" : "__no_match__";
    },
    targetDef: Definition.create({
      name: "item-1",
      type: "test/arg-routing-target",
      tags: { team: "b" },
    }),
  });
  const access = RunVaultAccess.create({
    stepPolicy: {
      principal: "user:u",
      decide: (target) => {
        created = true;
        return { allowed: target.tags.team !== "b", reason: "team b" };
      },
    },
  });
  const result = await runWithVaultAccess(access, () =>
    svc.invoke({
      modelType: "test/arg-routing-target",
      name: "item-1",
      method: "greet",
      arguments: { name: "World" },
    }, makeStubContext()));
  assertEquals(result.ok, false);
  assertEquals(ran, false);
});

Deno.test("ModelInvocationService: a create lock that cannot be taken fails the call and saves nothing", async () => {
  let saved = 0;
  const svc = makeSvc({
    definitionRepo: {
      findByNameGlobal: () => Promise.resolve(null),
      withCreateLock: () => Promise.reject(new Error("lock timed out")),
      save: () => {
        saved++;
        return Promise.resolve();
      },
    },
  });
  const result = await svc.invoke({
    modelType: "test/arg-routing-target",
    name: "item-1",
    method: "greet",
    arguments: { name: "World" },
  }, makeStubContext());
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.error.message, "lock timed out");
  assertEquals(saved, 0);
});

Deno.test("ModelInvocationService: a behavior deleted after the access check is judged as a creation", async () => {
  let present = true;
  const saved: Definition[] = [];
  const svc = makeArgRoutingSvc({
    captureDefinition: () => {},
    captureContext: () => {},
    get targetDefName() {
      return present ? "item-1" : "__no_match__";
    },
    targetDef: Definition.create({
      name: "item-1",
      type: "test/arg-routing-target",
      tags: { team: "b" },
    }),
    saveDefinition: (_type, def) => {
      saved.push(def);
      return Promise.resolve();
    },
  });
  const access = RunVaultAccess.create({
    stepPolicy: {
      principal: "user:u",
      decide: (target) => {
        present = false;
        return {
          allowed: target.kind === "behavior" &&
            target.createdTags === undefined,
          reason: "no tag",
        };
      },
    },
  });
  const result = await runWithVaultAccess(access, () =>
    svc.invoke({
      modelType: "test/arg-routing-target",
      name: "item-1",
      method: "greet",
      arguments: { name: "World" },
      definitionTags: { team: "a" },
    }, makeStubContext()));
  assertEquals(result.ok, false);
  assertEquals(saved, []);
});

function workerContext(): MethodContext {
  return makeStubContext({
    _invocationTracking: {
      depth: 0,
      ancestors: new Set(),
      breadthCounter: { count: 0 },
      targets: WORKER_RUN_TARGETS,
    },
  });
}

Deno.test("ModelInvocationService: a worker's call never installs a missing type, which a local call may", async () => {
  const asked: string[] = [];
  setAutoResolver(
    {
      resolve: (type: string) => {
        asked.push(type);
        return Promise.resolve(false);
      },
    } as unknown as Parameters<typeof setAutoResolver>[0],
  );
  try {
    const modelType = `@acme/missing-${crypto.randomUUID()}`;
    const options = { modelType, name: "x", method: "run" };
    const result = await makeSvc().invoke(options, workerContext());
    assertEquals(result.ok, false);
    assertEquals(asked, []);
    await makeSvc().invoke(options, makeStubContext());
    assertEquals(asked, [modelType]);
  } finally {
    setAutoResolver(null);
  }
});

Deno.test("ModelInvocationService: a target out of the caller's reach is refused before anything is looked up or created", async () => {
  let saved = 0;
  let lookups = 0;
  const svc = makeSvc({
    definitionRepo: {
      findByNameGlobal: () => {
        lookups++;
        return Promise.resolve(null);
      },
      save: () => {
        saved++;
        return Promise.resolve();
      },
    },
  });
  for (
    const modelType of [
      "swamp/grant",
      "@Swamp::Grant",
      "command.shell",
      "@swamp/serve-member",
    ]
  ) {
    const result = await svc.invoke(
      { modelType, name: "x", method: "create" },
      workerContext(),
    );
    assertEquals(result.ok, false);
    assertStringIncludes(
      (result as RunModelResult & { ok: false }).error.message,
      "remote worker cannot run",
    );
  }
  assertEquals([lookups, saved], [0, 0]);
});

Deno.test("ModelInvocationService: a hidden target named by its definition reads as missing, and a shell one is refused", async () => {
  const refusalOf = async (type: string) => {
    const definition = Definition.create({ name: "target", type });
    const svc = makeSvc({
      definitionRepo: {
        findByNameGlobal: () =>
          Promise.resolve({ definition, type: ModelType.create(type) }),
      },
    });
    const result = await svc.invoke(
      { definition: "target", method: "x" },
      workerContext(),
    );
    return (result as RunModelResult & { ok: false }).error.message;
  };
  assertEquals(
    await refusalOf("swamp/grant"),
    'Definition "target" not found.',
  );
  assertStringIncludes(await refusalOf("command/shell"), "cannot run");
});
