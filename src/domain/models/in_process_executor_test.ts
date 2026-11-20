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

import { streamsLongText } from "./long_text_source.ts";
import { stampsContentRef } from "./data_writer.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertStringIncludes,
} from "@std/assert";
import {
  ResourceSizePolicy,
  ResourceTooLargeError,
} from "../data/resource_size_policy.ts";
import {
  asOutputBackpressure,
  type MethodExecutionEvent,
  pendingOutputBackpressure,
} from "./method_events.ts";
import { createExtensionCelEnvironment } from "../../infrastructure/cel/cel_evaluator.ts";
import { escapeLogTemplate } from "../../infrastructure/logging/logger.ts";
import {
  InProcessExecutor,
  wrapLoggerWithOutput,
} from "./in_process_executor.ts";
import type { MethodExecutor } from "./in_process_executor.ts";
import type { ExecutionRequest } from "./execution_envelope.ts";
import { SecretRedactor } from "../secrets/mod.ts";
import { Definition } from "../definitions/definition.ts";
import { ModelType } from "./model_type.ts";
import type {
  DataHandle,
  MethodContext,
  MethodDefinition,
  ModelDefinition,
  RunModelResult,
  WorkflowGateApproveOptions,
  WorkflowGateRejectOptions,
  WorkflowGateResult,
} from "./model.ts";
import type { WorkflowGateService } from "./workflow_gate_service.ts";
import { z } from "zod";
import { markErrorPaths, UserError } from "../errors.ts";
import type { UnifiedDataRepository } from "../data/repositories.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import { type DataId, generateDataId } from "../data/data_id.ts";
import { getLogger } from "@logtape/logtape";
import { InFlightDataWrites } from "../data/in_flight_data_writes.ts";
import type { DataQueryService } from "../data/data_query_service.ts";

const TEST_MODEL_TYPE = ModelType.create("test/in-process-executor");

function createMockDataRepo(): UnifiedDataRepository {
  return {
    findAllGlobal: () => Promise.resolve([]),
    findByName: () => Promise.resolve(null),
    findById: () => Promise.resolve(null),
    listVersions: () => Promise.resolve([]),
    findAllForModel: () => Promise.resolve([]),
    save: () => Promise.resolve({ version: 1 }),
    append: () => Promise.resolve(),
    stream: async function* () {},
    getContent: () => Promise.resolve(null),
    delete: () => Promise.resolve(),
    removeLatestMarker: () => Promise.resolve(),
    nextId: () => generateDataId(),
    getPath: () => "",
    getContentPath: () => "",
    collectGarbage: () =>
      Promise.resolve({ versionsRemoved: 0, bytesReclaimed: 0 }),
    allocateVersion: () =>
      Promise.resolve({
        version: 1,
        contentPath: "/tmp/mock",
        priorVersions: [],
      }),
    finalizeVersion: () =>
      Promise.resolve({ size: 0, checksum: "mock-checksum" }),
    saveDeferred: () =>
      Promise.resolve({
        type: TEST_MODEL_TYPE,
        modelId: "mock",
        dataName: "mock",
        version: 1,
      }),
    finalizeVersionDeferred: () =>
      Promise.resolve({
        receipt: {
          type: TEST_MODEL_TYPE,
          modelId: "mock",
          dataName: "mock",
          version: 1,
        },
        size: 0,
        checksum: "mock-checksum",
      }),
    advanceLatestMarkers: () => Promise.resolve(),
    rollbackVersions: () => Promise.resolve(),
    getLatestVersionSync: () => null,
    findByNameSync: () => null,
    listVersionsSync: () => [],
    getContentSync: () => null,
  } as unknown as UnifiedDataRepository;
}

function createMockHandle(name: string): DataHandle {
  return {
    name,
    specName: name,
    kind: "resource",
    dataId: `mock-${name}` as DataId,
    version: 1,
    size: 10,
    tags: {},
    metadata: {
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: {},
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: "test",
      },
    },
  };
}

const testDefinition = Definition.create({
  name: "test-model",
  type: TEST_MODEL_TYPE.normalized,
});

const testMethod: MethodDefinition = {
  description: "Test method",
  arguments: z.object({}),
  execute: () => Promise.resolve({}),
};

const testModelDef: ModelDefinition = {
  type: TEST_MODEL_TYPE,
  version: "2026.01.01.1",
  globalArguments: z.object({}),
  resources: {
    "output": {
      description: "Test output",
      schema: z.object({ value: z.string() }),
      lifetime: "ephemeral",
      garbageCollection: 10,
    },
  },
  methods: {
    test: testMethod,
  },
};

function createMockContext(): MethodContext {
  return {
    signal: new AbortController().signal,
    repoDir: "/tmp/test-repo",
    modelType: TEST_MODEL_TYPE,
    modelId: testDefinition.id,
    globalArgs: {},
    definition: {
      id: testDefinition.id,
      name: testDefinition.name,
      version: testDefinition.version,
      tags: {},
    },
    methodName: "test",
    dataRepository: createMockDataRepo(),
    definitionRepository: {} as MethodContext["definitionRepository"],
    logger: getLogger(["test"]),
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
    createCelEnvironment: createExtensionCelEnvironment,
  } as MethodContext;
}

