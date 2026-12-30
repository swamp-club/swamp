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

import { ServeUnreachableError } from "../../infrastructure/datastore_v3/serve_upstream_errors.ts";
import { SecretRefusedError } from "../../domain/expressions/errors.ts";
import { SENSITIVE_FORMAT_VERSION } from "../../domain/secrets/persisted_sensitive_form.ts";
import type { WrittenVersion } from "../../domain/datastore/datastore_sync_service.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  messageFor,
  wordedText,
  wordedUserError,
} from "../../domain/behavior_wording.ts";
import { UserError } from "../../domain/errors.ts";
import {
  methodExecutionFailed,
  modelMethodRun,
  type ModelMethodRunDeps,
  type ModelMethodRunEvent,
  type ModelMethodRunInput,
  modelNotFound,
  noEvaluatedDefinition,
  unknownMethod,
  unknownModelType,
} from "./run.ts";
import { createLibSwampContext } from "../context.ts";
import {
  currentRunProgress,
  runProgressSnapshots,
} from "../../domain/remote/run_progress.ts";
import { collect } from "../testing.ts";
import { withDiagnosticArea } from "../../domain/diagnostics/diagnostic_phase.ts";
import {
  diagnosticPhases,
  findSpan,
  isChildOf,
  withObservedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import { z } from "zod";
import type { RunSensitiveValues } from "../../domain/secrets/run_sensitive_values.ts";
import { ProvenanceMap } from "../../domain/expressions/provenance_map.ts";
import { VaultSecretBag } from "../../domain/vaults/vault_secret_bag.ts";
import { SecretBagRegistry } from "../../domain/vaults/secret_bag_registry.ts";
import { SecretLoader } from "../../domain/vaults/secret_loader.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import type { DataQueryService } from "../../domain/data/data_query_service.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import { EventBus } from "../../domain/events/event_bus.ts";
import type { ModelUpdated } from "../../domain/events/types.ts";
import type { DataHandle } from "../../domain/models/model.ts";
import { generateDataId } from "../../domain/data/data_id.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  contentRefTags,
} from "../../domain/data/log_content_ref.ts";
import { withRemoteOutputs } from "../../domain/remote/remote_dispatch.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";
import type { ActiveRun } from "../../domain/models/active_run.ts";
import type { RunTrackerRepository } from "../../domain/models/run_tracker_repository.ts";
import { literalOccurrence } from "../../domain/expressions/cel_grammar.ts";
import type { ModelOutput } from "../../domain/models/model_output.ts";
import type { UnitOfWork } from "../../domain/datastore/unit_of_work.ts";
import { typedStagers } from "../../infrastructure/persistence/unit_of_work_binding.ts";
import { errorPaths, markErrorPaths } from "../../domain/errors.ts";

await initializeLogging({});

const TEST_MODEL_TYPE = ModelType.create("test/model");

function createTestDefinition(
  name: string,
  methodName: string,
): Definition {
  return Definition.create({
    name,
    methods: {
      [methodName]: {
        arguments: { key: "value" },
      },
    },
  });
}

function createTestModelDef(methodName: string): ModelDefinition {
  return {
    type: TEST_MODEL_TYPE,
    version: "1.0.0",
    methods: {
      [methodName]: {
        description: "Test method",
        arguments: z.object({
          key: z.string().optional(),
        }),
        execute: (_args, _ctx) => {
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  };
}

// deno-lint-ignore no-explicit-any
function createFakeOutputRepo(): any {
  return {
    save: () => Promise.resolve(),
    findById: () => Promise.resolve(null),
    findByDefinitionId: () => Promise.resolve([]),
    findByMethodName: () => Promise.resolve([]),
    findAll: () => Promise.resolve([]),
  };
}

function createFakeDataRepo(gcResult?: {
  versionsRemoved: number;
  bytesReclaimed: number;
  // deno-lint-ignore no-explicit-any
}): any {
  return {
    nextId: () => crypto.randomUUID(),
    getPath: (
      _type: ModelType,
      _modelId: string,
      dataName: string,
      version: number,
    ) => `/data/${dataName}/v${version}`,
    getContent: () => Promise.resolve(null),
    findAllForModel: () => Promise.resolve([]),
    save: () => Promise.resolve({ version: 1 }),
    collectGarbage: () =>
      Promise.resolve(
        gcResult ?? { versionsRemoved: 0, bytesReclaimed: 0 },
      ),
  };
}

// deno-lint-ignore no-explicit-any
function createFakeDefinitionRepo(): any {
  return {
    findByNameGlobal: () => Promise.resolve(null),
    findById: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    isAutoDefinition: () => Promise.resolve(true),
  };
}

// deno-lint-ignore no-explicit-any
function createFakeEvaluationService(): any {
  return {
    hasDefinitionExpressions: () => false,
    buildRuntimeContext: (_def: Definition, inputs?: Record<string, unknown>) =>
      Promise.resolve({ model: {}, env: {}, inputs }),
    evaluateDefinition: (def: Definition) =>
      Promise.resolve({
        definition: def,
        type: TEST_MODEL_TYPE,
        hadExpressions: false,
      }),
    resolveRuntimeExpressionsInDefinition: (def: Definition) =>
      Promise.resolve({
        definition: def,
        secretBag: new VaultSecretBag(new SecretBagRegistry()),
        provenance: ProvenanceMap.authored(),
      }),
    resolveRuntimeExpressionsInData: (data: unknown) => Promise.resolve(data),
    // The fake execution service delivers nothing, so nothing is loaded.
    secretLoader: () =>
      new SecretLoader(() => Promise.resolve(new VaultService())),
  };
}

async function validatedArguments(
  options?: { onArgumentsValidated?: () => Promise<void> },
): Promise<void> {
  await options?.onArgumentsValidated?.();
}

// deno-lint-ignore no-explicit-any
function createFakeExecutionService(): any {
  return {
    executeWorkflow: async (
      _definition: unknown,
      _modelDef: unknown,
      _methodName: string,
      _context: unknown,
      options?: { onArgumentsValidated?: () => Promise<void> },
    ) => {
      await validatedArguments(options);
      return { dataHandles: [] };
    },
  };
}

// deno-lint-ignore no-explicit-any
function createFakeVaultService(): any {
  return {};
}

// deno-lint-ignore no-explicit-any
function createFakeRedactor(): any {
  return { maskSentinelsOf: () => {} };
}

function createTestDeps(
  definition: Definition | null,
  modelDef: ModelDefinition | undefined,
): ModelMethodRunDeps {
  return {
    repoDir: "/tmp/test",
    lookupDefinition: (_idOrName) =>
      Promise.resolve(
        definition ? { definition, type: TEST_MODEL_TYPE } : null,
      ),
    getModelDef: (_type) => modelDef,
    createEvaluationService: () => createFakeEvaluationService(),
    loadEvaluatedDefinition: () => Promise.resolve(null),
    saveEvaluatedDefinition: () => Promise.resolve(),
    createExecutionService: () => createFakeExecutionService(),
    createVaultService: () => Promise.resolve(createFakeVaultService()),
    dataRepo: createFakeDataRepo(),
    definitionRepo: createFakeDefinitionRepo(),
    outputRepo: createFakeOutputRepo(),
    dataQueryService: {
      query: () => Promise.resolve([]),
    } as unknown as DataQueryService,
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor: createFakeRedactor(),
        cleanup: () => {},
      }),
  };
}

function createTestInput(
  modelIdOrName: string,
  methodName: string,
): ModelMethodRunInput {
  return {
    modelIdOrName,
    methodName,
    inputs: {},
    lastEvaluated: false,
  };
}

Deno.test("modelMethodRun yields validating_inputs and resolving_model prefix events", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
  );

  assertEquals(events[0].kind, "validating_inputs");
  assertEquals(events[1].kind, "resolving_model");
  if (events[1].kind === "resolving_model") {
    assertEquals(events[1].modelIdOrName, "test-model");
  }
});

Deno.test("modelMethodRun yields error for missing model", async () => {
  const deps = createTestDeps(null, undefined);
  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, createTestInput("nonexistent", "run")),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "model_not_found");
  }
});

Deno.test("modelMethodRun: a name that now resolves to another definition than the one locked is refused before anything runs", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);
  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      ...createTestInput("test-model", "run"),
      lockedDefinitionId: "a-definition-removed-since",
    }),
  );
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "definition_changed_under_lock");
  }
  assertEquals(events.some((event) => event.kind === "executing"), false);

  const locked = await collect(
    modelMethodRun(ctx, deps, {
      ...createTestInput("test-model", "run"),
      lockedDefinitionId: definition.id,
    }),
  );
  assertEquals(locked.at(-1)?.kind, "completed");
});

Deno.test("modelMethodRun: a behavior named whose create the datastore refused for good does not run (swamp-club#6615)", async () => {
  const definition = createTestDefinition("test-model", "run");
  const deps = createTestDeps(definition, createTestModelDef("run"));
  let executed = false;
  deps.createExecutionService = () => {
    executed = true;
    return createFakeExecutionService();
  };
  deps.definitionRepo.runRefusal = (id) =>
    id === definition.id ? new UserError("refused for good") : undefined;
  await assertRejects(
    () =>
      collect(
        modelMethodRun(
          createLibSwampContext(),
          deps,
          createTestInput("test-model", "run"),
        ),
      ),
    UserError,
    "refused for good",
  );
  assertEquals(executed, false);
});

Deno.test("modelMethodRun yields error for unknown model type", async () => {
  const definition = createTestDefinition("test-model", "run");
  const deps = createTestDeps(definition, undefined);
  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "unknown_model_type");
  }
});

Deno.test("modelMethodRun yields error for unknown method", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);
  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "nonexistent")),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "unknown_method");
  }
});

Deno.test("modelMethodRun yields error for missing evaluated definition with --last-evaluated", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);
  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      ...createTestInput("test-model", "run"),
      lastEvaluated: true,
    }),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "no_evaluated_definition");
  }
});

Deno.test("modelMethodRun happy path yields model_resolved, evaluating, executing, completed", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);
  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds.includes("validating_inputs"), true);
  assertEquals(kinds.includes("resolving_model"), true);
  assertEquals(kinds.includes("model_resolved"), true);
  assertEquals(kinds.includes("evaluating_expressions"), true);
  assertEquals(kinds.includes("executing"), true);
  assertEquals(kinds.includes("completed"), true);

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.run.modelName, "test-model");
    assertEquals(completed.run.methodName, "run");
    assertEquals(completed.run.status, "succeeded");
    assertEquals(completed.run.modelType, "test/model");
  }
});

Deno.test("modelMethodRun: a given outputId becomes the run's output id", async () => {
  const outputId = crypto.randomUUID();
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      createTestDeps(
        createTestDefinition("test-model", "run"),
        createTestModelDef("run"),
      ),
      { ...createTestInput("test-model", "run"), outputId },
    ),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.run.outputId, outputId);
  }
});

Deno.test("modelMethodRun: blocked execution and finalization remain visible until stream cleanup", async () => {
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const deps = createTestDeps(
    createTestDefinition("test-model", "run"),
    createTestModelDef("run"),
  );
  deps.createExecutionService = () => ({
    ...createFakeExecutionService(),
    executeWorkflow: async () => {
      const progress = currentRunProgress();
      assertEquals(progress?.identity.scope, "method");
      entered.resolve(progress!.identity.runId);
      await release.promise;
      return { dataHandles: [] };
    },
  });
  const stream = modelMethodRun(
    createLibSwampContext(),
    deps,
    createTestInput("test-model", "run"),
  );
  const completed = (async () => {
    for await (const event of stream) {
      if (event.kind === "completed") {
        assertEquals(
          runProgressSnapshots(event.run.outputId)[0].phase,
          "finalizing",
        );
        break;
      }
    }
  })();
  let runId: string | undefined;
  try {
    runId = await entered.promise;
    assertEquals(currentRunProgress(), undefined);
    const snapshot = runProgressSnapshots(runId)[0];
    assertEquals(snapshot.phase, "executing");
    assertEquals(snapshot.model, "test-model");
    assertEquals(snapshot.method, "run");
  } finally {
    release.resolve();
    await completed;
  }
  assertEquals(runProgressSnapshots(runId), []);
});

for (const fails of [false, true]) {
  Deno.test(`modelMethodRun: ${fails ? "failed" : "successful"} output persistence is visible while blocked`, async () => {
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const deps = createTestDeps(
      createTestDefinition("test-model", "run"),
      createTestModelDef("run"),
    );
    if (fails) {
      deps.createExecutionService = () =>
        createFailingExecutionService(new Error("method failed"));
    }
    deps.outputRepo.save = async () => {
      entered.resolve(currentRunProgress()!.identity.runId);
      await release.promise;
    };
    const execution = collect(
      modelMethodRun(
        createLibSwampContext(),
        deps,
        createTestInput("test-model", "run"),
      ),
    );
    let runId: string | undefined;
    try {
      runId = await Promise.race([
        entered.promise,
        execution.then(() => {
          throw new Error("run ended before persistence");
        }),
      ]);
      assertEquals(runProgressSnapshots(runId)[0].phase, "persisting");
      assertEquals(currentRunProgress(), undefined);
    } finally {
      release.resolve();
      await execution;
    }
    assertEquals(runProgressSnapshots(runId), []);
  });
}

function createRecordingTracker(registrations: ActiveRun[]) {
  return {
    register: (run: ActiveRun) => {
      registrations.push(run);
    },
    heartbeat: () => {},
    complete: () => {},
  } as unknown as RunTrackerRepository;
}