function createMockRequest(): ExecutionRequest {
  return {
    protocolVersion: 1,
    modelType: TEST_MODEL_TYPE.normalized,
    modelId: testDefinition.id,
    methodName: "test",
    globalArgs: {},
    methodArgs: {},
    definitionMeta: {
      id: testDefinition.id,
      name: testDefinition.name,
      version: testDefinition.version,
      tags: {},
    },
  };
}

Deno.test("InProcessExecutor: a method's writeResource streams long text, as the writer it tracks does", async () => {
  let streams: boolean | undefined;
  const executor: MethodExecutor = {
    execute: (_def, _method, context) => {
      streams = streamsLongText(context.writeResource);
      return Promise.resolve({});
    },
  };
  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    createMockContext(),
    "test",
  );
  await inProcessExecutor.execute(createMockRequest());
  assertEquals(streams, true);
});

Deno.test("InProcessExecutor: collects writer handles when method returns no dataHandles", async () => {
  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      await context.writeResource!("output", "output", { value: "test" });
      return {};
    },
  };

  const context = createMockContext();

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(result.outputs.length > 0, true);
  assertEquals(result.outputs[0].kind, "persisted");
});

// the executor hands its onEvent to both writers, so a data name portability
// warning reaches the run's output for files as well as resources; on Windows
// these names are refused instead
Deno.test({
  name:
    "InProcessExecutor: both writers emit data name portability warnings to the context",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const executor: MethodExecutor = {
      execute: async (_def, _method, context) => {
        await context.writeResource!("output", "a:b", { value: "test" });
        context.createFileWriter!("blob", "c?d");
        return {};
      },
    };
    const modelDef: ModelDefinition = {
      ...testModelDef,
      files: {
        blob: {
          contentType: "text/plain",
          lifetime: "ephemeral",
          garbageCollection: 10,
        },
      },
    };
    const events: MethodExecutionEvent[] = [];
    const context: MethodContext = {
      ...createMockContext(),
      onEvent: (e: MethodExecutionEvent) => events.push(e),
    };

    const result = await new InProcessExecutor(
      executor,
      testDefinition,
      testMethod,
      modelDef,
      context,
      "test",
    ).execute(createMockRequest());

    assertEquals(result.status, "success");
    const warnings = events.flatMap((e) =>
      e.type === "data_name_portability_warning" ? [e.message] : []
    );
    assertEquals(warnings.length, 2);
    assertStringIncludes(warnings[0], "'a:b'");
    assertStringIncludes(warnings[1], "'c?d'");
  },
});

Deno.test("InProcessExecutor: a method's resource writes apply the repository's resourceSize policy", async () => {
  let refused: unknown;
  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      try {
        await context.writeResource!("output", "output", {
          value: "x".repeat(200),
        });
      } catch (error) {
        refused = error;
      }
      return {};
    },
  };
  const context = createMockContext();
  context.dataRepository.resolveResourceSizePolicy = () =>
    Promise.resolve(
      ResourceSizePolicy.create({ warnBytes: 50, maxBytes: 100 }),
    );

  await new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  ).execute(createMockRequest());

  assertInstanceOf(refused, ResourceTooLargeError);
});

Deno.test("InProcessExecutor: uses explicit dataHandles when method returns them", async () => {
  const explicitHandle = createMockHandle("explicit");

  const executor: MethodExecutor = {
    execute: (_def, _method, _context) => {
      return Promise.resolve({ dataHandles: [explicitHandle] });
    },
  };

  const context = createMockContext();

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(result.outputs.length, 1);
  assertEquals(result.outputs[0].kind, "persisted");
  const output = result.outputs[0];
  if (output.kind === "persisted") {
    assertEquals(output.handle, explicitHandle);
  }
});

Deno.test("InProcessExecutor: returns empty outputs when no writes and no dataHandles", async () => {
  const executor: MethodExecutor = {
    execute: () => {
      return Promise.resolve({});
    },
  };

  const context = createMockContext();

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(result.outputs.length, 0);
});

Deno.test("InProcessExecutor: passes workflowRunId from tagOverrides to readModelData", async () => {
  const WORKFLOW_RUN_ID = "c00c0c00-c00c-4c0c-900c-c00c0c00c00c";
  let capturedContext: MethodContext | null = null;

  const executor: MethodExecutor = {
    execute: (_def, _method, context) => {
      capturedContext = context;
      return Promise.resolve({});
    },
  };

  const context = createMockContext();
  context.tagOverrides = {
    source: "step-output",
    workflow: "test-workflow",
    workflowRunId: WORKFLOW_RUN_ID,
    step: "test-step",
  };
  context.definitionRepository = {
    findByNameGlobal: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    findAllGlobal: () => Promise.resolve([]),
  } as unknown as DefinitionRepository;

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(typeof capturedContext!.readModelData, "function");

  const result = await capturedContext!.readModelData!("nonexistent");
  assertEquals(result, []);
});

Deno.test("InProcessExecutor: passes queryData predicate through without scoping", async () => {
  let capturedPredicate = "";

  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      await context.queryData!("model_name == 'source'", undefined);
      return {};
    },
  };

  const context = createMockContext();
  context.tagOverrides = {
    workflowRunId: "d00d0d00-d00d-4d0d-900d-d00d0d00d00d",
  };
  context.definitionRepository = {
    findByNameGlobal: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    findAllGlobal: () => Promise.resolve([]),
  } as unknown as DefinitionRepository;
  context.queryData = (predicate: string) => {
    capturedPredicate = predicate;
    return Promise.resolve([]);
  };

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(capturedPredicate, "model_name == 'source'");
});

Deno.test("InProcessExecutor: leaves queryData unscoped when no workflowRunId", async () => {
  let capturedPredicate = "";

  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      await context.queryData!("model_name == 'source'", undefined);
      return {};
    },
  };

  const context = createMockContext();
  context.definitionRepository = {
    findByNameGlobal: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    findAllGlobal: () => Promise.resolve([]),
  } as unknown as DefinitionRepository;
  context.queryData = (predicate: string) => {
    capturedPredicate = predicate;
    return Promise.resolve([]);
  };

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(capturedPredicate, "model_name == 'source'");
});

Deno.test("InProcessExecutor: derives queryData from dataQueryService when not set", async () => {
  let capturedPredicate = "";
  let capturedSelect: string | undefined;

  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      await context.queryData!("model_name == 'source'", "attributes.foo");
      return {};
    },
  };

  const context = createMockContext();
  context.definitionRepository = {
    findByNameGlobal: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    findAllGlobal: () => Promise.resolve([]),
  } as unknown as DefinitionRepository;
  context.dataQueryService = {
    query: (predicate: string, opts?: { select?: string }) => {
      capturedPredicate = predicate;
      capturedSelect = opts?.select;
      return Promise.resolve([]);
    },
  } as unknown as DataQueryService;

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(capturedPredicate, "model_name == 'source'");
  assertEquals(capturedSelect, "attributes.foo");
});

Deno.test("InProcessExecutor: derived queryData logs a spec collision once on the method logger and returns the page results", async () => {
  const warned: string[] = [];
  const records = [{ name: "run-1" }, { name: "run-1" }];
  let returned: unknown;

  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      returned = await context.queryData!('name == "run-1"', "name");
      return {};
    },
  };

  const context = createMockContext();
  const baseLogger = context.logger;
  context.logger = new Proxy(baseLogger, {
    get(target, prop, receiver) {
      if (prop === "warn") {
        return (message: string) => {
          warned.push(message);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  context.definitionRepository = {
    findByNameGlobal: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    findAllGlobal: () => Promise.resolve([]),
  } as unknown as DefinitionRepository;
  context.dataQueryService = {
    query: () => Promise.reject(new Error("query should not be called")),
    queryPage: (_predicate: string, opts?: { select?: string }) => {
      assertEquals(opts?.select, "name");
      return Promise.resolve({
        results: records,
        specCollisions: [{
          name: "run-{1}",
          specs: [
            { specName: "host", modelNames: ["b"] },
            { specName: "run", modelNames: ["a"] },
          ],
        }],
      });
    },
  } as unknown as DataQueryService;

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(returned, records);
  assertEquals(warned.length, 1);
  assertStringIncludes(warned[0], '"run-{{1}}" has specs "host"');
  assertStringIncludes(warned[0], 'specName == "host"');
});

Deno.test("InProcessExecutor: explicit queryData wins over dataQueryService derivation", async () => {
  let usedExplicit = false;
  let usedDerived = false;

  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      await context.queryData!("true", undefined);
      return {};
    },
  };

  const context = createMockContext();
  context.definitionRepository = {
    findByNameGlobal: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    findAllGlobal: () => Promise.resolve([]),
  } as unknown as DefinitionRepository;
  context.queryData = () => {
    usedExplicit = true;
    return Promise.resolve([]);
  };
  context.dataQueryService = {
    query: () => {
      usedDerived = true;
      return Promise.resolve([]);
    },
  } as unknown as DataQueryService;

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(usedExplicit, true);
  assertEquals(usedDerived, false);
});

Deno.test("InProcessExecutor: findResource loads attributes and checks the caller's own specs", async () => {
  const calls: { predicate: string; loadAttributes?: boolean }[] = [];
  let result:
    | Awaited<
      ReturnType<NonNullable<MethodContext["findResource"]>>
    >
    | undefined;

  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      result = await context.findResource!({
        modelType: TEST_MODEL_TYPE.normalized,
        spec: "output",
        name: "run-1",
      });
      return {};
    },
  };

  const context = createMockContext();
  context.dataQueryService = {
    query: (predicate: string, opts?: { loadAttributes?: boolean }) => {
      calls.push({ predicate, loadAttributes: opts?.loadAttributes });
      return Promise.resolve([
        {
          modelName: "a",
          modelId: "id-a",
          modelType: TEST_MODEL_TYPE.normalized,
          namespace: "",
          name: "run-1",
          version: 1,
          specName: "output",
          tags: {},
          attributes: { value: 7 },
        },
      ]);
    },
  } as unknown as DataQueryService;

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(calls, [{
    predicate: `modelType == ${
      JSON.stringify(TEST_MODEL_TYPE.normalized)
    } && specName == "output" && name == "run-1" && dataType == "resource" && lifecycle != "deleted"`,
    loadAttributes: true,
  }]);
  assertEquals(result?.records, []);
  assertEquals(result?.invalid.map((r) => r.modelId), ["id-a"]);
});

Deno.test("InProcessExecutor: explicit findResource wins over dataQueryService derivation", async () => {
  let usedDerived = false;
  const stub = () => Promise.resolve({ records: [], invalid: [] });
  let seen: MethodContext["findResource"];

  const executor: MethodExecutor = {
    execute: (_def, _method, context) => {
      seen = context.findResource;
      return Promise.resolve({});
    },
  };

  const context = createMockContext();
  context.findResource = stub;
  context.dataQueryService = {
    query: () => {
      usedDerived = true;
      return Promise.resolve([]);
    },
  } as unknown as DataQueryService;

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(seen, stub);
  assertEquals(usedDerived, false);
});