Deno.test("modelMethodRun: registers its tracker row with the serve instance running it (swamp-club#2914)", async () => {
  const registrations: ActiveRun[] = [];
  const deps = {
    ...createTestDeps(
      createTestDefinition("test-model", "run"),
      createTestModelDef("run"),
    ),
    runTracker: createRecordingTracker(registrations),
  };
  await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      instanceId: "serve-instance",
    }),
  );

  assertEquals(registrations.map((r) => r.instanceId), ["serve-instance"]);
});

Deno.test("modelMethodRun: registers its tracker row with no instance id outside serve", async () => {
  const registrations: ActiveRun[] = [];
  const deps = {
    ...createTestDeps(
      createTestDefinition("test-model", "run"),
      createTestModelDef("run"),
    ),
    runTracker: createRecordingTracker(registrations),
  };
  await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("test-model", "run"),
    ),
  );

  assertEquals(registrations.map((r) => r.instanceId), [undefined]);
});

// deno-lint-ignore no-explicit-any
function createFailingExecutionService(error: Error): any {
  return { executeWorkflow: () => Promise.reject(error) };
}

Deno.test("modelMethodRun yields error on execution failure", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () =>
      createFailingExecutionService(new Error("execution boom")),
    outputRepo: createFakeOutputRepo(),
  };
  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "method_execution_failed");
  }
});

Deno.test("modelMethodRun: the failed method summary lists data the method wrote before failing", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const error = new Error("execution boom") as Error & {
    dataHandles?: DataHandle[];
  };
  error.dataHandles = [
    {
      dataId: generateDataId(),
      name: "partial-state",
      specName: "state",
      kind: "resource" as const,
      version: 1,
      size: 42,
      tags: {},
      metadata: { contentType: "application/json" },
    } as DataHandle,
  ];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () => createFailingExecutionService(error),
    outputRepo: createFakeOutputRepo(),
  };
  const events = await collect<ModelMethodRunEvent>(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("test-model", "run"),
    ),
  );

  const summary = events.find((e) =>
    e.kind === "report_completed" && e.reportName === "@swamp/method-summary"
  );
  if (summary?.kind !== "report_completed") {
    throw new Error("expected a completed method-summary report");
  }
  assertStringIncludes(summary.markdown, "partial-state");
  assertEquals(summary.markdown.includes("No data output."), false);
  assertEquals(events[events.length - 1].kind, "error");
});

function methodSummaryProvenance(
  events: ModelMethodRunEvent[],
): Record<string, unknown> {
  const summary = events.find((e) =>
    e.kind === "report_completed" && e.reportName === "@swamp/method-summary"
  );
  if (summary?.kind !== "report_completed") {
    throw new Error("expected a completed method-summary report");
  }
  return summary.json.provenance as Record<string, unknown>;
}

Deno.test("modelMethodRun: the method summary carries the run's provenance on success and failure (swamp-club#3722)", async () => {
  const modelDef = createTestModelDef("run");
  const input = {
    ...createTestInput("test-model", "run"),
    initiatedBy: "user:alice",
  };

  const succeeded = await collect<ModelMethodRunEvent>(
    modelMethodRun(
      createLibSwampContext(),
      createTestDeps(createTestDefinition("test-model", "run"), modelDef),
      input,
    ),
  );
  const failed = await collect<ModelMethodRunEvent>(
    modelMethodRun(
      createLibSwampContext(),
      {
        ...createTestDeps(createTestDefinition("test-model", "run"), modelDef),
        createExecutionService: () =>
          createFailingExecutionService(new Error("execution boom")),
      },
      input,
    ),
  );

  for (const events of [succeeded, failed]) {
    const provenance = methodSummaryProvenance(events);
    assertEquals(provenance.triggeredBy, "manual");
    assertEquals(provenance.initiatedBy, "user:alice");
    assertEquals(provenance.modelVersion, "1.0.0");
    assertEquals(typeof provenance.definitionHash, "string");
  }
  assertEquals(failed.at(-1)?.kind, "error");
});

Deno.test("modelMethodRun: an edited definition changes the method summary's definition hash (swamp-club#3722)", async () => {
  const modelDef = createTestModelDef("run");
  const before = createTestDefinition("test-model", "run");
  const after = Definition.create({
    name: "test-model",
    methods: { run: { arguments: { key: "edited" } } },
  });

  const hashes: unknown[] = [];
  for (const definition of [before, after]) {
    const events = await collect<ModelMethodRunEvent>(
      modelMethodRun(
        createLibSwampContext(),
        createTestDeps(definition, modelDef),
        createTestInput("test-model", "run"),
      ),
    );
    hashes.push(methodSummaryProvenance(events).definitionHash);
  }

  assertEquals(hashes[0], await before.computeHash());
  assertEquals(hashes[1], await after.computeHash());
  assertEquals(hashes[0] === hashes[1], false);
});

Deno.test("modelMethodRun: a different --input leaves the method summary's definition hash unchanged (swamp-club#3722)", async () => {
  const modelDef = createTestModelDef("run");
  const stored = createTestDefinition("test-model", "run").toData();
  const storedHash = await Definition.fromData(stored).computeHash();

  const hashes: unknown[] = [];
  for (const value of ["first", "second"]) {
    const events = await collect<ModelMethodRunEvent>(
      modelMethodRun(
        createLibSwampContext(),
        createTestDeps(Definition.fromData(stored), modelDef),
        { ...createTestInput("test-model", "run"), inputs: { key: value } },
      ),
    );
    hashes.push(methodSummaryProvenance(events).definitionHash);
  }

  assertEquals(hashes, [storedHash, storedHash]);
});

Deno.test("modelMethodRun marks output cancelled on abort", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const controller = new AbortController();
  const savedOutputs: { status: string }[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () =>
      createFailingExecutionService(
        new DOMException("The operation was aborted.", "AbortError"),
      ),
    outputRepo: {
      ...createFakeOutputRepo(),
      save: (_type: unknown, _method: unknown, output: unknown) => {
        savedOutputs.push({
          status: (output as { status: string }).status,
        });
        return Promise.resolve();
      },
    } as ReturnType<typeof createFakeOutputRepo>,
  };

  controller.abort();
  const ctx = createLibSwampContext({ signal: controller.signal });
  const events = await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
  );

  const errorEvents = events.filter((e) => e.kind === "error");
  assertEquals(errorEvents.length, 0);
  const cancelledEvents = events.filter((e) => e.kind === "cancelled");
  assertEquals(cancelledEvents.length, 1);
  assertEquals(events.at(-1)?.kind, "cancelled");
  assertEquals(events.some((e) => e.kind === "completed"), false);
  const cancelledSaves = savedOutputs.filter((o) => o.status === "cancelled");
  assertEquals(cancelledSaves.length > 0, true);
});

Deno.test("modelMethodRun: a cancelled run commits its v3 unit and yields the same stream on both layouts (swamp-club#3299)", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () =>
      createFailingExecutionService(
        new DOMException("The operation was aborted.", "AbortError"),
      ),
  };
  const ends: string[] = [];
  const unit = (typed: boolean): UnitOfWork => {
    const uow: UnitOfWork = {
      stage: () => Promise.resolve(),
      commit: () => {
        ends.push(`${typed ? "v3" : "legacy"} commit`);
        return Promise.resolve();
      },
      abandon: () => {
        ends.push(`${typed ? "v3" : "legacy"} abandon`);
        return Promise.resolve();
      },
      staged: () => [],
    };
    if (typed) typedStagers.register(uow, () => Promise.resolve());
    return uow;
  };

  const kinds: string[][] = [];
  for (const typed of [true, false]) {
    const controller = new AbortController();
    controller.abort();
    const ctx = createLibSwampContext({
      signal: controller.signal,
      openUnitOfWork: () => unit(typed),
    });
    const events = await collect(
      modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
    );
    kinds.push(events.map((e) => e.kind));
  }

  assertEquals(ends, ["v3 commit", "legacy abandon"]);
  assertEquals(kinds[0], kinds[1]);
  assertEquals(kinds[0].at(-1), "cancelled");
  assertEquals(kinds[0].includes("error"), false);
});

async function cancelledRunRecords(
  controller: AbortController,
): Promise<{ message: string | undefined; reason: string | undefined }> {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const messages: (string | undefined)[] = [];
  const reasons: (string | undefined)[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () =>
      createFailingExecutionService(
        new Error("process exited with signal SIGTERM"),
      ),
    outputRepo: {
      ...createFakeOutputRepo(),
      save: (_type: unknown, _method: unknown, output: unknown) => {
        const saved = output as ModelOutput;
        if (saved.status === "cancelled") messages.push(saved.error?.message);
        return Promise.resolve();
      },
    } as ReturnType<typeof createFakeOutputRepo>,
    runTracker: {
      register: () => {},
      heartbeat: () => {},
      complete: (_runId: string, _status: string, reason?: string) => {
        reasons.push(reason);
      },
    } as unknown as RunTrackerRepository,
  };

  await collect(
    modelMethodRun(
      createLibSwampContext({ signal: controller.signal }),
      deps,
      createTestInput("test-model", "run"),
    ),
  );

  assertEquals(messages.length, 1);
  assertEquals(reasons.length, 1);
  return { message: messages[0], reason: reasons[0] };
}

Deno.test("modelMethodRun: a plain abort records aborted and leaves the tracker row's reason unset (swamp-club#2922)", async () => {
  const controller = new AbortController();
  controller.abort();

  assertEquals(await cancelledRunRecords(controller), {
    message: "aborted",
    reason: undefined,
  });
});

Deno.test("modelMethodRun: a timeout records the run cancelled as timed out (swamp-club#2922)", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("Signal timed out.", "TimeoutError"));

  assertEquals(await cancelledRunRecords(controller), {
    message: "timed out",
    reason: "timed out",
  });
});

Deno.test("modelMethodRun: a cancel with a reason records that reason (swamp-club#2922)", async () => {
  const controller = new AbortController();
  controller.abort(new Error("No longer needed"));

  assertEquals(await cancelledRunRecords(controller), {
    message: "No longer needed",
    reason: "No longer needed",
  });
});

Deno.test("modelMethodRun: a timed-out run yields a cancelled event naming the timeout (swamp-club#3317)", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const controller = new AbortController();
  controller.abort(new DOMException("Signal timed out.", "TimeoutError"));
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () =>
      createFailingExecutionService(controller.signal.reason),
  };

  const events = await collect(
    modelMethodRun(
      createLibSwampContext({ signal: controller.signal }),
      deps,
      createTestInput("test-model", "run"),
    ),
  );

  const last = events.at(-1);
  assertEquals(last?.kind, "cancelled");
  if (last?.kind === "cancelled") {
    assertEquals(last.reason, "timed out");
    assertEquals(last.run.status, "cancelled");
    assertEquals(last.run.modelName, "test-model");
    assertEquals(last.run.methodName, "run");
    assertEquals(last.run.dataArtifacts, []);
  }
});

Deno.test("modelNotFound returns correct error", () => {
  const error = modelNotFound("my-model");
  assertEquals(error.code, "model_not_found");
  assertEquals(error.message, "Behavior not found: my-model");
  assertEquals(messageFor(error, "model"), "Model not found: my-model");
});

Deno.test("unknownModelType returns correct error", () => {
  const error = unknownModelType("bad/type");
  assertEquals(error.code, "unknown_model_type");
  assertEquals(error.message, "Unknown behavior type: bad/type");
  assertEquals(messageFor(error, "model"), "Unknown model type: bad/type");
});

Deno.test("unknownMethod returns correct error", () => {
  const error = unknownMethod("bad", "test/model", "run, create");
  assertEquals(error.code, "unknown_method");
  assertEquals(
    error.message,
    "Unknown method 'bad' for type 'test/model'. Available methods: run, create",
  );
});

Deno.test("noEvaluatedDefinition returns correct error", () => {
  const error = noEvaluatedDefinition("my-model");
  assertEquals(error.code, "no_evaluated_definition");
  assertEquals(
    error.message.includes("my-model"),
    true,
  );
});

Deno.test("methodExecutionFailed wraps error", () => {
  const error = methodExecutionFailed(new Error("boom"));
  assertEquals(error.code, "method_execution_failed");
  assertEquals(error.message, "boom");
  assertEquals(error.cause?.message, "boom");
});

Deno.test("modelMethodRun: rejects unknown override input key with validation_failed error", async () => {
  const definition = Definition.create({
    name: "test-model",
    methods: { run: { arguments: {} } },
  });
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      ...createTestInput("test-model", "run"),
      inputs: { typoKey: "oops" },
    }),
  );

  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent?.kind, "error");
  if (errorEvent?.kind === "error") {
    assertEquals(errorEvent.error.code, "validation_failed");
    assertEquals(errorEvent.error.message.includes("typoKey"), true);
  }
});

Deno.test("modelMethodRun: accepts known override input key", async () => {
  const definition = Definition.create({
    name: "test-model",
    methods: { run: { arguments: {} } },
  });
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      ...createTestInput("test-model", "run"),
      inputs: { key: "hello" },
    }),
  );

  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent, undefined);
  const completedEvent = events.find((e) => e.kind === "completed");
  assertEquals(completedEvent?.kind, "completed");
});

Deno.test("modelMethodRun: rejects prototype-chain key like 'constructor'", async () => {
  const definition = Definition.create({
    name: "test-model",
    methods: { run: { arguments: {} } },
  });
  const modelDef = createTestModelDef("run");
  const deps = createTestDeps(definition, modelDef);

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      ...createTestInput("test-model", "run"),
      inputs: { constructor: "oops" },
    }),
  );

  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent?.kind, "error");
  if (errorEvent?.kind === "error") {
    assertEquals(errorEvent.error.code, "validation_failed");
    assertEquals(errorEvent.error.message.includes("constructor"), true);
  }
});