Deno.test("InProcessExecutor: exposes request traceHeaders on the method context", async () => {
  let captured: MethodContext["traceHeaders"];

  const executor: MethodExecutor = {
    execute: (_definition, _method, context) => {
      captured = context.traceHeaders;
      return Promise.resolve({});
    },
  };

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    createMockContext(),
    "test",
  );

  const request = createMockRequest();
  request.traceHeaders = {
    traceparent: "00-abc123-def456-01",
    tracestate: "vendor=value",
  };

  await inProcessExecutor.execute(request);

  assertEquals(captured, {
    traceparent: "00-abc123-def456-01",
    tracestate: "vendor=value",
  });
});

Deno.test("InProcessExecutor: publishes TRACEPARENT for a lone execution and restores it", async () => {
  let capturedTraceparent: string | undefined;
  const originalTraceparent = Deno.env.get("TRACEPARENT");

  const executor: MethodExecutor = {
    execute: () => {
      capturedTraceparent = Deno.env.get("TRACEPARENT");
      return Promise.resolve({});
    },
  };

  const context = createMockContext();

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  const request = createMockRequest();
  request.traceHeaders = {
    traceparent: "00-abc123-def456-01",
  };

  await inProcessExecutor.execute(request);

  assertEquals(capturedTraceparent, "00-abc123-def456-01");
  assertEquals(Deno.env.get("TRACEPARENT"), originalTraceparent);
});

Deno.test("InProcessExecutor: restores TRACEPARENT env var after execution error", async () => {
  const originalTraceparent = Deno.env.get("TRACEPARENT");

  const executor: MethodExecutor = {
    execute: () => {
      throw new Error("boom");
    },
  };

  const context = createMockContext();

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  const request = createMockRequest();
  request.traceHeaders = {
    traceparent: "00-abc123-def456-01",
  };

  const result = await inProcessExecutor.execute(request);

  assertEquals(result.status, "error");
  assertEquals(Deno.env.get("TRACEPARENT"), originalTraceparent);
});

Deno.test("InProcessExecutor: concurrent executions never see a sibling's TRACEPARENT", async () => {
  const baseline = Deno.env.get("TRACEPARENT");
  const spanA = { traceparent: "00-aaaa-a1a1-01" };
  const spanB = { traceparent: "00-bbbb-b1b1-01" };

  const bStarted = Promise.withResolvers<void>();
  const aFinished = Promise.withResolvers<void>();
  const seen: Record<string, unknown> = {};

  // A starts alone, then waits for B to start; B then waits for A to finish.
  // Each samples the process env and its own context after the await.
  const executorA: MethodExecutor = {
    execute: async (_definition, _method, context) => {
      seen.aEnvAlone = Deno.env.get("TRACEPARENT");
      await bStarted.promise;
      seen.aEnvOverlapped = Deno.env.get("TRACEPARENT");
      seen.aContext = context.traceHeaders;
      return {};
    },
  };
  const executorB: MethodExecutor = {
    execute: async (_definition, _method, context) => {
      seen.bEnvOverlapped = Deno.env.get("TRACEPARENT");
      bStarted.resolve();
      await aFinished.promise;
      seen.bEnvAfterA = Deno.env.get("TRACEPARENT");
      seen.bContext = context.traceHeaders;
      return {};
    },
  };

  const run = (executor: MethodExecutor, traceHeaders: typeof spanA) => {
    const request = createMockRequest();
    request.traceHeaders = traceHeaders;
    return new InProcessExecutor(
      executor,
      testDefinition,
      testMethod,
      testModelDef,
      createMockContext(),
      "test",
    ).execute(request);
  };

  const runA = run(executorA, spanA);
  const runB = run(executorB, spanB);
  await runA;
  aFinished.resolve();
  await runB;

  assertEquals(seen.aEnvAlone, spanA.traceparent);
  // Once B overlaps, the env holds neither span, before or after A exits.
  assertEquals(seen.aEnvOverlapped, baseline);
  assertEquals(seen.bEnvOverlapped, baseline);
  assertEquals(seen.bEnvAfterA, baseline);
  assertEquals(Deno.env.get("TRACEPARENT"), baseline);
  assertEquals(seen.aContext, spanA);
  assertEquals(seen.bContext, spanB);
});

Deno.test("InProcessExecutor: a nested runModel execution hands TRACEPARENT back to its caller", async () => {
  const baseline = Deno.env.get("TRACEPARENT");
  const parentSpan = { traceparent: "00-aaaa-a1a1-01" };
  const childSpan = { traceparent: "00-bbbb-b1b1-01" };
  const seen: Record<string, string | undefined> = {};

  const childExecutor: MethodExecutor = {
    execute: () => {
      seen.child = Deno.env.get("TRACEPARENT");
      return Promise.resolve({});
    },
  };
  const modelInvocationService = {
    invoke: async () => {
      const request = createMockRequest();
      request.traceHeaders = childSpan;
      await new InProcessExecutor(
        childExecutor,
        testDefinition,
        testMethod,
        testModelDef,
        createMockContext(),
        "test",
      ).execute(request);
      return { ok: true as const, resources: [] };
    },
  };
  const parentExecutor: MethodExecutor = {
    execute: async (_definition, _method, context) => {
      seen.parentBefore = Deno.env.get("TRACEPARENT");
      await context.runModel!({ definition: "child", method: "test" });
      seen.parentAfter = Deno.env.get("TRACEPARENT");
      return {};
    },
  };

  const request = createMockRequest();
  request.traceHeaders = parentSpan;
  await new InProcessExecutor(
    parentExecutor,
    testDefinition,
    testMethod,
    testModelDef,
    createMockContext(),
    "test",
    modelInvocationService,
  ).execute(request);

  assertEquals(seen, {
    parentBefore: parentSpan.traceparent,
    child: childSpan.traceparent,
    parentAfter: parentSpan.traceparent,
  });
  assertEquals(Deno.env.get("TRACEPARENT"), baseline);
});

Deno.test("InProcessExecutor: wires deleteResource onto context", async () => {
  let deletedName: string | undefined;
  const mockDataRepo = {
    ...createMockDataRepo(),
    delete: (
      _type: unknown,
      _modelId: string,
      dataName: string,
    ) => {
      deletedName = dataName;
      return Promise.resolve();
    },
  } as unknown as UnifiedDataRepository;

  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      await context.deleteResource!("stale-resource");
      return {};
    },
  };

  const context = {
    ...createMockContext(),
    dataRepository: mockDataRepo,
  };

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(deletedName, "stale-resource");
});

Deno.test("InProcessExecutor: wires readResource paths and iterateResource onto context", async () => {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ phase: "ok", items: [{ id: 1 }, { id: 2 }], big: "x" }),
  );
  const mockDataRepo = {
    ...createMockDataRepo(),
    findByName: () => Promise.resolve(null),
    stream: async function* () {
      for (let i = 0; i < bytes.length; i += 3) yield bytes.slice(i, i + 3);
    },
  } as unknown as UnifiedDataRepository;

  let projected: unknown;
  const iterated: unknown[] = [];
  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      projected = await context.readResource!("state", { paths: ["phase"] });
      for await (const item of context.iterateResource!("state", "items")) {
        iterated.push(item);
      }
      return {};
    },
  };

  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    { ...createMockContext(), dataRepository: mockDataRepo },
    "test",
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(projected, { phase: "ok" });
  assertEquals(iterated, [{ id: 1 }, { id: 2 }]);
});

Deno.test("InProcessExecutor: wires approveWorkflowGate when workflowGateService is provided", async () => {
  let capturedOptions: WorkflowGateApproveOptions | undefined;
  let capturedCallerInfo:
    | { definitionName: string; methodName: string }
    | undefined;

  const mockGateService: WorkflowGateService = {
    approve: (options, callerContext, _signal, _logger) => {
      capturedOptions = options;
      capturedCallerInfo = callerContext;
      return Promise.resolve({
        ok: true as const,
        runId: "run-123",
        workflowName: "test-workflow",
        stepName: "gate-step",
        approved: true,
        decidedBy:
          `model:${callerContext.definitionName}/${callerContext.methodName}`,
      });
    },
    reject: () =>
      Promise.resolve({
        ok: true as const,
        runId: "",
        workflowName: "",
        stepName: "",
        approved: false,
        decidedBy: "",
      }),
  };

  let gateResult: WorkflowGateResult | undefined;
  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      gateResult = await context.approveWorkflowGate!({
        workflowIdOrName: "my-workflow",
        stepName: "approval-gate",
        reason: "webhook approved",
      });
      return {};
    },
  };

  const context = createMockContext();
  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
    undefined,
    mockGateService,
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(capturedOptions?.workflowIdOrName, "my-workflow");
  assertEquals(capturedOptions?.stepName, "approval-gate");
  assertEquals(capturedOptions?.reason, "webhook approved");
  assertEquals(capturedCallerInfo?.definitionName, "test-model");
  assertEquals(capturedCallerInfo?.methodName, "test");
  assertEquals(gateResult?.ok, true);
  if (gateResult?.ok) {
    assertEquals(gateResult.runId, "run-123");
    assertEquals(gateResult.workflowName, "test-workflow");
    assertEquals(gateResult.approved, true);
    assertEquals(gateResult.decidedBy, "model:test-model/test");
  }
});

Deno.test("InProcessExecutor: wires rejectWorkflowGate when workflowGateService is provided", async () => {
  let capturedOptions: WorkflowGateRejectOptions | undefined;

  const mockGateService: WorkflowGateService = {
    approve: () =>
      Promise.resolve({
        ok: true as const,
        runId: "",
        workflowName: "",
        stepName: "",
        approved: true,
        decidedBy: "",
      }),
    reject: (options, callerContext, _signal, _logger) => {
      capturedOptions = options;
      return Promise.resolve({
        ok: true as const,
        runId: "run-456",
        workflowName: "deploy-wf",
        stepName: "prod-gate",
        approved: false,
        decidedBy:
          `model:${callerContext.definitionName}/${callerContext.methodName}`,
      });
    },
  };

  let gateResult: WorkflowGateResult | undefined;
  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      gateResult = await context.rejectWorkflowGate!({
        workflowIdOrName: "deploy-wf",
        stepName: "prod-gate",
        reason: "reviewer rejected",
      });
      return {};
    },
  };

  const context = createMockContext();
  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
    undefined,
    mockGateService,
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(capturedOptions?.workflowIdOrName, "deploy-wf");
  assertEquals(capturedOptions?.stepName, "prod-gate");
  assertEquals(gateResult?.ok, true);
  if (gateResult?.ok) {
    assertEquals(gateResult.approved, false);
    assertEquals(gateResult.decidedBy, "model:test-model/test");
  }
});