Deno.test("modelMethodRun: rejects unknown key when method arguments use .refine()", async () => {
  const definition = Definition.create({
    name: "refined-model",
    methods: { run: { arguments: {} } },
  });
  const modelDef: ModelDefinition = {
    type: TEST_MODEL_TYPE,
    version: "1.0.0",
    methods: {
      run: {
        description: "Test method with refined arguments",
        arguments: z.object({ key: z.string().optional() }).refine(
          (v) => v.key !== "forbidden",
          { message: "key cannot be 'forbidden'" },
        ),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  const deps = createTestDeps(definition, modelDef);

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      ...createTestInput("refined-model", "run"),
      inputs: { typoKey: "oops" },
    }),
  );

  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent?.kind, "error");
  if (errorEvent?.kind === "error") {
    assertEquals(errorEvent.error.code, "validation_failed");
    assertEquals(errorEvent.error.message.includes("typoKey"), true);
  }
});

Deno.test("modelMethodRun: registers sensitive string-array method arg values with the redactor", async () => {
  const secretValue = "SUPER_SECRET_TOKEN_XYZ";
  const redactor = new SecretRedactor();

  const modelDef: ModelDefinition = {
    type: TEST_MODEL_TYPE,
    version: "1.0.0",
    methods: {
      run: {
        description: "Test method with sensitive array arg",
        arguments: z.object({
          command: z.array(z.string()).meta({ sensitive: true }),
          name: z.string().optional(),
        }),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };

  const definition = Definition.create({
    name: "sensitive-arg-model",
    methods: {
      run: {
        arguments: { command: ["sh", "-c", secretValue], name: "test-step" },
      },
    },
  });

  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor,
        cleanup: () => {},
      }),
  };

  const ctx = createLibSwampContext();
  await collect(
    modelMethodRun(ctx, deps, createTestInput("sensitive-arg-model", "run")),
  );

  // Long token must be scrubbed; short elements "sh" and "-c" fall below the 3-char threshold
  assertEquals(redactor.redact(secretValue), "***");
  assertEquals(redactor.redact("not-a-secret"), "not-a-secret");
});

Deno.test("modelMethodRun: registers sensitive string method arg values with the redactor", async () => {
  const secretValue = "s3cr3t-api-key-abc123";
  const redactor = new SecretRedactor();

  const modelDef: ModelDefinition = {
    type: TEST_MODEL_TYPE,
    version: "1.0.0",
    methods: {
      run: {
        description: "Test method with sensitive string arg",
        arguments: z.object({
          apiKey: z.string().meta({ sensitive: true }),
          region: z.string().optional(),
        }),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };

  const definition = Definition.create({
    name: "sensitive-string-model",
    methods: {
      run: {
        arguments: { apiKey: secretValue, region: "us-east-1" },
      },
    },
  });

  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor,
        cleanup: () => {},
      }),
  };

  const ctx = createLibSwampContext();
  await collect(
    modelMethodRun(ctx, deps, createTestInput("sensitive-string-model", "run")),
  );

  assertEquals(redactor.redact(secretValue), "***");
  assertEquals(redactor.redact("us-east-1"), "us-east-1");
});

Deno.test("modelMethodRun: the completed run masks literal sensitive argument values (swamp-club#3555)", async () => {
  const vaultRef = "${{ vault.get('rv', 'K') }}";
  const modelDef: ModelDefinition = {
    type: TEST_MODEL_TYPE,
    version: "1.0.0",
    globalArguments: z.object({
      gtoken: z.string().meta({ sensitive: true }).optional(),
      vtoken: z.string().meta({ sensitive: true }).optional(),
      region: z.string().optional(),
    }),
    methods: {
      run: {
        description: "Takes a sensitive argument",
        arguments: z.object({
          secret: z.string().meta({ sensitive: true }),
          name: z.string().optional(),
        }),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  const definition = Definition.create({
    name: "sensitive-display-model",
    globalArguments: {
      gtoken: "${{ inputs.tok }}",
      vtoken: vaultRef,
      region: "us-east-1",
    },
    methods: { run: { arguments: {} } },
  });
  const evaluationService = createFakeEvaluationService();
  evaluationService.hasDefinitionExpressions = () => true;
  // The expression pass resolves the inputs reference to plaintext and
  // leaves the vault reference for the runtime pass.
  evaluationService.evaluateDefinition = (def: Definition) => {
    const evaluated = Definition.fromData(def.toData());
    evaluated.setGlobalArgument("gtoken", "GLOBAL-CANARY");
    return Promise.resolve({
      definition: evaluated,
      type: TEST_MODEL_TYPE,
      hadExpressions: true,
    });
  };
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createEvaluationService: () => evaluationService,
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor: new SecretRedactor(),
        cleanup: () => {},
      }),
  };

  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("sensitive-display-model", "run"),
      inputs: { secret: "METHOD-CANARY", name: "visible" },
    }),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.run.methodArguments, {
      secret: "***",
      name: "visible",
    });
    assertEquals(completed.run.globalArguments, {
      gtoken: "***",
      vtoken: vaultRef,
      region: "us-east-1",
    });
  }
});

Deno.test("modelMethodRun: refuses a stored definition holding a literal sensitive global argument (swamp-club#3555)", async () => {
  let executed = false;
  const modelDef: ModelDefinition = {
    type: TEST_MODEL_TYPE,
    version: "1.0.0",
    globalArguments: z.object({
      gtoken: z.string().meta({ sensitive: true }).optional(),
    }),
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: (_args, _ctx) => {
          executed = true;
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  };
  const definition = Definition.create({
    name: "literal-global-model",
    globalArguments: { gtoken: "GLOBAL-CANARY" },
    methods: { run: { arguments: {} } },
  });

  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      createTestDeps(definition, modelDef),
      createTestInput("literal-global-model", "run"),
    ),
  );

  const error = events.find((e) => e.kind === "error");
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertEquals(error.error.code, "validation_failed");
    assertStringIncludes(error.error.message, "'gtoken'");
    assertEquals(error.error.message.includes("GLOBAL-CANARY"), false);
  }
  assertEquals(events.some((e) => e.kind === "executing"), false);
  assertEquals(executed, false);
});

Deno.test("modelMethodRun: refuses a literal an upgrade moves into a sensitive global argument (swamp-club#3555)", async () => {
  let executed = false;
  const modelDef: ModelDefinition = {
    type: TEST_MODEL_TYPE,
    version: "2026.02.01.1",
    globalArguments: z.object({
      apiKey: z.string().meta({ sensitive: true }).optional(),
    }),
    upgrades: [{
      toVersion: "2026.02.01.1",
      description: "Rename token to apiKey",
      upgradeAttributes: (old: Record<string, unknown>) => {
        const { token, ...rest } = old;
        return { ...rest, apiKey: token };
      },
    }],
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: (_args, _ctx) => {
          executed = true;
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  };
  const definition = Definition.create({
    name: "stale-token-model",
    typeVersion: "2026.01.01.1",
    globalArguments: { token: "GLOBAL-CANARY" },
    methods: { run: { arguments: {} } },
  });

  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      createTestDeps(definition, modelDef),
      createTestInput("stale-token-model", "run"),
    ),
  );

  const error = events.find((e) => e.kind === "error");
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertEquals(error.error.code, "validation_failed");
    assertStringIncludes(error.error.message, "'apiKey'");
    assertEquals(error.error.message.includes("GLOBAL-CANARY"), false);
  }
  assertEquals(events.some((e) => e.kind === "completed"), false);
  assertEquals(executed, false);
});

Deno.test("modelMethodRun: direct execution resolves @-prefixed type from registry", async () => {
  const nsType = ModelType.create("@myorg/custom-model");
  const modelDef: ModelDefinition = {
    type: nsType,
    version: "2026.01.01.1",
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };

  const deps: ModelMethodRunDeps = {
    ...createTestDeps(null, undefined),
    getModelDef: (type) => {
      const key = typeof type === "string"
        ? ModelType.create(type).normalized
        : type.normalized;
      if (key === nsType.normalized) return modelDef;
      return undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: async (_type, _def) => {},
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      modelIdOrName: "my-instance",
      methodName: "run",
      inputs: {},
      lastEvaluated: false,
      typeArg: "@myorg/custom-model",
      definitionName: "my-instance",
    }),
  );

  const autoCreated = events.find((e) => e.kind === "auto_created");
  assertEquals(autoCreated !== undefined, true);
  if (autoCreated && autoCreated.kind === "auto_created") {
    assertEquals(autoCreated.modelType, "@myorg/custom-model");
  }
});

Deno.test("modelMethodRun: direct execution uses canonical type when getModelDef resolves @-prefixed internal type", async () => {
  // getModelDef("@swamp/grant") resolves because resolveModelType strips @ for
  // internal types, but the canonical type is swamp/grant; data must be stored
  // under it for findAllForType to find it
  const canonicalType = ModelType.create("swamp/grant");
  const modelDef: ModelDefinition = {
    type: canonicalType,
    version: "2026.06.17.1",
    methods: {
      create: {
        description: "Create a grant",
        arguments: z.object({}),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };

  const deps: ModelMethodRunDeps = {
    ...createTestDeps(null, undefined),
    getModelDef: (type) => {
      const key = typeof type === "string"
        ? ModelType.create(type).normalized
        : type.normalized;
      if (key === "@swamp/grant" || key === "swamp/grant") return modelDef;
      return undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: async (_type, _def) => {},
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      modelIdOrName: "@swamp/grant",
      methodName: "create",
      inputs: {},
      lastEvaluated: false,
      typeArg: "@swamp/grant",
      definitionName: "grant-abc123",
    }),
  );

  const autoCreated = events.find((e) => e.kind === "auto_created");
  assertEquals(autoCreated !== undefined, true);
  if (autoCreated && autoCreated.kind === "auto_created") {
    assertEquals(autoCreated.modelType, "swamp/grant");
  }
});

Deno.test("modelMethodRun: direct execution strips @ fallback for repo-local types", async () => {
  const localType = ModelType.create("sandbox/coder-server");
  const modelDef: ModelDefinition = {
    type: localType,
    version: "2026.01.01.1",
    methods: {
      status: {
        description: "Check status",
        arguments: z.object({}),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };

  const deps: ModelMethodRunDeps = {
    ...createTestDeps(null, undefined),
    getModelDef: (type) => {
      const key = typeof type === "string"
        ? ModelType.create(type).normalized
        : type.normalized;
      if (key === localType.normalized) return modelDef;
      return undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: async (_type, _def) => {},
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };

  const ctx = createLibSwampContext();
  const events = await collect(
    modelMethodRun(ctx, deps, {
      modelIdOrName: "my-server",
      methodName: "status",
      inputs: {},
      lastEvaluated: false,
      typeArg: "@sandbox/coder-server",
      definitionName: "my-server",
    }),
  );

  const autoCreated = events.find((e) => e.kind === "auto_created");
  assertEquals(autoCreated !== undefined, true);
  if (autoCreated && autoCreated.kind === "auto_created") {
    assertEquals(autoCreated.modelType, "sandbox/coder-server");
  }
});

Deno.test("modelMethodRun: yields auto_gc_completed when autoGc is true and versions are removed", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps = {
    ...createTestDeps(definition, modelDef),
    dataRepo: createFakeDataRepo({ versionsRemoved: 8, bytesReclaimed: 2048 }),
  };

  const events = await collect<ModelMethodRunEvent>(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      autoGc: true,
    }),
  );

  const gcEvent = events.find((e) => e.kind === "auto_gc_completed");
  assertEquals(gcEvent !== undefined, true);
  if (gcEvent && gcEvent.kind === "auto_gc_completed") {
    assertEquals(gcEvent.versionsDeleted, 8);
    assertEquals(gcEvent.bytesReclaimed, 2048);
  }
});

Deno.test("modelMethodRun: does not yield auto_gc_completed when autoGc is false", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const deps = {
    ...createTestDeps(definition, modelDef),
    dataRepo: createFakeDataRepo({ versionsRemoved: 8, bytesReclaimed: 2048 }),
  };

  const events = await collect<ModelMethodRunEvent>(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      autoGc: false,
    }),
  );

  const gcEvent = events.find((e) => e.kind === "auto_gc_completed");
  assertEquals(gcEvent, undefined);
});

Deno.test("modelMethodRun: publishes ModelUpdated when method writes data and eventBus is provided", async () => {
  const definition = createTestDefinition("test-model", "run");
  const dataHandle = {
    dataId: generateDataId(),
    name: "grant-main",
    specName: "grant",
    kind: "resource" as const,
    version: 1,
    size: 42,
    tags: {},
    metadata: { contentType: "application/json" },
  } as DataHandle;
  const modelDef = createTestModelDef("run");

  const eventBus = new EventBus();
  const published: ModelUpdated[] = [];
  eventBus.subscribe<ModelUpdated>("ModelUpdated", (event) => {
    published.push(event);
  });

  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () =>
      ({
        executeWorkflow: () => Promise.resolve({ dataHandles: [dataHandle] }),
        // deno-lint-ignore no-explicit-any
      }) as any,
    eventBus,
  };

  const ctx = createLibSwampContext();
  await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
  );

  assertEquals(published.length, 1);
  assertEquals(published[0].modelType, "test/model");
  assertEquals(published[0].modelName, "test-model");
  assertEquals(published[0].dataVersions, [{ name: "grant-main", version: 1 }]);
});

Deno.test("modelMethodRun: does not publish ModelUpdated when method writes no data", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");

  const eventBus = new EventBus();
  const published: ModelUpdated[] = [];
  eventBus.subscribe<ModelUpdated>("ModelUpdated", (event) => {
    published.push(event);
  });

  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    eventBus,
  };

  const ctx = createLibSwampContext();
  await collect(
    modelMethodRun(ctx, deps, createTestInput("test-model", "run")),
  );

  assertEquals(published.length, 0);
});

const FAILED_RAW = "${{ data.latest('producer', 'log').nope }}";

function createFailingEvaluationDeps(
  definition: Definition,
  executed: string[],
): ModelMethodRunDeps {
  return {
    ...createTestDeps(definition, createTestModelDef("run")),
    createEvaluationService: () => ({
      ...createFakeEvaluationService(),
      hasDefinitionExpressions: () => true,
      evaluateDefinition: (def: Definition) =>
        Promise.resolve({
          definition: def,
          type: TEST_MODEL_TYPE,
          hadExpressions: true,
          authoredExpressions: new Set([FAILED_RAW]),
          failedExpressions: new Map([
            [FAILED_RAW, new Error("Invalid expression: No such key: nope")],
          ]),
        }),
    }),
    createExecutionService: () =>
      ({
        executeWorkflow: async (
          _def: Definition,
          _modelDef: unknown,
          name: string,
          _context: unknown,
          options?: { onArgumentsValidated?: () => Promise<void> },
        ) => {
          await validatedArguments(options);
          executed.push(name);
          return { dataHandles: [] };
        },
        // deno-lint-ignore no-explicit-any
      }) as any,
  };
}

Deno.test("modelMethodRun: fails with the CEL error when the method's own argument failed to evaluate (swamp-club#2397)", async () => {
  const definition = Definition.create({
    name: "consumer",
    methods: { run: { arguments: { key: `cat ${FAILED_RAW}` } } },
  });
  const executed: string[] = [];
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      createFailingEvaluationDeps(definition, executed),
      createTestInput("consumer", "run"),
    ),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "validation_failed");
    assertStringIncludes(
      last.error.message,
      "Expression in methods.run.arguments.key could not be evaluated",
    );
    assertStringIncludes(last.error.message, "No such key: nope");
    assertEquals(last.error.details, {
      path: "methods.run.arguments.key",
      expression: FAILED_RAW,
    });
  }
  assertEquals(executed, []);
});

Deno.test("modelMethodRun: a run that fails the argument check does not replace the saved evaluation", async () => {
  const definition = Definition.create({
    name: "consumer",
    methods: { run: { arguments: { key: `cat ${FAILED_RAW}` } } },
  });
  const saved: Definition[] = [];
  const deps: ModelMethodRunDeps = {
    ...createFailingEvaluationDeps(definition, []),
    saveEvaluatedDefinition: (_type, def) => {
      saved.push(def);
      return Promise.resolve();
    },
  };
  await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("consumer", "run"),
    ),
  );
  assertEquals(saved, []);

  await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      { ...createTestInput("consumer", "run"), inputs: { key: "overridden" } },
    ),
  );
  assertEquals(saved.length, 1);
  assertEquals(saved[0].getMethodArguments("run"), {
    key: `cat ${FAILED_RAW}`,
  });
});

Deno.test("modelMethodRun: a failed expression in another method's arguments does not stop this method", async () => {
  const definition = Definition.create({
    name: "two-methods",
    methods: {
      run: { arguments: { key: "value" } },
      update: { arguments: { key: FAILED_RAW } },
    },
  });
  const executed: string[] = [];
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      createFailingEvaluationDeps(definition, executed),
      createTestInput("two-methods", "run"),
    ),
  );

  assertEquals(events.some((e) => e.kind === "error"), false);
  assertEquals(executed, ["run"]);
});

Deno.test("modelMethodRun: the runtime pass is scoped to the invoked method", async () => {
  const definition = createTestDefinition("scoped-model", "run");
  let seenMethod: string | undefined;
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, createTestModelDef("run")),
    createEvaluationService: () => ({
      ...createFakeEvaluationService(),
      resolveRuntimeExpressionsInDefinition: (
        def: Definition,
        _redactor: unknown,
        _ctx: unknown,
        _authored: unknown,
        options?: { methodName?: string },
      ) => {
        seenMethod = options?.methodName;
        return Promise.resolve({
          definition: def,
          secretBag: new VaultSecretBag(new SecretBagRegistry()),
          provenance: ProvenanceMap.authored(),
        });
      },
    }),
  };

  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("scoped-model", "run"),
    ),
  );

  assertEquals(events.some((e) => e.kind === "error"), false);
  assertEquals(seenMethod, "run");
});

Deno.test("modelMethodRun: an --input override replacing the failed argument lets the method run", async () => {
  const definition = Definition.create({
    name: "consumer",
    methods: { run: { arguments: { key: `cat ${FAILED_RAW}` } } },
  });
  const executed: string[] = [];
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      createFailingEvaluationDeps(definition, executed),
      { ...createTestInput("consumer", "run"), inputs: { key: "overridden" } },
    ),
  );

  assertEquals(events.some((e) => e.kind === "error"), false);
  assertEquals(executed, ["run"]);
});

Deno.test("modelMethodRun: a definition input given under a :json key is refused with the command-line hint", async () => {
  const definition = Definition.create({
    name: "json-key-model",
    inputs: {
      type: "object",
      properties: { config: { type: "object" } },
    },
    methods: { run: { arguments: { key: "value" } } },
  });
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      createTestDeps(definition, createTestModelDef("run")),
      {
        ...createTestInput("json-key-model", "run"),
        inputs: { "config:json": '{"port":8080}' },
      },
    ),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "input_validation_failed");
    assertStringIncludes(last.error.message, "config:json is not an input");
    assertStringIncludes(last.error.message, "give config its value directly");
  }
});

Deno.test("modelMethodRun: schema-declared inputs contribute authored expressions to the runtime pass", async () => {
  const definition = Definition.create({
    name: "schema-input-model",
    inputs: {
      type: "object",
      properties: { value: { type: "string" } },
    },
    methods: {
      run: { arguments: { key: "${{ inputs.value }}" } },
    },
  });

  let seenAuthored: ReadonlySet<string> | "unrestricted" | undefined;
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, createTestModelDef("run")),
    createEvaluationService: () => ({
      ...createFakeEvaluationService(),
      resolveRuntimeExpressionsInDefinition: (
        def: Definition,
        _redactor: unknown,
        _ctx: unknown,
        authored: ReadonlySet<string> | "unrestricted",
      ) => {
        seenAuthored = authored;
        return Promise.resolve({
          definition: def,
          secretBag: new VaultSecretBag(new SecretBagRegistry()),
          provenance: ProvenanceMap.authored(),
        });
      },
    }),
  };

  await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("schema-input-model", "run"),
      inputs: { value: "${{ env.HOME }}" },
    }),
  );

  assertEquals(
    seenAuthored !== "unrestricted" && seenAuthored?.has("${{ env.HOME }}"),
    true,
  );
});

Deno.test("modelMethodRun: byId resolves through lookupDefinitionById, never the name-first lookup", async () => {
  const byIdDefinition = createTestDefinition("by-id-model", "run");
  const id = byIdDefinition.id;
  const calls: string[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(
      createTestDefinition("name-first-decoy", "run"),
      createTestModelDef("run"),
    ),
    lookupDefinition: (idOrName) => {
      calls.push(`name:${idOrName}`);
      return Promise.reject(new Error("name-first lookup must not be used"));
    },
    lookupDefinitionById: (lookupId) => {
      calls.push(`id:${lookupId}`);
      return Promise.resolve({
        definition: byIdDefinition,
        type: TEST_MODEL_TYPE,
      });
    },
  };

  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput(id, "run"),
      byId: true,
    }),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.run.modelName, "by-id-model");
    assertEquals(completed.run.status, "succeeded");
  }
  assertEquals(calls, [`id:${id}`]);
});

Deno.test("modelMethodRun: byId without lookupDefinitionById fails instead of falling back to name lookup", async () => {
  let nameLookups = 0;
  const base = createTestDeps(
    createTestDefinition("test-model", "run"),
    createTestModelDef("run"),
  );
  const deps: ModelMethodRunDeps = {
    ...base,
    lookupDefinition: (idOrName) => {
      nameLookups++;
      return base.lookupDefinition(idOrName);
    },
  };

  await assertRejects(
    () =>
      collect(
        modelMethodRun(createLibSwampContext(), deps, {
          ...createTestInput(crypto.randomUUID(), "run"),
          byId: true,
        }),
      ),
    Error,
    "none is wired",
  );
  assertEquals(nameLookups, 0);
});

Deno.test("modelMethodRun: --last-evaluated refuses a cache written before sensitive values were kept off disk (swamp-club#2171)", async () => {
  const definition = createTestDefinition("test-model", "run");
  const deps = {
    ...createTestDeps(definition, createTestModelDef("run")),
    loadEvaluatedDefinition: () =>
      Promise.resolve({
        definition,
        authoredExpressions: new Set(["${{ data.latest('db', 'creds') }}"]),
      }),
  };
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      lastEvaluated: true,
    }),
  );
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "evaluated_cache_may_hold_secrets");
    assertStringIncludes(last.error.message, "without --last-evaluated");
  }
});

Deno.test("modelMethodRun: --last-evaluated refuses a cache written in a newer sensitive-value format before anything runs, since its values may be in a form this swamp does not recognise (swamp-club#3681)", async () => {
  const definition = createTestDefinition("test-model", "run");
  const deps = {
    ...createTestDeps(definition, createTestModelDef("run")),
    loadEvaluatedDefinition: () =>
      Promise.resolve({
        definition,
        authoredExpressions: new Set<string>(),
        sensitiveFormat: SENSITIVE_FORMAT_VERSION + 1,
      }),
  };
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      lastEvaluated: true,
    }),
  );
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "evaluated_cache_format_newer");
    assertStringIncludes(last.error.message, "newer swamp");
    assertStringIncludes(last.error.message, "without --last-evaluated");
  }
  assertEquals(
    events.some((event) =>
      event.kind === "completed" || event.kind === "executing"
    ),
    false,
  );
});

Deno.test("modelMethodRun: --last-evaluated restores cached references into the executed copy as sentinels (swamp-club#2171)", async () => {
  const secret = "Pl41n-s3cret";
  const cached = Definition.create({
    name: "test-model",
    methods: {
      run: {
        arguments: { key: "echo ${{ vault.get('prod', 'api-token') }}" },
      },
    },
  });
  let executed: Definition | undefined;
  let executedBag: VaultSecretBag | undefined;
  let reported: Record<string, unknown> | undefined;
  const evaluationService = createFakeEvaluationService();
  evaluationService.resolveRuntimeExpressionsInDefinition = (
    def: Definition,
    _redactor: unknown,
    _context: unknown,
    _authored: unknown,
    options: { secretBag: VaultSecretBag },
  ) => {
    executed = def;
    executedBag = options.secretBag;
    return Promise.resolve({
      definition: def,
      secretBag: options.secretBag,
      provenance: ProvenanceMap.authored(),
    });
  };
  const deps = {
    ...createTestDeps(
      createTestDefinition("test-model", "run"),
      createTestModelDef("run"),
    ),
    createEvaluationService: () => evaluationService,
    createVaultService: () =>
      Promise.resolve(
        { get: () => Promise.resolve(secret) } as unknown as Awaited<
          ReturnType<ModelMethodRunDeps["createVaultService"]>
        >,
      ),
    loadEvaluatedDefinition: () =>
      Promise.resolve({
        definition: cached,
        authoredExpressions: new Set<string>(),
        sensitiveFormat: SENSITIVE_FORMAT_VERSION,
        writtenReferences: [{
          path: ["methods", "run", "arguments", "key"],
          occurrence: 0,
          vaultName: "prod",
          key: "api-token",
          encoding: "raw" as const,
          dataOrigin: true,
        }],
      }),
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor: new SecretRedactor(),
        cleanup: () => {},
      }),
  };
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      lastEvaluated: true,
    }),
  );
  for (const event of events) {
    if (event.kind === "completed") reported = event.run.methodArguments;
  }
  const key = executed?.getMethodArguments("run").key as string;
  assertEquals(key.includes(secret), false);
  assertEquals(executedBag?.resolvesAny, true);
  assertEquals(
    [...executedBag!.registry.all()].every((entry) => !("value" in entry)),
    true,
  );
  assertEquals(reported?.key, "echo ***");
});