Deno.test("InProcessExecutor: does not wire gate methods when no workflowGateService", async () => {
  let hasApprove = false;
  let hasReject = false;

  const executor: MethodExecutor = {
    execute: (_def, _method, context) => {
      hasApprove = context.approveWorkflowGate !== undefined;
      hasReject = context.rejectWorkflowGate !== undefined;
      return Promise.resolve({});
    },
  };

  const context = createMockContext();
  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  );

  await inProcessExecutor.execute(createMockRequest());

  assertEquals(hasApprove, false);
  assertEquals(hasReject, false);
});

Deno.test("wrapLoggerWithOutput: returns logger unchanged when onEvent is undefined", () => {
  const logger = getLogger(["test", "wrap-noop"]);
  const result = wrapLoggerWithOutput(logger, undefined);
  assertEquals(result, logger);
});

Deno.test("wrapLoggerWithOutput: info emits stdout event", () => {
  const logger = getLogger(["test", "wrap-info"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  wrapped.info("hello from info");
  assertEquals(events.length, 1);
  assertEquals(events[0].line, "hello from info");
  assertEquals(events[0].stream, "stdout");
});

Deno.test("wrapLoggerWithOutput: warn emits stderr event", () => {
  const logger = getLogger(["test", "wrap-warn"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  wrapped.warn("hello from warn");
  assertEquals(events.length, 1);
  assertEquals(events[0].line, "hello from warn");
  assertEquals(events[0].stream, "stderr");
});

Deno.test("wrapLoggerWithOutput: warning emits stderr event", () => {
  const logger = getLogger(["test", "wrap-warning"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  wrapped.warning("hello from warning");
  assertEquals(events.length, 1);
  assertEquals(events[0].line, "hello from warning");
  assertEquals(events[0].stream, "stderr");
});

Deno.test("wrapLoggerWithOutput: error emits stderr event", () => {
  const logger = getLogger(["test", "wrap-error"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  wrapped.error("hello from error");
  assertEquals(events.length, 1);
  assertEquals(events[0].line, "hello from error");
  assertEquals(events[0].stream, "stderr");
});

Deno.test("wrapLoggerWithOutput: tagged template interpolation works", () => {
  const logger = getLogger(["test", "wrap-template"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  const count = 42;
  wrapped.info`found ${count} items`;
  assertEquals(events.length, 1);
  assertEquals(events[0].line, "found 42 items");
  assertEquals(events[0].stream, "stdout");
});

// process output is escaped with escapeLogTemplate before it reaches the logger
// ({ -> {{), and the displayed line must undo that
Deno.test("wrapLoggerWithOutput: escaped braces in a plain string render once", () => {
  const logger = getLogger(["test", "wrap-escaped"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  wrapped.warn("/bin/sh: ${{{{ 1 + 'a' }}}}: bad substitution");
  wrapped.info('{{"a": 1}}');
  assertEquals(events.map((e) => e.line), [
    "/bin/sh: ${{ 1 + 'a' }}: bad substitution",
    '{"a": 1}',
  ]);
});

// escapeLogTemplate leaves a line with no opening brace alone, as LogTape does,
// so the displayed line must not halve its braces
Deno.test("wrapLoggerWithOutput: escaped lines round-trip whichever braces they hold", () => {
  const logger = getLogger(["test", "wrap-closing"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  const lines = [
    "}}",
    "      }}",
    "a }} b",
    "7 | +};",
    "} else {",
    "{{",
    "{}}",
  ];
  for (const line of lines) wrapped.info(escapeLogTemplate(line));
  assertEquals(events.map((e) => e.line), lines);
});

Deno.test("wrapLoggerWithOutput: props fill placeholders and escaped braces still render once", () => {
  const logger = getLogger(["test", "wrap-props"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  wrapped.info("{name} wrote {{literal}}", { name: "worker" });
  assertEquals(events[0].line, "worker wrote {literal}");
});

Deno.test("wrapLoggerWithOutput: single braces without props are left as written", () => {
  const logger = getLogger(["test", "wrap-single"]);
  const events: { type: string; line: string; stream: string }[] = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") events.push(e);
  });
  wrapped.info("config {key} unchanged");
  assertEquals(events[0].line, "config {key} unchanged");
});

Deno.test("InProcessExecutor: an error result carries the paths the error marked (swamp-club#2830)", async () => {
  const path = "/srv/Acme Corp/final report";
  const executor: MethodExecutor = {
    execute: () => {
      throw markErrorPaths(new Error(`cannot read ${path}`), [path]);
    },
  };
  const inProcessExecutor = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    createMockContext(),
    "test",
  );

  const result = await inProcessExecutor.execute(createMockRequest());

  assertEquals(result.status, "error");
  assertEquals(result.errorPaths, [path]);
});

function throwingExecutor(error: unknown): MethodExecutor {
  return {
    execute: () => {
      throw error;
    },
  };
}

Deno.test("InProcessExecutor: an error result carries the code of a coded UserError the method threw (swamp-club#3773)", async () => {
  for (
    const method of [testMethod, { ...testMethod, rollbackOnFailure: true }]
  ) {
    const inProcessExecutor = new InProcessExecutor(
      throwingExecutor(new UserError("intentional failure", "auth_failed")),
      testDefinition,
      method,
      testModelDef,
      createMockContext(),
      "test",
    );

    const result = await inProcessExecutor.execute(createMockRequest());

    assertEquals(result.status, "error");
    assertEquals(result.error, "intentional failure");
    assertEquals(result.errorCode, "auth_failed");
  }
});

Deno.test("InProcessExecutor: an error result carries no code for an uncoded UserError, a plain Error or a thrown non-Error", async () => {
  for (
    const thrown of [
      new UserError("intentional failure"),
      Object.assign(new Error("intentional failure"), { code: "auth_failed" }),
      "intentional failure",
    ]
  ) {
    const inProcessExecutor = new InProcessExecutor(
      throwingExecutor(thrown),
      testDefinition,
      testMethod,
      testModelDef,
      createMockContext(),
      "test",
    );

    const result = await inProcessExecutor.execute(createMockRequest());

    assertEquals(result.status, "error");
    assertEquals(result.errorCode, undefined);
  }
});

Deno.test("wrapLoggerWithOutput: the event carries the level the line was logged at (swamp-club#3080)", () => {
  const logger = getLogger(["test", "wrap-level"]);
  const levels: Array<string | undefined> = [];
  const wrapped = wrapLoggerWithOutput(logger, (e) => {
    if (e.type === "output") levels.push(e.level);
  });
  wrapped.info("a");
  wrapped.warn("b");
  wrapped.warning("c");
  wrapped.error("d");
  assertEquals(levels, ["info", "warning", "warning", "error"]);
});

Deno.test("InProcessExecutor: a failed method rolls back the file versions it took a path for and never finalised, and only those (swamp-club#3736)", async () => {
  const rolledBack: unknown[][] = [];
  let allocations = 0;
  const repo = createMockDataRepo();
  const context: MethodContext = {
    ...createMockContext(),
    dataRepository: {
      ...repo,
      allocateVersion: () =>
        Promise.resolve({
          version: ++allocations,
          contentPath: "/tmp/mock",
          priorVersions: [],
        }),
      rollbackVersions: (receipts: unknown[]) => {
        rolledBack.push(receipts);
        return Promise.resolve();
      },
    } as unknown as UnifiedDataRepository,
  };
  const modelDef: ModelDefinition = {
    ...testModelDef,
    files: {
      artifact: {
        contentType: "text/plain",
        lifetime: "ephemeral",
        garbageCollection: 10,
      },
    },
  };
  const executor: MethodExecutor = {
    execute: async (_def, _method, context) => {
      const finished = context.createFileWriter!("artifact", "finished");
      await finished.getFilePath();
      await finished.finalize();
      const unfinished = context.createFileWriter!("artifact", "unfinished");
      await unfinished.getFilePath();
      throw new Error("the method failed after moving a file in");
    },
  };

  const result = await new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    modelDef,
    context,
    "test",
  ).execute(createMockRequest());

  assertEquals(result.status, "error");
  assertEquals(
    rolledBack.map((receipts) =>
      receipts.map((receipt) => {
        const { dataName, version } = receipt as {
          dataName: string;
          version: number;
        };
        return [dataName, version];
      })
    ),
    [[["unfinished", 2]]],
  );
  assertEquals(result.outputs.length, 1);
});

Deno.test("wrapLoggerWithOutput: masks the redactor's secrets in the output event line for every logging form", () => {
  const secret = `s3cr3t-${crypto.randomUUID()}`;
  const redactor = new SecretRedactor();
  redactor.addSecret(secret);
  const lines: string[] = [];
  const wrapped = wrapLoggerWithOutput(
    getLogger(["test", "wrap-redact"]),
    (e) => {
      if (e.type === "output") lines.push(e.line);
    },
    redactor,
  );
  wrapped.info(`plain ${secret}`);
  wrapped.info`tagged ${secret}`;
  wrapped.warn("props {value}", { value: secret });
  assertEquals(lines, ["plain ***", "tagged ***", "props ***"]);
});

Deno.test("wrapLoggerWithOutput: leaves the line as written without a redactor or with an empty one", () => {
  const lines: string[] = [];
  const onEvent = (e: MethodExecutionEvent) => {
    if (e.type === "output") lines.push(e.line);
  };
  const logger = getLogger(["test", "wrap-redact-none"]);
  wrapLoggerWithOutput(logger, onEvent).info("no redactor");
  wrapLoggerWithOutput(logger, onEvent, new SecretRedactor()).info("empty");
  assertEquals(lines, ["no redactor", "empty"]);
});

Deno.test("InProcessExecutor: a line the method logs reaches onEvent with the context redactor's secrets masked", async () => {
  const secret = `s3cr3t-${crypto.randomUUID()}`;
  const redactor = new SecretRedactor();
  redactor.addSecret(secret);
  const executor: MethodExecutor = {
    execute: (_def, _method, context) => {
      context.logger.info(`token is ${secret}`);
      return Promise.resolve({});
    },
  };
  const lines: string[] = [];
  const context: MethodContext = {
    ...createMockContext(),
    redactor,
    onEvent: (e: MethodExecutionEvent) => {
      if (e.type === "output") lines.push(e.line);
    },
  };

  const result = await new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    context,
    "test",
  ).execute(createMockRequest());

  assertEquals(result.status, "success");
  assertEquals(lines, ["token is ***"]);
});

Deno.test("InProcessExecutor: a resource or file write counts as started on the run's tracker until its save settles", async () => {
  const saving = Promise.withResolvers<void>();
  const context = createMockContext();
  const dataWrites = new InFlightDataWrites();
  context.inFlightDataWrites = dataWrites;
  const repo = context.dataRepository as unknown as Record<string, unknown>;
  repo.save = async () => {
    await saving.promise;
    return { version: 1 };
  };
  const sizes: number[] = [];
  const executor: MethodExecutor = {
    execute: async (_def, _method, ctx) => {
      const resource = ctx.writeResource!("output", "output", {
        value: "test",
      });
      const file = ctx.createFileWriter!("blob", "report").writeText("hi");
      sizes.push(dataWrites.size);
      saving.resolve();
      await Promise.all([resource, file]);
      return {};
    },
  };
  const modelDef: ModelDefinition = {
    ...testModelDef,
    files: {
      blob: {
        description: "Test file",
        contentType: "text/plain",
        lifetime: "ephemeral",
        garbageCollection: 10,
      },
    },
  };

  const result = await new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    modelDef,
    context,
    "test",
  ).execute(createMockRequest());

  assertEquals(result.status, "success", result.error);
  assertEquals(sizes[0], 2);
  assertEquals(await dataWrites.settle(1_000), 0);
});

Deno.test("wrapLoggerWithOutput: holds the backpressure an output event's delivery returns, and nothing else (swamp-club#5158)", () => {
  const logger = getLogger(["test", "wrap-backpressure"]);
  assertEquals(pendingOutputBackpressure(logger), undefined);
  const tagged = asOutputBackpressure(Promise.resolve())!;
  const deliveries: unknown[] = [undefined, tagged, Promise.resolve()];
  const wrapped = wrapLoggerWithOutput(
    logger,
    (() => deliveries.shift()) as (event: MethodExecutionEvent) => void,
  );
  wrapped.info("first");
  assertEquals(pendingOutputBackpressure(wrapped), undefined);
  wrapped.info("second");
  assertEquals(pendingOutputBackpressure(wrapped), tagged);
  wrapped.info("third, an untagged promise");
  assertEquals(pendingOutputBackpressure(wrapped), tagged);
});

Deno.test("InProcessExecutor: a method's file writer keeps the content reference stamp through the in-flight tracking", async () => {
  let stamps: boolean | undefined;
  const executor: MethodExecutor = {
    execute: (_def, _method, context) => {
      stamps = stampsContentRef(context.createFileWriter!("blob", "out"));
      return Promise.resolve({});
    },
  };
  const modelDef: ModelDefinition = {
    ...testModelDef,
    files: {
      blob: {
        contentType: "text/plain",
        lifetime: "ephemeral",
        garbageCollection: 10,
      },
    },
  };
  await new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    modelDef,
    createMockContext(),
    "test",
  ).execute(createMockRequest());
  assertEquals(stamps, true);
});

Deno.test("InProcessExecutor: a caller ends only after the runModel calls it did not await, including one they start", async () => {
  const events: string[] = [];
  let releaseFirst!: () => void;
  let bodyReturned!: () => void;
  const returned = new Promise<void>((resolve) => bodyReturned = resolve);
  let calls = 0;
  const modelInvocationService = {
    invoke: (): Promise<RunModelResult> => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => {
            events.push("first settled");
            resolve({ ok: true, resources: [] });
          };
        });
      }
      events.push("second settled");
      return Promise.reject(new Error("second failed"));
    },
  };
  const executor: MethodExecutor = {
    execute: (_definition, _method, context) => {
      void context.runModel!({ definition: "child", method: "test" }).then(
        () => {
          void context.runModel!({ definition: "child", method: "test" });
        },
      );
      events.push("body returned");
      bodyReturned();
      return Promise.resolve({});
    },
  };

  const executed = new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    createMockContext(),
    "test",
    modelInvocationService,
  ).execute(createMockRequest()).then((result) => {
    events.push("executed");
    return result;
  });
  await returned;
  // the mocks do no I/O, so an executor that did not wait ends within these turns
  for (let turn = 0; turn < 200; turn++) await Promise.resolve();
  events.push("released");
  releaseFirst();

  assertEquals((await executed).status, "success");
  assertEquals(events, [
    "body returned",
    "released",
    "first settled",
    "second settled",
    "executed",
  ]);
});

Deno.test("InProcessExecutor: a runModel call made after the caller ended is refused", async () => {
  let invoked = 0;
  let runModel: MethodContext["runModel"];
  const executor: MethodExecutor = {
    execute: (_definition, _method, context) => {
      runModel = context.runModel;
      return Promise.resolve({});
    },
  };

  await new InProcessExecutor(
    executor,
    testDefinition,
    testMethod,
    testModelDef,
    createMockContext(),
    "test",
    {
      invoke: () => {
        invoked++;
        return Promise.resolve({ ok: true as const, resources: [] });
      },
    },
  ).execute(createMockRequest());
  const late = await runModel!({ definition: "child", method: "test" });

  assertEquals(late.ok, false);
  assertEquals(invoked, 0);
});