Deno.test("modelMethodRun: a typed --last-evaluated replay restores cached references as reference-only sentinels and reads no vault before delivery (typed-secrets 4.4)", async () => {
  const secret = "Pl41n-s3cret";
  const cached = Definition.create({
    name: "test-model",
    methods: {
      run: {
        arguments: { key: "echo ${{ vault.get('prod', 'api-token') }}" },
      },
    },
  });
  let executed: Definition | undefined;
  let executedBag: VaultSecretBag | undefined;
  let vaultServicesAtRuntimePass = -1;
  let vaultServices = 0;
  const evaluationService = createFakeEvaluationService();
  evaluationService.resolveRuntimeExpressionsInDefinition = (
    def: Definition,
    _redactor: unknown,
    _context: unknown,
    _authored: unknown,
    options: { secretBag: VaultSecretBag },
  ) => {
    executed = def;
    executedBag = options.secretBag;
    vaultServicesAtRuntimePass = vaultServices;
    return Promise.resolve({
      definition: def,
      secretBag: options.secretBag,
      provenance: ProvenanceMap.authored(),
    });
  };
  const deps = {
    ...createTestDeps(
      createTestDefinition("test-model", "run"),
      createTestModelDef("run"),
    ),
    createEvaluationService: () => evaluationService,

    createVaultService: () => {
      vaultServices++;
      return Promise.resolve(
        { get: () => Promise.resolve(secret) } as unknown as Awaited<
          ReturnType<ModelMethodRunDeps["createVaultService"]>
        >,
      );
    },
    loadEvaluatedDefinition: () =>
      Promise.resolve({
        definition: cached,
        authoredExpressions: new Set<string>(),
        sensitiveFormat: SENSITIVE_FORMAT_VERSION,
        provenance: ProvenanceMap.authored(),
        persistedProvenance: ProvenanceMap.authored(),
        writtenReferences: [{
          path: ["methods", "run", "arguments", "key"],
          occurrence: 0,
          vaultName: "prod",
          key: "api-token",
          encoding: "raw" as const,
          dataOrigin: true,
        }],
      }),
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor: new SecretRedactor(),
        cleanup: () => {},
      }),
  };
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      lastEvaluated: true,
    }),
  );
  assertEquals(
    events.some((e) => e.kind === "error"),
    false,
    JSON.stringify(events.find((e) => e.kind === "error")),
  );
  assertEquals(vaultServicesAtRuntimePass, 0);
  const key = executed?.getMethodArguments("run").key as string;
  assertEquals(key.includes(secret), false);
  const [sentinel] = key.match(VaultSecretBag.SENTINEL_PATTERN)!;
  assertEquals(key, `echo ${sentinel}`);
  const entry = executedBag?.registry.issuedEntryOf(sentinel);
  assertEquals(entry?.reference, { vaultName: "prod", key: "api-token" });
  assertEquals(entry?.dataOrigin, true);
  assertEquals(entry !== undefined && "value" in entry, false);
  assertThrows(() => executedBag!.resolveRaw(key), Error, "was not loaded");
});

Deno.test("modelMethodRun keeps an empty-markdown report in the completed run's reports", async () => {
  const reportName = `@test/${crypto.randomUUID()}`;
  reportRegistry.register(reportName, {
    description: "Report with nothing to say",
    scope: "method",
    execute: () => Promise.resolve({ markdown: "", json: {} }),
  });
  try {
    const definition = createTestDefinition("test-model", "run");
    const modelDef = { ...createTestModelDef("run"), reports: [reportName] };
    const events = await collect(
      modelMethodRun(
        createLibSwampContext(),
        createTestDeps(definition, modelDef),
        createTestInput("test-model", "run"),
      ),
    );

    const completed = events.find((e) => e.kind === "completed");
    if (completed?.kind !== "completed") {
      throw new Error("expected a completed event");
    }
    const report = completed.run.reports?.[reportName];
    assertEquals(report?.success, true);
    assertEquals(report?.markdown, "");
  } finally {
    reportRegistry.invalidateType(reportName);
  }
});

Deno.test("modelMethodRun: direct execution refuses a definition other than the one the caller authorized", async () => {
  const nsType = ModelType.create("@myorg/guarded-model");
  const modelDef: ModelDefinition = {
    type: nsType,
    version: "2026.01.01.1",
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  // The name now resolves to a different definition than the one the caller
  // checked, as after a rename between the check and the run.
  const swapped = Definition.create({ name: "my-instance" });
  let executed = false;
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(null, undefined),
    lookupDefinition: () =>
      Promise.resolve({ definition: swapped, type: nsType }),
    getModelDef: (type) => {
      const key = typeof type === "string"
        ? ModelType.create(type).normalized
        : type.normalized;
      return key === nsType.normalized ? modelDef : undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: (_type, _def) => {
      executed = true;
      return Promise.resolve();
    },
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };

  for (const expectedDefinitionId of ["authorized-id", null]) {
    const failure = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "my-instance",
        methodName: "run",
        inputs: {},
        lastEvaluated: false,
        typeArg: "@myorg/guarded-model",
        definitionName: "my-instance",
        expectedDefinitionId,
      }),
    ).then(
      (events) => JSON.stringify(events.find((e) => e.kind === "error")),
      (error) => String(error),
    );
    assertStringIncludes(failure, "changed while the request was being");
  }
  assertEquals(executed, false);
});

Deno.test("modelMethodRun: direct execution proceeds on a different definition the caller authorizes", async () => {
  const nsType = ModelType.create("@myorg/raced-model");
  const modelDef: ModelDefinition = {
    type: nsType,
    version: "2026.01.01.1",
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  // A concurrent run created the definition after this one was authorized.
  const winner = Definition.create({ name: "my-instance" });
  const seen: string[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(null, undefined),
    lookupDefinition: (name: string) =>
      Promise.resolve(
        name === "my-instance" ? { definition: winner, type: nsType } : null,
      ),
    getModelDef: (type) => {
      const key = typeof type === "string"
        ? ModelType.create(type).normalized
        : type.normalized;
      return key === nsType.normalized ? modelDef : undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: () => Promise.resolve(),
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };
  const run = (allow: boolean) =>
    collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "my-instance",
        methodName: "run",
        inputs: {},
        lastEvaluated: false,
        typeArg: "@myorg/raced-model",
        definitionName: "my-instance",
        expectedDefinitionId: null,
        authorizeResolvedDefinition: (found) => {
          seen.push(found.definition.id);
          return allow;
        },
      }),
    ).then(
      (events) => JSON.stringify(events.find((e) => e.kind === "error") ?? ""),
      (error) => String(error),
    );
  assertEquals((await run(true)).includes("changed while"), false);
  // A definition renamed in since a check that found one is never adopted,
  // even when the caller may run it: its lock was not taken.
  const renamedIn = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: "my-instance",
      methodName: "run",
      inputs: {},
      lastEvaluated: false,
      typeArg: "@myorg/raced-model",
      definitionName: "my-instance",
      expectedDefinitionId: "authorized-id",
      authorizeResolvedDefinition: () => true,
    }),
  ).then(
    (events) => JSON.stringify(events.find((e) => e.kind === "error") ?? ""),
    (error) => String(error),
  );
  assertStringIncludes(renamedIn, "changed while the request was being");
  assertStringIncludes(await run(false), "changed while the request was being");
  assertEquals(seen.every((id) => id === winner.id), true);
});

Deno.test("modelMethodRun: direct execution refuses a definition created again after its lock was taken", async () => {
  const nsType = ModelType.create("@myorg/reaped-model");
  let executed = false;
  const modelDef: ModelDefinition = {
    type: nsType,
    version: "2026.01.01.1",
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: () => {
          executed = true;
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  };
  // removed between the caller's lookup and its lock: the run creates it again
  const saved: string[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(null, undefined),
    lookupDefinition: () => Promise.resolve(null),
    getModelDef: (type) => {
      const key = typeof type === "string"
        ? ModelType.create(type).normalized
        : type.normalized;
      return key === nsType.normalized ? modelDef : undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: (_type, def) => {
      saved.push(def.id);
      return Promise.resolve();
    },
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: "my-instance",
      methodName: "run",
      inputs: {},
      lastEvaluated: false,
      typeArg: "@myorg/reaped-model",
      definitionName: "my-instance",
      lockedDefinitionId: "the-reaped-id",
    }),
  );
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "definition_changed_under_lock");
  }
  assertEquals(executed, false);
  assertEquals(events.some((event) => event.kind === "executing"), false);
});

function guardedSaveFixture(existing: Definition | null) {
  const nsType = ModelType.create("@myorg/save-guarded-model");
  const modelDef: ModelDefinition = {
    type: nsType,
    version: "2026.01.01.1",
    globalArguments: z.object({ region: z.string() }),
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  const saved: string[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(null, undefined),
    lookupDefinition: (name: string) =>
      Promise.resolve(
        existing && name === "my-instance"
          ? { definition: existing, type: nsType }
          : null,
      ),
    getModelDef: (type) => {
      const key = typeof type === "string"
        ? ModelType.create(type).normalized
        : type.normalized;
      return key === nsType.normalized ? modelDef : undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: (_type, def) => {
      saved.push(def.id);
      return Promise.resolve();
    },
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };
  return { deps, saved };
}

async function runGuarded(
  deps: ModelMethodRunDeps,
  region: string,
  allow: boolean,
) {
  const asked: boolean[] = [];
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: "my-instance",
      methodName: "run",
      inputs: { region },
      lastEvaluated: false,
      typeArg: "@myorg/save-guarded-model",
      definitionName: "my-instance",
      authorizeDefinitionSave: (_type, _definition, created) => {
        asked.push(created);
        return allow;
      },
    }),
  );
  return { events, asked };
}

Deno.test("modelMethodRun: direct execution refuses creating a definition the caller may not save", async () => {
  const { deps, saved } = guardedSaveFixture(null);
  const { events, asked } = await runGuarded(deps, "eu", false);
  assertEquals(asked, [true]);
  assertEquals(saved, []);
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "unauthorized");
    assertStringIncludes(last.error.message, "would create");
    assertStringIncludes(last.error.message, "my-instance");
  }
  assertEquals(events.some((event) => event.kind === "auto_created"), false);
  assertEquals(events.some((event) => event.kind === "executing"), false);
});

Deno.test("modelMethodRun: direct execution refuses changing global arguments the caller may not save", async () => {
  const existing = Definition.create({
    name: "my-instance",
    globalArguments: { region: "us" },
  });
  const { deps, saved } = guardedSaveFixture(existing);
  const { events, asked } = await runGuarded(deps, "eu-secret-value", false);
  assertEquals(asked, [false]);
  assertEquals(saved, []);
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "unauthorized");
    assertStringIncludes(last.error.message, "would change the global");
    assertEquals(last.error.message.includes("eu-secret-value"), false);
  }
  assertEquals(events.some((event) => event.kind === "executing"), false);
});

Deno.test("modelMethodRun: direct execution asks nothing when it saves nothing", async () => {
  const existing = Definition.create({
    name: "my-instance",
    globalArguments: { region: "us" },
  });
  const { deps, saved } = guardedSaveFixture(existing);
  const { events, asked } = await runGuarded(deps, "us", false);
  assertEquals(asked, []);
  assertEquals(saved, []);
  assertEquals(events.some((event) => event.kind === "error"), false);
  assertEquals(events.some((event) => event.kind === "completed"), true);
});

Deno.test("modelMethodRun: direct execution saves what the caller may save", async () => {
  const { deps, saved } = guardedSaveFixture(null);
  const { events, asked } = await runGuarded(deps, "eu", true);
  assertEquals(asked, [true]);
  assertEquals(saved.length, 1);
  assertEquals(events.some((event) => event.kind === "auto_created"), true);
  assertEquals(events.some((event) => event.kind === "completed"), true);
});

Deno.test("modelMethodRun: direct execution asks before changing a definition a concurrent run created", async () => {
  const lockDir = await Deno.makeTempDir();
  try {
    // the first lookup finds nothing; the recheck under the lock finds the
    // definition a concurrent run created with other global arguments
    const winner = Definition.create({
      name: "my-instance",
      globalArguments: { region: "us" },
    });
    const { deps, saved } = guardedSaveFixture(null);
    let lookups = 0;
    const nsType = ModelType.create("@myorg/save-guarded-model");
    const raced: ModelMethodRunDeps = {
      ...deps,
      autoDefinitionsDir: lockDir,
      lookupDefinition: () =>
        Promise.resolve(
          ++lookups === 1 ? null : { definition: winner, type: nsType },
        ),
    };
    const { events, asked } = await runGuarded(raced, "eu", false);
    assertEquals(asked, [false]);
    assertEquals(saved, []);
    const last = events[events.length - 1];
    assertEquals(last.kind, "error");
    if (last.kind === "error") {
      assertEquals(last.error.code, "unauthorized");
    }
  } finally {
    await Deno.remove(lockDir, { recursive: true }).catch(() => {});
  }
});

function writtenNames(
  told: readonly [readonly WrittenVersion[], string][],
): [string[], string][] {
  return told.map(([versions, outcome]) => [
    versions.map((v) => `${v.dataName}/${v.version}`),
    outcome,
  ]);
}

Deno.test("modelMethodRun: tells onWrittenVersions what a completed run wrote, its reports' data after them (swamp-club#3146, swamp-club#3934)", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const dataHandle = {
    dataId: generateDataId(),
    name: "state",
    specName: "state",
    kind: "resource" as const,
    version: 7,
    size: 2,
    tags: {},
    metadata: { contentType: "text/plain" },
  } as DataHandle;
  const told: [readonly WrittenVersion[], string][] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () =>
      ({
        executeWorkflow: () =>
          Promise.resolve({
            dataHandles: [dataHandle, {
              ...dataHandle,
              name: "ephemeral",
              metadata: { ...dataHandle.metadata, lifetime: "ephemeral" },
            }],
          }),
        // deno-lint-ignore no-explicit-any
      }) as any,
    onWrittenVersions: (versions, outcome) => told.push([versions, outcome]),
  };

  await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("test-model", "run"),
    ),
  );

  assertEquals(told[0], [[{
    modelType: "test/model",
    modelId: definition.id,
    dataName: "state",
    version: 7,
    dataId: dataHandle.dataId,
  }], "completed"]);
  // The reports run after the method's versions were told, and write under
  // the run's model.
  assertEquals(writtenNames(told), [
    [["state/7"], "completed"],
    [[
      "report-swamp-method-summary/1",
      "report-swamp-method-summary-json/1",
    ], "completed"],
  ]);
  for (const version of told[1][0]) {
    assertEquals(version.modelId, definition.id);
    assertEquals(typeof version.dataId, "string");
  }
});

Deno.test("modelMethodRun: tells onWrittenVersions what a failed run wrote, its reports' and a worker's included (swamp-club#3146, swamp-club#3934)", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const fromWorker: WrittenVersion = {
    modelType: "test/model",
    modelId: definition.id,
    dataName: "remote-state",
    version: 3,
  };
  const error = new Error("execution boom") as Error & {
    dataHandles?: DataHandle[];
    writtenVersions?: WrittenVersion[];
  };
  error.dataHandles = [{
    dataId: generateDataId(),
    name: "partial-state",
    specName: "state",
    kind: "resource" as const,
    version: 1,
    size: 42,
    tags: {},
    metadata: { contentType: "application/json" },
  } as DataHandle];
  error.dataHandles.push({
    ...error.dataHandles[0],
    name: "ephemeral",
    metadata: { ...error.dataHandles[0].metadata, lifetime: "ephemeral" },
  });
  error.writtenVersions = [fromWorker];
  const told: [readonly WrittenVersion[], string][] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () => createFailingExecutionService(error),
    outputRepo: createFakeOutputRepo(),
    onWrittenVersions: (versions, outcome) => told.push([versions, outcome]),
  };

  const events = await collect<ModelMethodRunEvent>(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("test-model", "run"),
    ),
  );

  assertEquals(events[events.length - 1].kind, "error");
  assertEquals(told[0][0][0], {
    modelType: "test/model",
    modelId: definition.id,
    dataName: "partial-state",
    version: 1,
    dataId: error.dataHandles[0].dataId,
  });
  assertEquals(told[0][0].at(-1), fromWorker);
  assertEquals(writtenNames(told), [[[
    "partial-state/1",
    "report-swamp-method-summary/1",
    "report-swamp-method-summary-json/1",
    "remote-state/3",
  ], "failed"]]);
});

Deno.test("modelMethodRun: a failed remote run publishes the worker's writtenVersions alone, not its recovered handles", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const durable = {
    dataId: generateDataId(),
    name: "result",
    specName: "result",
    kind: "resource" as const,
    version: 2,
    size: 42,
    tags: {},
    metadata: { contentType: "application/json" },
  } as DataHandle;
  const ephemeral = {
    ...durable,
    dataId: generateDataId(),
    name: "scratch",
    metadata: { ...durable.metadata, lifetime: "ephemeral" },
  } as DataHandle;
  const error = withRemoteOutputs(
    Object.assign(new Error("Command exited with code 1"), {
      dataHandles: [durable, ephemeral],
      writtenVersions: [{
        modelType: "test/model",
        modelId: definition.id,
        dataName: "result",
        version: 2,
        dataId: durable.dataId,
      }],
    }),
    [durable, ephemeral].map((h) => ({
      dataId: h.dataId,
      version: h.version,
      name: h.name,
      specName: h.specName,
      type: "resource" as const,
    })),
  ) as Error;
  const told: [readonly WrittenVersion[], string][] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () => createFailingExecutionService(error),
    outputRepo: createFakeOutputRepo(),
    onWrittenVersions: (versions, outcome) => told.push([versions, outcome]),
  };

  await collect<ModelMethodRunEvent>(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("test-model", "run"),
    ),
  );

  assertEquals(writtenNames(told), [[[
    "report-swamp-method-summary/1",
    "report-swamp-method-summary-json/1",
    "result/2",
  ], "failed"]]);
});

Deno.test("methodExecutionFailed: keeps a worded cause's model spelling (swamp-club#3437)", () => {
  const cause = wordedUserError(
    wordedText((w) => `${w.Noun} "x" stores sensitive output`),
  );
  const error = methodExecutionFailed(cause);
  assertEquals(error.message, 'Behavior "x" stores sensitive output');
  assertEquals(messageFor(error, "model"), 'Model "x" stores sensitive output');
});

function createSensitiveModelDef(): ModelDefinition {
  return {
    type: TEST_MODEL_TYPE,
    version: "1.0.0",
    globalArguments: z.object({
      gtoken: z.string().meta({ sensitive: true }).optional(),
      vtoken: z.string().meta({ sensitive: true }).optional(),
      region: z.string().optional(),
    }),
    methods: {
      run: {
        description: "Takes a sensitive argument",
        arguments: z.object({
          secret: z.string().meta({ sensitive: true }).optional(),
          name: z.string().optional(),
        }),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
      deploy: {
        description: "Another method with a sensitive argument",
        arguments: z.object({
          password: z.string().meta({ sensitive: true }).optional(),
        }),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
}

Deno.test("methodExecutionFailed: passes the message, the stack and the model spelling through the redactor, keeping the cause's marked paths; without one the cause is kept as it is (swamp-club#3681)", () => {
  const redactor = new SecretRedactor();
  redactor.addSecret("hunter22");
  const cause = markErrorPaths(
    wordedUserError(wordedText((w) => `${w.Noun} "x" leaked hunter22`)),
    ["a.b"],
  );
  const error = methodExecutionFailed(cause, redactor);
  assertEquals(error.message, 'Behavior "x" leaked ***');
  assertEquals(messageFor(error, "model"), 'Model "x" leaked ***');
  assertEquals(error.cause?.stack?.includes("hunter22"), false);
  assertEquals(error.cause?.stack?.includes("***"), true);
  assertEquals(errorPaths(error.cause), ["a.b"]);
  assertEquals(methodExecutionFailed(cause).cause, cause);
  assertEquals(methodExecutionFailed(cause, new SecretRedactor()).cause, cause);
});

Deno.test("modelMethodRun: a method error that echoes a sensitive argument reaches the error event and the output record masked (swamp-club#3681)", async () => {
  const definition = Definition.create({
    name: "echo",
    methods: { run: { arguments: { secret: "TOP-SECRET-VALUE", name: "n" } } },
  });
  const saved: ModelOutput[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, createSensitiveModelDef()),
    outputRepo: {
      ...createFakeOutputRepo(),
      save: (_type: unknown, _method: unknown, output: ModelOutput) => {
        saved.push(output);
        return Promise.resolve();
      },
    },
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor: new SecretRedactor(),
        cleanup: () => {},
      }),
    createExecutionService: () =>
      ({
        executeWorkflow: () =>
          Promise.reject(new Error("failed with TOP-SECRET-VALUE")),
        // deno-lint-ignore no-explicit-any
      }) as any,
  };
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("echo", "run"),
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.code, "method_execution_failed");
    assertEquals(last.error.message, "failed with ***");
    assertEquals(last.error.cause?.stack?.includes("TOP-SECRET-VALUE"), false);
  }
  assertEquals(saved.at(-1)?.error?.message, "failed with ***");
  assertEquals(
    saved.at(-1)?.error?.stack?.includes("TOP-SECRET-VALUE"),
    false,
  );
});

Deno.test("modelMethodRun: the default run shares one registry across passes and delivery", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const seen: SecretBagRegistry[] = [];
  let delivered: SecretBagRegistry | undefined;
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor: new SecretRedactor(),
        cleanup: () => {},
      }),

    createEvaluationService: () => ({
      ...createFakeEvaluationService(),
      hasDefinitionExpressions: () => true,
      evaluateDefinition: (
        def: Definition,
        _type: unknown,
        sensitiveValues: RunSensitiveValues,
        _inputs: unknown,
        _ctx: unknown,
        bag: VaultSecretBag,
      ) => {
        seen.push(sensitiveValues.sentinels, bag.registry);
        return Promise.resolve({
          definition: def,
          type: TEST_MODEL_TYPE,
          hadExpressions: false,
        });
      },
      resolveRuntimeExpressionsInDefinition: (
        def: Definition,
        _redactor: unknown,
        _ctx: unknown,
        _authored: unknown,
        options: { secretBag: VaultSecretBag },
      ) => {
        seen.push(options.secretBag.registry);
        return Promise.resolve({
          definition: def,
          secretBag: options.secretBag,
        });
      },
    }),
    createExecutionService: () =>
      ({
        executeWorkflow: (
          _def: Definition,
          _modelDef: unknown,
          _method: string,
          ctx: { vaultSecrets?: VaultSecretBag },
        ) => {
          delivered = ctx.vaultSecrets?.registry;
          return Promise.resolve({ dataHandles: [] });
        },
        // deno-lint-ignore no-explicit-any
      }) as any,
  };
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("test-model", "run"),
    ),
  );
  assertEquals(events.some((e) => e.kind === "error"), false);
  assertEquals(seen.length, 3);
  for (const registry of seen) assertEquals(registry, seen[0]);
  assertEquals(delivered, seen[0]);
});

Deno.test("modelMethodRun: the saved evaluated definition holds the mask for a sensitive argument fed from an input, beside a vault reference (swamp-club#3681)", async () => {
  const vaultRef = "${{ vault.get('rv', 'K') }}";
  const definition = Definition.create({
    name: "input-svc",
    globalArguments: {
      gtoken: "${{ inputs.tok }}",
      vtoken: vaultRef,
      region: "us-east-1",
    },
    methods: {
      run: { arguments: { secret: "${{ inputs.tok }}", name: "visible" } },
    },
  });
  const evaluationService = createFakeEvaluationService();
  evaluationService.hasDefinitionExpressions = () => true;
  // The expression pass resolves the inputs references to plaintext and
  // leaves the vault reference for the runtime pass.
  evaluationService.evaluateDefinition = (def: Definition) => {
    const data = def.toData();
    const evaluated = Definition.fromData({
      ...data,
      globalArguments: { ...data.globalArguments, gtoken: "GLOBAL-CANARY" },
      methods: {
        run: { arguments: { secret: "METHOD-CANARY", name: "visible" } },
      },
    });
    return Promise.resolve({
      definition: evaluated,
      type: TEST_MODEL_TYPE,
      hadExpressions: true,
    });
  };
  const saved: Definition[] = [];
  const recorded: (readonly (string | number)[])[][] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, createSensitiveModelDef()),
    createEvaluationService: () => evaluationService,
    saveEvaluatedDefinition: (_type, evaluated, _p, _a, _r, maskedPaths) => {
      saved.push(evaluated);
      recorded.push([...(maskedPaths ?? [])]);
      return Promise.resolve();
    },
    createRunLog: () =>
      Promise.resolve({
        logFilePath: "/tmp/test.log",
        redactor: new SecretRedactor(),
        cleanup: () => {},
      }),
  };

  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("input-svc", "run"),
    ),
  );

  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(saved.length, 1);
  assertEquals(saved[0].globalArguments, {
    gtoken: "***",
    vtoken: vaultRef,
    region: "us-east-1",
  });
  assertEquals(saved[0].getMethodArguments("run"), {
    secret: "***",
    name: "visible",
  });
  assertEquals(JSON.stringify(saved[0].toData()).includes("CANARY"), false);
  assertEquals(recorded[0], [
    ["globalArguments", "gtoken"],
    ["methods", "run", "arguments", "secret"],
  ]);
});

Deno.test("modelMethodRun: --last-evaluated refuses a recorded masked argument even when the type no longer marks the field sensitive (swamp-club#3681)", async () => {
  const drifted: ModelDefinition = {
    ...createTestModelDef("run"),
    globalArguments: z.object({ gtoken: z.string().optional() }),
  };
  const cached = Definition.create({
    name: "test-model",
    globalArguments: { gtoken: "***" },
    methods: { run: { arguments: {} } },
  });
  const replay = async (maskedPaths: (string | number)[][]) => {
    const deps: ModelMethodRunDeps = {
      ...createTestDeps(createTestDefinition("test-model", "run"), drifted),
      loadEvaluatedDefinition: () =>
        Promise.resolve({
          definition: cached,
          authoredExpressions: new Set<string>(),
          sensitiveFormat: SENSITIVE_FORMAT_VERSION,
          writtenReferences: [],
          maskedPaths,
        }),
      createRunLog: () =>
        Promise.resolve({
          logFilePath: "/tmp/test.log",
          redactor: new SecretRedactor(),
          cleanup: () => {},
        }),
    };
    return await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        ...createTestInput("test-model", "run"),
        lastEvaluated: true,
      }),
    );
  };

  const refused = (await replay([["globalArguments", "gtoken"]])).at(-1);
  assertEquals(refused?.kind, "error");
  if (refused?.kind === "error") {
    assertEquals(
      refused.error.code,
      "evaluated_cache_holds_sensitive_arguments",
    );
    assertStringIncludes(refused.error.message, "'globalArguments.gtoken'");
  }
  // With nothing recorded, the drifted schema alone lets the mask through.
  const events = await replay([]);
  assertEquals(
    events.some((e) =>
      e.kind === "error" &&
      e.error.code === "evaluated_cache_holds_sensitive_arguments"
    ),
    false,
  );
});

Deno.test("modelMethodRun: --last-evaluated refuses a cache whose sensitive argument holds the mask or plaintext, naming the path and never the value; a vault reference replays (swamp-club#3681)", async () => {
  const replay = async (held: string) => {
    const cached = Definition.create({
      name: "test-model",
      globalArguments: { gtoken: held },
      methods: { run: { arguments: {} } },
    });
    const deps: ModelMethodRunDeps = {
      ...createTestDeps(
        createTestDefinition("test-model", "run"),
        createSensitiveModelDef(),
      ),
      loadEvaluatedDefinition: () =>
        Promise.resolve({
          definition: cached,
          authoredExpressions: new Set<string>(),
          sensitiveFormat: SENSITIVE_FORMAT_VERSION,
          writtenReferences: [],
        }),
      createRunLog: () =>
        Promise.resolve({
          logFilePath: "/tmp/test.log",
          redactor: new SecretRedactor(),
          cleanup: () => {},
        }),
    };
    return await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        ...createTestInput("test-model", "run"),
        lastEvaluated: true,
      }),
    );
  };

  for (const held of ["***", "GLOBAL-CANARY"]) {
    const last = (await replay(held)).at(-1);
    assertEquals(last?.kind, "error");
    if (last?.kind === "error") {
      assertEquals(
        last.error.code,
        "evaluated_cache_holds_sensitive_arguments",
      );
      assertStringIncludes(last.error.message, "'globalArguments.gtoken'");
      assertStringIncludes(last.error.message, "without --last-evaluated");
      assertEquals(last.error.message.includes("GLOBAL-CANARY"), false);
    }
  }

  const events = await replay("${{ vault.get('prod', 'api-token') }}");
  assertEquals(
    events.some((e) =>
      e.kind === "error" &&
      e.error.code === "evaluated_cache_holds_sensitive_arguments"
    ),
    false,
  );
});

Deno.test("modelMethodRun: --last-evaluated leaves out a masked method argument an --input override replaces, and refuses it without the override (swamp-club#3681)", async () => {
  // Another method's masked argument never counts: deploy is not what runs.
  const cached = Definition.create({
    name: "test-model",
    globalArguments: { region: "eu" },
    methods: {
      run: { arguments: { secret: "***", name: "x" } },
      deploy: { arguments: { password: "***" } },
    },
  });
  const replay = async (
    inputs: Record<string, unknown> = {},
    declaredInput = false,
  ) => {
    const definition = createTestDefinition("test-model", "run");
    if (declaredInput) {
      definition.setInputs({
        properties: { secret: { type: "string" } },
        required: ["secret"],
      });
      definition.setMethodArgument("run", "secret", "${{ inputs.secret }}");
    }
    const deps: ModelMethodRunDeps = {
      ...createTestDeps(
        definition,
        createSensitiveModelDef(),
      ),
      loadEvaluatedDefinition: () =>
        Promise.resolve({
          definition: cached,
          authoredExpressions: new Set<string>(),
          sensitiveFormat: SENSITIVE_FORMAT_VERSION,
          writtenReferences: [],
        }),
      createRunLog: () =>
        Promise.resolve({
          logFilePath: "/tmp/test.log",
          redactor: new SecretRedactor(),
          cleanup: () => {},
        }),
    };
    return await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        ...createTestInput("test-model", "run"),
        lastEvaluated: true,
        inputs,
      }),
    );
  };

  const refused = (await replay()).at(-1);
  assertEquals(refused?.kind, "error");
  if (refused?.kind === "error") {
    assertEquals(
      refused.error.code,
      "evaluated_cache_holds_sensitive_arguments",
    );
    assertStringIncludes(
      refused.error.message,
      "the sensitive argument 'methods.run.arguments.secret'",
    );
    assertEquals(refused.error.message.includes("deploy"), false);
  }

  const events = await replay({ secret: "OVERRIDE-CANARY" });
  assertEquals(
    events.some((e) =>
      e.kind === "error" &&
      e.error.code === "evaluated_cache_holds_sensitive_arguments"
    ),
    false,
  );

  // A declared input with the argument's name feeds evaluation, which replay
  // skips. It is not a method-argument override and cannot replace the mask.
  const collision = (await replay({ secret: "OVERRIDE-CANARY" }, true)).at(-1);
  assertEquals(collision?.kind, "error");
  if (collision?.kind === "error") {
    assertEquals(
      collision.error.code,
      "evaluated_cache_holds_sensitive_arguments",
    );
    assertStringIncludes(
      collision.error.message,
      "only if its name is not a declared definition input",
    );
    assertEquals(collision.error.message.includes("OVERRIDE-CANARY"), false);
  }
});

Deno.test("modelMethodRun: an operator-typed input is data in the evaluation's inputs provenance except the expression it holds, a schema default is authored, and under literalInputs every value is data whole (swamp-club#3681)", async () => {
  const definition = Definition.create({
    name: "typed-inputs",
    inputs: {
      type: "object",
      properties: {
        plain: { type: "string" },
        typed: { type: "string" },
        dflt: { type: "string", default: "from-schema" },
      },
    },
    methods: { run: { arguments: { key: "${{ inputs.plain }}" } } },
  });
  const seen: ProvenanceMap[] = [];
  const evaluationService = createFakeEvaluationService();
  evaluationService.hasDefinitionExpressions = () => true;
  evaluationService.evaluateDefinition = (
    def: Definition,
    _type: unknown,
    _values: unknown,
    _inputs: unknown,
    _context: unknown,
    _bag: unknown,
    provenance: { inputs?: ProvenanceMap },
  ) => {
    seen.push(provenance.inputs ?? ProvenanceMap.authored());
    return Promise.resolve({
      definition: def,
      type: TEST_MODEL_TYPE,
      hadExpressions: true,
    });
  };
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, createTestModelDef("run")),
    createEvaluationService: () => evaluationService,
  };
  const inputs = { plain: "INPUT-CANARY", typed: "Bearer ${{ env.HOME }}" };
  for (const literalInputs of [false, true]) {
    await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        ...createTestInput("typed-inputs", "run"),
        inputs,
        literalInputs,
      }),
    );
  }
  const [typed, literal] = seen;
  assertEquals(typed.isWholeDataAt("plain"), true);
  assertEquals(typed.isWholeDataAt("typed"), false);
  assertEquals(typed.rangesAt("typed"), [[0, "Bearer ".length]]);
  assertEquals(typed.hasDataAtOrBelow("dflt"), false);
  assertEquals(literal.isWholeDataAt("plain"), true);
  assertEquals(literal.isWholeDataAt("typed"), true);
  assertEquals(literal.hasDataAtOrBelow("dflt"), false);
});

Deno.test("modelMethodRun: the saved evaluation carries the source's expressions and an input expression it still holds, not one the evaluation consumed (swamp-club#3681)", async () => {
  const definition = Definition.create({
    name: "authored-set",
    inputs: {
      type: "object",
      properties: { c: { type: "string" }, e: { type: "string" } },
    },
    methods: {
      run: { arguments: { key: "${{ inputs.c }}", name: "${{ inputs.e }}" } },
    },
  });
  const evaluationService = createFakeEvaluationService();
  evaluationService.hasDefinitionExpressions = () => true;
  // The constant was consumed; the env reference waits for the runtime pass.
  evaluationService.evaluateDefinition = (def: Definition) =>
    Promise.resolve({
      definition: Definition.fromData({
        ...def.toData(),
        methods: {
          run: {
            arguments: { key: "CONSTANT-CANARY", name: "${{ env.HOME }}" },
          },
        },
      }),
      type: TEST_MODEL_TYPE,
      hadExpressions: true,
    });
  const saved: ReadonlySet<string>[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, createSensitiveModelDef()),
    createEvaluationService: () => evaluationService,
    saveEvaluatedDefinition: (_type, _def, _provenance, authored) => {
      saved.push(authored);
      return Promise.resolve();
    },
  };
  await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("authored-set", "run"),
      inputs: { c: "${{ 'CONSTANT-CANARY' }}", e: "${{ env.HOME }}" },
    }),
  );
  assertEquals(saved.length, 1);
  assertEquals(
    [...saved[0]].sort(),
    ["${{ env.HOME }}", "${{ inputs.c }}", "${{ inputs.e }}"],
  );
});

Deno.test("modelMethodRun: the evaluation is saved through the execution service's onArgumentsValidated, so a run it refuses before then never replaces the cache (swamp-club#3681)", async () => {
  const definition = Definition.create({
    name: "hooked",
    inputs: { type: "object", properties: { v: { type: "string" } } },
    methods: { run: { arguments: { key: "${{ inputs.v }}" } } },
  });
  const evaluationService = createFakeEvaluationService();
  evaluationService.hasDefinitionExpressions = () => true;
  evaluationService.evaluateDefinition = (def: Definition) =>
    Promise.resolve({
      definition: Definition.fromData({
        ...def.toData(),
        methods: { run: { arguments: { key: "resolved" } } },
      }),
      type: TEST_MODEL_TYPE,
      hadExpressions: true,
    });
  const saved: Definition[] = [];
  const order: string[] = [];
  const depsWith = (
    executeWorkflow: (
      options?: { onArgumentsValidated?: () => Promise<void> },
    ) => Promise<unknown>,
  ): ModelMethodRunDeps => ({
    ...createTestDeps(definition, createTestModelDef("run")),
    createEvaluationService: () => evaluationService,
    saveEvaluatedDefinition: (_type, def) => {
      saved.push(def);
      order.push("saved");
      return Promise.resolve();
    },
    createExecutionService: () =>
      ({
        executeWorkflow: (
          _def: unknown,
          _modelDef: unknown,
          _name: unknown,
          _context: unknown,
          options?: { onArgumentsValidated?: () => Promise<void> },
        ) => executeWorkflow(options),
        // deno-lint-ignore no-explicit-any
      }) as any,
  });

  const refused = await collect(
    modelMethodRun(
      createLibSwampContext(),
      depsWith(() =>
        Promise.reject(new Error("Method arguments validation failed: no"))
      ),
      { ...createTestInput("hooked", "run"), inputs: { v: "x" } },
    ),
  );
  assertEquals(refused.at(-1)?.kind, "error");
  assertEquals(saved, []);

  await collect(
    modelMethodRun(
      createLibSwampContext(),
      depsWith(async (options) => {
        await options?.onArgumentsValidated?.();
        order.push("method");
        return { dataHandles: [] };
      }),
      { ...createTestInput("hooked", "run"), inputs: { v: "x" } },
    ),
  );
  assertEquals(order, ["saved", "method"]);
  assertEquals(saved.length, 1);
  assertEquals(saved[0].getMethodArguments("run"), { key: "resolved" });
});

Deno.test("methodExecutionFailed: preserves secret refusal codes through redaction", () => {
  for (
    const code of [
      "secret_operation_unsupported",
      "secret_destination_refused",
      "secret_reference_invalid",
    ] as const
  ) {
    const cause = new SecretRefusedError(code, "operation", "expression");
    assertEquals(methodExecutionFailed(cause, new SecretRedactor()).code, code);
    assertEquals(
      methodExecutionFailed(new Error("wrapper", { cause })).code,
      code,
    );
  }
});

function directTypeDeps(type: ModelType): ModelMethodRunDeps {
  const modelDef: ModelDefinition = {
    type,
    version: "2026.01.01.1",
    methods: {
      run: {
        description: "Test method",
        arguments: z.object({}),
        execute: (_args, _ctx) => Promise.resolve({ dataHandles: [] }),
      },
    },
  };
  return {
    ...createTestDeps(null, undefined),
    getModelDef: (asked) => {
      const key = typeof asked === "string"
        ? ModelType.create(asked).normalized
        : asked.normalized;
      return key === type.normalized ? modelDef : undefined;
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: async (_type, _def) => {},
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
  };
}

Deno.test("modelMethodRun: in the enrollment area preparation is a prepare phase that ends before setup", async () => {
  const type = ModelType.create("@myorg/phased-model");
  await withObservedSpans(async (spans) => {
    const events = await withDiagnosticArea("enrollment", () =>
      collect(
        modelMethodRun(createLibSwampContext(), directTypeDeps(type), {
          modelIdOrName: "phased",
          methodName: "run",
          inputs: {},
          lastEvaluated: false,
          typeArg: type.normalized,
          definitionName: "phased",
        }),
      ));
    assertEquals(events.some((e) => e.kind === "error"), false);
    const run = findSpan(spans, "swamp.model.method.run");
    const prepare = findSpan(spans, "swamp.diagnostic.prepare");
    const setup = findSpan(spans, "swamp.model.method.setup");
    assert(isChildOf(prepare, run));
    assertEquals(prepare.attributes["swamp.outcome"], "ok");
    assert(isChildOf(setup, run));
    assert(spans.indexOf(prepare) < spans.indexOf(setup));
    for (const resolution of diagnosticPhases(spans, "type_resolution")) {
      assert(isChildOf(resolution, prepare));
    }
    assert(diagnosticPhases(spans, "type_resolution").length > 0);
    assertEquals(
      typeof prepare.attributes["swamp.phase.uncovered_ms"],
      "number",
    );
  });
});

Deno.test("modelMethodRun: a run that stops before setup ends prepare as an error", async () => {
  await withObservedSpans(async (spans) => {
    const events = await withDiagnosticArea("enrollment", () =>
      collect(
        modelMethodRun(
          createLibSwampContext(),
          directTypeDeps(ModelType.create("@myorg/known")),
          {
            modelIdOrName: "unknown",
            methodName: "run",
            inputs: {},
            lastEvaluated: false,
            typeArg: "@myorg/unknown",
            definitionName: "unknown",
          },
        ),
      ));
    assert(events.some((e) => e.kind === "error"));
    const prepare = findSpan(spans, "swamp.diagnostic.prepare");
    assertEquals(prepare.attributes["swamp.outcome"], "error");
    assertEquals(
      spans.some((s) => s.name === "swamp.model.method.setup"),
      false,
    );
  });
});

Deno.test("modelMethodRun: a consumer that stops on a preparation error still ends prepare as an error", async () => {
  await withObservedSpans(async (spans) => {
    await withDiagnosticArea("enrollment", async () => {
      // As the worker gateway consumes a run: it throws on the error event,
      // which closes the generator.
      await assertRejects(async () => {
        for await (
          const event of modelMethodRun(
            createLibSwampContext(),
            directTypeDeps(ModelType.create("@myorg/known")),
            {
              modelIdOrName: "unknown",
              methodName: "run",
              inputs: {},
              lastEvaluated: false,
              typeArg: "@myorg/unknown",
              definitionName: "unknown",
            },
          )
        ) {
          if (event.kind === "error") throw new Error("run failed");
        }
      });
    });
    const prepare = findSpan(spans, "swamp.diagnostic.prepare");
    assertEquals(prepare.attributes["swamp.outcome"], "error");
  });
});

Deno.test("modelMethodRun: a consumer that stops before setup ends prepare as cancelled", async () => {
  const type = ModelType.create("@myorg/stopped-model");
  await withObservedSpans(async (spans) => {
    await withDiagnosticArea("enrollment", async () => {
      for await (
        const _ of modelMethodRun(
          createLibSwampContext(),
          directTypeDeps(type),
          {
            modelIdOrName: "stopped",
            methodName: "run",
            inputs: {},
            lastEvaluated: false,
            typeArg: type.normalized,
            definitionName: "stopped",
          },
        )
      ) break;
    });
    const prepare = findSpan(spans, "swamp.diagnostic.prepare");
    assertEquals(prepare.attributes["swamp.outcome"], "cancelled");
  });
});

Deno.test("modelMethodRun: outside a diagnostic area it exports no phases", async () => {
  const type = ModelType.create("@myorg/quiet-model");
  await withObservedSpans(async (spans) => {
    await collect(
      modelMethodRun(createLibSwampContext(), directTypeDeps(type), {
        modelIdOrName: "quiet",
        methodName: "run",
        inputs: {},
        lastEvaluated: false,
        typeArg: type.normalized,
        definitionName: "quiet",
      }),
    );
    assertEquals(
      spans.filter((s) => s.name.startsWith("swamp.diagnostic.")).length,
      0,
    );
  });
});

function jsonHandle(
  name: string,
  content: string,
  recordedSize?: number,
): DataHandle {
  return {
    dataId: generateDataId(),
    name,
    specName: "item",
    kind: "resource" as const,
    version: 1,
    size: recordedSize ?? new TextEncoder().encode(content).length,
    tags: {},
    metadata: { contentType: "application/json" },
  } as DataHandle;
}

async function runWithResources(
  contents: Record<string, string>,
  capBytes?: number,
  recordedSize?: number,
): Promise<{ events: ModelMethodRunEvent[]; reads: string[] }> {
  const reads: string[] = [];
  const handles = Object.entries(contents).map(([name, content]) =>
    jsonHandle(name, content, recordedSize)
  );
  const deps = createTestDeps(
    createTestDefinition("test-model", "run"),
    createTestModelDef("run"),
  );
  deps.resourceAttributeCapBytes = capBytes;
  deps.dataRepo = {
    ...createFakeDataRepo(),
    getContent: (_type: ModelType, _id: string, name: string) => {
      reads.push(name);
      return Promise.resolve(new TextEncoder().encode(contents[name]));
    },
  } as unknown as ModelMethodRunDeps["dataRepo"];
  deps.createExecutionService = () => ({
    ...createFakeExecutionService(),
    executeWorkflow: async (
      _definition: unknown,
      _modelDef: unknown,
      _methodName: string,
      _context: unknown,
      options?: { onArgumentsValidated?: () => Promise<void> },
    ) => {
      await validatedArguments(options);
      return { dataHandles: handles };
    },
  });
  const events = await collect<ModelMethodRunEvent>(
    modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("test-model", "run"),
      skipAllReports: true,
    }),
  );
  return { events, reads };
}

Deno.test("modelMethodRun: a run under the attribute budget inlines every artifact's attributes", async () => {
  const { events } = await runWithResources({
    a: JSON.stringify({ n: 1 }),
    b: JSON.stringify({ n: 2 }),
  });
  const last = events.at(-1);
  assert(last?.kind === "completed");
  assertEquals(
    last.run.dataArtifacts.map((a) => [a.name, a.attributes]),
    [["a", { n: 1 }], ["b", { n: 2 }]],
  );
  assertEquals(
    last.run.dataArtifacts.some((a) => "attributesOmitted" in a),
    false,
  );
});

Deno.test("modelMethodRun: artifacts past the attribute budget are marked omitted and never read", async () => {
  const content = JSON.stringify({ blob: "x".repeat(40) });
  const { events, reads } = await runWithResources(
    { a: content, b: content, c: content },
    content.length + 1,
  );
  const last = events.at(-1);
  assert(last?.kind === "completed");
  assertEquals(last.run.status, "succeeded");
  const [a, b, c] = last.run.dataArtifacts;
  assertEquals(a.attributes, { blob: "x".repeat(40) });
  assertEquals(a.attributesOmitted, undefined);
  assertEquals([b.attributes, b.attributesOmitted], [undefined, true]);
  assertEquals([c.attributes, c.attributesOmitted], [undefined, true]);
  assertEquals(reads, ["a"]);
});

Deno.test("modelMethodRun: a JSON artifact recorded with size 0 is measured after its read rather than admitted free", async () => {
  const content = JSON.stringify({ blob: "x".repeat(40) });
  const { events, reads } = await runWithResources(
    { a: content, b: content, c: content },
    content.length + 1,
    0,
  );
  const last = events.at(-1);
  assert(last?.kind === "completed");
  assertEquals(
    last.run.dataArtifacts.map((a) => a.attributesOmitted === true),
    [false, true, true],
  );
  assertEquals(reads, ["a", "b"]);
});

Deno.test("methodExecutionFailed: a serve outage in the cause reports its datastore code and keeps the cause", () => {
  const unreachable = new ServeUnreachableError(
    "http://serve.test",
    "never",
    new Error("connection refused"),
  );
  const error = methodExecutionFailed(unreachable);
  assertEquals(error.code, "datastore_v3_serve_unreachable");
  assertEquals(error.cause, unreachable);
  assertEquals(
    methodExecutionFailed(new Error("boom")).code,
    "method_execution_failed",
  );
});

// deno-lint-ignore no-explicit-any
function createHandlesExecutionService(handles: DataHandle[]): any {
  return {
    executeWorkflow: async (
      _definition: unknown,
      _modelDef: unknown,
      _methodName: string,
      _context: unknown,
      options?: { onArgumentsValidated?: () => Promise<void> },
    ) => {
      await validatedArguments(options);
      return { dataHandles: handles };
    },
  };
}

Deno.test("modelMethodRun: a referenced log's artifact path is its resolved copy; other data keep their version directory", async () => {
  const definition = createTestDefinition("test-model", "run");
  const modelDef = createTestModelDef("run");
  const ref = {
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: TEST_MODEL_TYPE.normalized,
    modelId: definition.id,
    dataId: generateDataId(),
    name: "result",
    version: 1,
    sha256: "a".repeat(64),
    logicalSize: 10,
    logicalSha256: "b".repeat(64),
  } as const;
  const handles = [
    {
      dataId: generateDataId(),
      name: "result",
      specName: "result",
      kind: "resource" as const,
      version: 1,
      size: 42,
      tags: {},
      metadata: { contentType: "text/plain" },
    },
    {
      dataId: generateDataId(),
      name: "log",
      specName: "log",
      kind: "file" as const,
      version: 1,
      size: 42,
      tags: contentRefTags(ref),
      metadata: { contentType: "text/plain" },
    },
  ] as unknown as DataHandle[];
  const readable: string[] = [];
  const deps: ModelMethodRunDeps = {
    ...createTestDeps(definition, modelDef),
    createExecutionService: () => createHandlesExecutionService(handles),
    dataRepo: {
      ...createFakeDataRepo(),
      readablePath: (
        _type: ModelType,
        _modelId: string,
        dataName: string,
        version: number,
      ) => {
        readable.push(dataName);
        return Promise.resolve(`/copies/${dataName}-v${version}.log`);
      },
    },
  };
  const events = await collect<ModelMethodRunEvent>(
    modelMethodRun(
      createLibSwampContext(),
      deps,
      createTestInput("test-model", "run"),
    ),
  );
  const saved = events.flatMap((e) =>
    e.kind === "data_artifact_saved" ? [[e.name, e.path]] : []
  );
  assertEquals(saved, [
    ["result", "/data/result/v1"],
    ["log", "/copies/log-v1.log"],
  ]);
  assertEquals(readable, ["log"]);
});

Deno.test("methodExecutionFailed: a lifecycle refusal keeps its code; a thrown method body stays method_execution_failed", () => {
  for (
    const code of [
      "wrong_state",
      "lifecycle_changed",
      "lifecycle_invalid",
      "lifecycle_transition_lost",
      "lifecycle_remote_unsupported",
    ]
  ) {
    assertEquals(
      methodExecutionFailed(new UserError("refused", code)).code,
      code,
    );
  }
  assertEquals(
    methodExecutionFailed(new Error("boom")).code,
    "method_execution_failed",
  );
  assertEquals(
    methodExecutionFailed(new UserError("x", "some_other_code")).code,
    "method_execution_failed",
  );
});

function directRunHarness(relookup?: () => Definition | null) {
  const steps: string[] = [];
  let saved: Definition | null = null;
  let locked = false;
  let inScope = false;
  const base = createTestDeps(null, createTestModelDef("run"));
  const deps: ModelMethodRunDeps = {
    ...base,
    createExecutionService: () => ({
      ...base.createExecutionService(),
      executeWorkflow: () => {
        steps.push(inScope ? "method under lock" : "method");
        return Promise.resolve({ dataHandles: [] });
      },
    }),
    lookupDefinition: () => {
      const definition = locked && relookup ? relookup() : saved;
      return Promise.resolve(
        definition ? { definition, type: TEST_MODEL_TYPE } : null,
      );
    },
    authorizeRunOnlyArgs: () => {},
    createAndSaveDefinition: (_type, definition) => {
      steps.push("create");
      saved = definition;
      return Promise.resolve();
    },
    getDefinitionPath: (_type, id) => `/tmp/auto/${id}.yaml`,
    createEvaluationService: () => {
      steps.push("evaluate");
      return base.createEvaluationService();
    },
    lockResolved: ({ modelId, name }) => {
      steps.push(`lock ${name} ${modelId === saved?.id}`);
      locked = true;
      return Promise.resolve(async (fn) => {
        inScope = true;
        try {
          return await fn();
        } finally {
          inScope = false;
        }
      });
    },
  };
  const run = () =>
    collect(modelMethodRun(createLibSwampContext(), deps, {
      ...createTestInput("fresh", "run"),
      typeArg: TEST_MODEL_TYPE.normalized,
      definitionName: "fresh",
    }));
  return { steps, run };
}

Deno.test("modelMethodRun: a direct run locks what it created before evaluating it, and runs the method under that lock", async () => {
  const { steps, run } = directRunHarness();
  const events = await run();
  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(steps, [
    "create",
    "lock fresh true",
    "evaluate",
    "method under lock",
  ]);
});

for (
  const [what, relookup] of [
    ["removed", () => null],
    [
      "created again",
      () =>
        Definition.create({ name: "fresh", type: TEST_MODEL_TYPE.normalized }),
    ],
  ] as const
) {
  Deno.test(`modelMethodRun: a direct run whose behavior was ${what} before its lock is refused, never run`, async () => {
    const { steps, run } = directRunHarness(relookup);
    const last = (await run()).at(-1);
    assertEquals(
      last?.kind === "error" ? last.error.code : last?.kind,
      "definition_changed_under_lock",
    );
    assertEquals(steps, ["create", "lock fresh true"]);
  });
}

Deno.test("modelMethodRun: a caller that decides saves but not run-only arguments has them refused", async () => {
  const existing = Definition.create({
    name: "my-instance",
    globalArguments: { region: "us" },
  });
  const { deps, saved } = guardedSaveFixture(existing);
  deps.definitionRepo.isAutoDefinition = () => Promise.resolve(false);
  const { events, asked } = await runGuarded(deps, "eu-secret-value", true);
  assertEquals(asked, []);
  assertEquals(saved, []);
  const last = events[events.length - 1];
  assert(last.kind === "error");
  assertEquals(last.error.code, "unauthorized");
  assertStringIncludes(last.error.message, "use other global arguments");
  assertEquals(last.error.message.includes("eu-secret-value"), false);
  assertEquals(events.some((event) => event.kind === "executing"), false);
});

Deno.test("modelMethodRun: a replay does not claim the arguments given with it", async () => {
  const existing = Definition.create({
    name: "my-instance",
    globalArguments: { region: "us" },
  });
  const { deps } = guardedSaveFixture(existing);
  deps.definitionRepo.isAutoDefinition = () => Promise.resolve(false);
  let asked = 0;
  deps.authorizeRunOnlyArgs = () => {
    asked++;
  };
  for (const lastEvaluated of [false, true]) {
    const events = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "my-instance",
        methodName: "run",
        inputs: { region: "eu" },
        lastEvaluated,
        typeArg: "@myorg/save-guarded-model",
        definitionName: "my-instance",
      }),
    );
    assertEquals(
      events.some((event) => event.kind === "global_args_run_only"),
      !lastEvaluated,
    );
  }
  assertEquals(asked, 1);
});

Deno.test("modelMethodRun: the recorded hash is of the stored form of an argument given for one run", async () => {
  const existing = Definition.create({
    name: "my-instance",
    globalArguments: { region: "us" },
  });
  const { deps } = guardedSaveFixture(existing);
  deps.definitionRepo.isAutoDefinition = () => Promise.resolve(false);
  const outputs: ModelOutput[] = [];
  deps.outputRepo.save = (_type, _method, output) => {
    outputs.push(output);
    return Promise.resolve();
  };
  const region = "${{ github.sha }}";
  await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: "my-instance",
      methodName: "run",
      inputs: { region },
      literalInputs: true,
      lastEvaluated: false,
      typeArg: "@myorg/save-guarded-model",
      definitionName: "my-instance",
    }),
  );
  const storedForm = Definition.fromData(existing.toData());
  storedForm.setGlobalArgument("region", literalOccurrence(region));
  assertEquals(
    outputs[0].provenance.definitionHash,
    await storedForm.computeHash(),
  );
  assertEquals(outputs[0].provenance.runOnlyArguments, ["region"]);
});
