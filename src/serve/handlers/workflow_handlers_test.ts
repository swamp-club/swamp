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

import { RunIndexSnapshot } from "../../domain/workflows/run_index_snapshot.ts";
import type { WorkflowRunSummary } from "../../domain/workflows/workflow_run_summary.ts";
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import type { AuditEvent } from "../../domain/serve_audit/audit_event.ts";
import { dirname, isAbsolute, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { ProcessRuntime } from "../../infrastructure/runtime/process_runtime.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { workflowDefinitionCacheStatsForTesting } from "../../infrastructure/persistence/workflow_definition_cache.ts";
import { ExtensionWorkflowRepository } from "../../infrastructure/persistence/extension_workflow_repository.ts";
import { CompositeWorkflowRepository } from "../../infrastructure/persistence/composite_workflow_repository.ts";
import { createConditionEvaluator } from "../../domain/access/policy_snapshot_loader.ts";
import {
  applyTriggerOverrides,
  handleWorkflowApprovals,
  handleWorkflowCancel,
  handleWorkflowCreate,
  handleWorkflowDelete,
  handleWorkflowEdit,
  handleWorkflowGet,
  handleWorkflowHistoryGet,
  handleWorkflowHistoryLogs,
  handleWorkflowRunSearch,
  handleWorkflowRunSummary,
  handleWorkflowSearch as searchWithRealConfig,
  handleWorkflowTriggerGet,
  handleWorkflowTriggerSet,
  handleWorkflowValidate,
  windingDownDecisionRuns,
  WORKFLOW_RUN_SEARCH_DEFAULT_LIMIT,
} from "./workflow_handlers.ts";
import "../../domain/models/models.ts";
import {
  findSpan,
  isChildOf,
  type ReadableSpan,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { SpanStatusCode } from "../../infrastructure/tracing/mod.ts";
import { traceWebSocketRequest } from "../ws_request_span.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import { cancelAndSettle } from "../../domain/workflows/abort_settlement.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { nestedChain } from "../../domain/workflows/nested_run_test_helpers.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { createSyncGate, withSyncGate } from "../sync_gate.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import {
  SEARCH_SCAN_SHARE,
  withScanPermit,
} from "../../infrastructure/persistence/scan_permits.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { DefinitionIdIndex } from "../../infrastructure/persistence/definition_id_index.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { createCatalogStore } from "../../infrastructure/persistence/repository_factory.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import type { ConnectionContext } from "./shared.ts";
import type { ServeAuthConfig } from "../../domain/access/serve_auth_config.ts";
import type { Principal } from "../../domain/access/principal.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import type { PolicySnapshotLoader } from "../../domain/access/policy_snapshot_loader.ts";
import type { Grant } from "../../domain/models/access/grant_model.ts";
import {
  GrantBasedAccessDecisionService,
  type GrantBasedAccessDecisionServiceOptions,
} from "../../domain/access/grant_based_access_decision_service.ts";
import {
  readServeConfigFile,
  type ServeConfigFile,
  type TriggerOverrideEntry,
  writeServeConfigFile,
} from "../serve_config.ts";
import type { TriggerOverride } from "../../libswamp/workflows/scheduled_execution.ts";
import { type ActiveRun, ActiveRunRegistry } from "../active_run_registry.ts";
import { RunEventBuffer } from "../run_event_buffer.ts";
import { SUSPENDED_RUN_BUSY_MESSAGE } from "../suspended_run_cancel.ts";
import { createSocketSubscriber, subscribeUntilDetach } from "./shared.ts";
import { redactingFor } from "./nested_run_redaction.ts";
import {
  type CompletedRunSlot,
  dataAttributesFor,
  runStreamFor,
} from "./run_data_attributes.ts";
import { toRunData } from "../../libswamp/workflows/run.ts";
import { serializeEvent } from "../serializer.ts";
import { RunSensitiveValues } from "../../domain/secrets/run_sensitive_values.ts";
import { SecretBagRegistry } from "../../domain/vaults/secret_bag_registry.ts";

// a search resolves every workspace in the registry, so never the developer's own
const handleWorkflowSearch = (
  ...args: Parameters<typeof searchWithRealConfig>
) =>
  withMockedEnv(
    { SWAMP_CONFIG_DIR: join("/nonexistent", crypto.randomUUID()) },
    () => searchWithRealConfig(...args),
  );

function makeWorkflowRepo(
  workflows: Map<string, Workflow>,
): WorkflowRepository {
  return {
    findByName: (name: string) => Promise.resolve(workflows.get(name) ?? null),
    findById: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    save: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  } as unknown as WorkflowRepository;
}

Deno.test("applyTriggerOverrides: calls updateTriggerOverrides with overrides from config", async () => {
  let capturedOverrides: ReadonlyMap<string, TriggerOverride> | undefined;
  const ctx = {
    scheduledExecution: {
      updateTriggerOverrides: (
        overrides: ReadonlyMap<string, TriggerOverride>,
      ) => {
        capturedOverrides = overrides;
        return Promise.resolve(1);
      },
    },
  } as unknown as ConnectionContext;

  const config: ServeConfigFile = {
    triggers: {
      "daily-report": { schedule: "0 8 * * 1-5" },
      "scan-cves": { schedule: "0 3 * * *", inputs: { channel: "#sec" } },
    },
  };

  await applyTriggerOverrides(ctx, config);

  assertEquals(capturedOverrides?.size, 2);
  assertEquals(capturedOverrides?.get("daily-report"), {
    schedule: "0 8 * * 1-5",
  });
  assertEquals(capturedOverrides?.get("scan-cves"), {
    schedule: "0 3 * * *",
    inputs: { channel: "#sec" },
  });
});

Deno.test("applyTriggerOverrides: passes empty map when config has no triggers", async () => {
  let capturedOverrides: ReadonlyMap<string, TriggerOverride> | undefined;
  const ctx = {
    scheduledExecution: {
      updateTriggerOverrides: (
        overrides: ReadonlyMap<string, TriggerOverride>,
      ) => {
        capturedOverrides = overrides;
        return Promise.resolve(0);
      },
    },
  } as unknown as ConnectionContext;

  await applyTriggerOverrides(ctx, {});

  assertEquals(capturedOverrides?.size, 0);
});

Deno.test("applyTriggerOverrides: skips when scheduledExecution is undefined", async () => {
  const ctx = {} as unknown as ConnectionContext;
  await applyTriggerOverrides(ctx, {
    triggers: { w: { schedule: "* * * * *" } },
  });
});

Deno.test("applyTriggerOverrides: catches and logs errors from updateTriggerOverrides", async () => {
  const ctx = {
    scheduledExecution: {
      updateTriggerOverrides: () => {
        return Promise.reject(new Error("scheduler boom"));
      },
    },
  } as unknown as ConnectionContext;

  await applyTriggerOverrides(ctx, {
    triggers: { w: { schedule: "* * * * *" } },
  });
});

interface SentFrame {
  type: string;
  payload?: {
    data: { results?: Array<Record<string, unknown>> };
    total?: number;
    since?: string;
    oldestStartedAt?: string;
  };
  error?: { code: string };
}

function makeSearchSocket(): { socket: WebSocket; frames: SentFrame[] } {
  const frames: SentFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => frames.push(JSON.parse(data)),
  } as unknown as WebSocket;
  return { socket, frames };
}

const searchAuthBase: Omit<ServeAuthConfig, "mode"> = {
  admins: [],
  allowedCollectives: [],
  allowedUsers: [],
  oauthProvider: "",
  groupsField: "",
  restrictedModelTypes: [],
  restrictedCommands: [],
  approveRequiresExplicitGrant: false,
  signalRequiresExplicitGrant: false,
  tagRequiresExplicitGrant: false,
  stepsRequireExplicitGrant: false,
};

const searchPrincipal: Principal = { kind: "user", id: "reader" };

function readGrant(id: string, pattern: string): Grant {
  return {
    id,
    effect: "allow",
    state: "active",
    source: "method",
    subject: { kind: "user", name: "reader" },
    actions: ["read"],
    resource: { kind: "workflow", pattern },
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

function makeSearchCtx(
  grants?: Grant[],
  runsPerWorkflow = 1,
  workflowCount = 5,
  guided: readonly number[] = [],
  decorate: (i: number) => Record<string, unknown> = () => ({}),
  definitions: { definition: Definition; type: ModelType }[] = [],
): ConnectionContext {
  const workflows = Array.from(
    { length: workflowCount },
    (_, i) =>
      Workflow.fromData(
        {
          id: crypto.randomUUID(),
          name: `wf-${i}`,
          version: 1,
          jobs: [{
            name: "main",
            steps: Array.from({ length: i + 1 }, (_, k) => ({
              name: `s${k}`,
              task: { type: "manual_approval", prompt: "go?" },
            })),
          }],
          ...(guided.includes(i) &&
            { guidance: { description: `use wf-${i}`, body: "body" } }),
          ...decorate(i),
        } as unknown as Parameters<typeof Workflow.fromData>[0],
      ),
  );
  const ctx: Record<string, unknown> = {
    repoDir: join(
      Deno.cwd(),
      "unregistered-repo-for-search",
      crypto.randomUUID(),
    ),
    authConfig: { ...searchAuthBase, mode: grants ? "token" : "none" },
    repoContext: {
      definitionRepo: {
        findAllGlobal: () => Promise.resolve(definitions),
        findAllIncludingAutoGlobal: () => Promise.resolve(definitions),
      },
      workflowRepo: {
        findAll: () => Promise.resolve(workflows),
        findById: (id: string) =>
          Promise.resolve(workflows.find((w) => w.id === id) ?? null),
        findByName: (name: string) =>
          Promise.resolve(workflows.find((w) => w.name === name) ?? null),
      },
      workflowRunRepo: {
        runIndexSnapshot: (workflowId: string) => {
          const i = workflows.findIndex((w) => w.id === workflowId);
          return Promise.resolve(RunIndexSnapshot.of(
            Array.from({ length: runsPerWorkflow }, (_, r) => ({
              id: crypto.randomUUID(),
              workflowId,
              workflowName: workflows[i].name,
              status: "succeeded",
              startedAt: new Date(Date.UTC(2026, 0, 10 - i, 0, 0, r)),
              tags: {},
              inputs: {},
            })),
          ));
        },
      },
    },
  };
  if (grants) {
    const snapshot = new PolicySnapshot(grants, []);
    ctx.policySnapshotLoader = {
      snapshot,
      decisionService: new GrantBasedAccessDecisionService(snapshot),
    } as unknown as PolicySnapshotLoader;
  }
  return ctx as unknown as ConnectionContext;
}

function names(frame: SentFrame, key: string): unknown[] {
  return (frame.payload?.data.results ?? []).map((r) => r[key]);
}

Deno.test("handleWorkflowSearch: pages with offset and limit and reports total", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowSearch(
    socket,
    makeSearchCtx(),
    "req-1",
    new AbortController(),
    null,
    { offset: 1, limit: 2 },
  );

  assertEquals(frames.length, 1);
  assertEquals(names(frames[0], "name"), ["wf-1", "wf-2"]);
  assertEquals(names(frames[0], "stepCount"), [2, 3]);
  assertEquals(frames[0].payload?.total, 5);
});

Deno.test("handleWorkflowSearch: returns every workflow when no limit is sent", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowSearch(
    socket,
    makeSearchCtx(),
    "req-2",
    new AbortController(),
    null,
  );

  assertEquals(names(frames[0], "name").length, 5);
  assertEquals(frames[0].payload?.total, 5);
});

Deno.test("handleWorkflowSearch: pages after authorization so hidden workflows do not shorten a page", async () => {
  const { socket, frames } = makeSearchSocket();
  const ctx = makeSearchCtx([
    readGrant("g0", "wf-0"),
    readGrant("g2", "wf-2"),
    readGrant("g3", "wf-3"),
  ]);
  await handleWorkflowSearch(
    socket,
    ctx,
    "req-3",
    new AbortController(),
    searchPrincipal,
    { offset: 0, limit: 2 },
  );

  assertEquals(names(frames[0], "name"), ["wf-0", "wf-2"]);
  assertEquals(frames[0].payload?.total, 3);
});

Deno.test("handleWorkflowSearch: a second search with grants on builds no workflow from unchanged files, and replies the same", async () => {
  await new ProcessRuntime(crypto.randomUUID()).run(async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
    try {
      const ctx = makeSearchCtx([
        readGrant("g0", "wf-0"),
        readGrant("g2", "wf-2"),
      ]) as unknown as { repoContext: Record<string, unknown> };
      const shown = await (ctx.repoContext.workflowRepo as {
        findAll(): Promise<Workflow[]>;
      }).findAll();
      const repo = new YamlWorkflowRepository(dir);
      for (const workflow of shown) await repo.save(workflow);
      ctx.repoContext.workflowRepo = repo;

      const search = async () => {
        const { socket, frames } = makeSearchSocket();
        await handleWorkflowSearch(
          socket,
          ctx as unknown as ConnectionContext,
          "req-cache",
          new AbortController(),
          searchPrincipal,
        );
        return frames[0];
      };
      const first = await search();
      const keptAfterFirst = workflowDefinitionCacheStatsForTesting().kept;
      const second = await search();

      assertEquals(names(second, "name"), ["wf-0", "wf-2"]);
      assertEquals(second.payload, first.payload);
      assertEquals(
        workflowDefinitionCacheStatsForTesting().kept,
        keptAfterFirst,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

const QUERY_DECOR: Record<number, Record<string, unknown>> = {
  0: { description: "Deploy the web tier", tags: { team: "platform" } },
  1: {
    description: "Deploy the database",
    jobs: [{
      name: "main",
      steps: [{
        name: "make",
        task: {
          type: "model_method",
          modelIdOrName: "db-server",
          methodName: "create",
        },
      }],
    }],
  },
  2: { description: "Back up the web tier" },
  3: {
    description: "Deploy web caches",
    jobs: [{
      name: "main",
      steps: [{
        name: "make",
        task: {
          type: "model_method",
          modelIdOrName: "db-server",
          methodName: "warm",
        },
      }],
    }],
  },
};

async function searchFor(
  payload: Record<string, unknown>,
  grants?: Grant[],
): Promise<SentFrame> {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowSearch(
    socket,
    makeSearchCtx(grants, 1, 5, [], (i) => QUERY_DECOR[i] ?? {}),
    "req-q",
    new AbortController(),
    grants ? searchPrincipal : null,
    payload,
  );
  assertEquals(frames.length, 1);
  return frames[0];
}

Deno.test("handleWorkflowSearch: a multi-word query needs every word, in any order", async () => {
  const frame = await searchFor({ query: "web deploy" });
  assertEquals(names(frame, "name"), ["wf-0", "wf-3"]);
  assertEquals(frame.payload?.total, 2);
});

Deno.test("handleWorkflowSearch: a quoted term matches as one phrase", async () => {
  const frame = await searchFor({ query: '"the web tier"' });
  assertEquals(names(frame, "name"), ["wf-0", "wf-2"]);
  assertEquals(
    names(await searchFor({ query: '"web the"' }), "name"),
    [],
  );
});

Deno.test("handleWorkflowSearch: uses: and tag: filter, and results carry references and tags", async () => {
  const frame = await searchFor({ query: "uses:db-server" });
  assertEquals(names(frame, "name"), ["wf-1", "wf-3"]);
  assertEquals(names(frame, "references")[0], {
    definitions: ["db-server"],
    types: [],
    workflows: [],
  });
  const tagged = await searchFor({ query: "tag:team=platform" });
  assertEquals(names(tagged, "name"), ["wf-0"]);
  assertEquals(names(tagged, "tags"), [{ team: "platform" }]);
});

Deno.test("handleWorkflowSearch: uses:<type> reaches a definition's type only when the reader may read the definition", async () => {
  const callsDefinition = (i: number) => ({
    jobs: [{
      name: "main",
      steps: [{
        name: "s",
        task: {
          type: "model_method",
          modelIdOrName: i === 0 ? "secret-db" : "open-db",
          methodName: "get",
        },
      }],
    }],
  });
  const definitions = [
    { name: "secret-db", type: "@swamp/aws/rds" },
    { name: "open-db", type: "command/shell" },
  ].map(({ name, type }) => ({
    definition: Definition.create({ name }),
    type: ModelType.create(type),
  }));
  const modelGrant = (pattern: string): Grant => ({
    ...readGrant(`model-${pattern}`, pattern),
    resource: { kind: "model", pattern },
  });
  const search = async (query: string, grants: Grant[]) => {
    const { socket, frames } = makeSearchSocket();
    await handleWorkflowSearch(
      socket,
      makeSearchCtx(grants, 1, 2, [], callsDefinition, definitions),
      "req-types",
      new AbortController(),
      searchPrincipal,
      { query },
    );
    return frames[0];
  };

  const narrow = [readGrant("wf", "*"), modelGrant("open-*")];
  assertEquals(names(await search("uses:@swamp/aws/rds", narrow), "name"), []);
  const narrowed = await search("uses:command", narrow);
  assertEquals(names(narrowed, "name"), ["wf-1"]);
  assertEquals(names(narrowed, "typesFromDefinitions"), [["command/shell"]]);

  const wide = [readGrant("wf", "*"), modelGrant("*")];
  assertEquals(names(await search("uses:@swamp/aws/rds", wide), "name"), [
    "wf-0",
  ]);
});

Deno.test("handleWorkflowSearch: only a uses: query reads definitions and authorizes them", async () => {
  const definitions = [{
    definition: Definition.create({ name: "open-db" }),
    type: ModelType.create("command/shell"),
  }];
  const callsDefinition = () => ({
    jobs: [{
      name: "main",
      steps: [{
        name: "s",
        task: {
          type: "model_method",
          modelIdOrName: "open-db",
          methodName: "get",
        },
      }],
    }],
  });
  const grants: Grant[] = [readGrant("wf", "*"), {
    ...readGrant("model-all", "*"),
    resource: { kind: "model", pattern: "*" },
  }];
  const search = async (payload: Record<string, unknown>) => {
    const ctx = makeSearchCtx(grants, 1, 2, [0], callsDefinition, definitions);
    const work = { definitionReads: 0, modelDecisions: 0 };
    const repo = ctx.repoContext.definitionRepo as unknown as Record<
      "findAllGlobal" | "findAllIncludingAutoGlobal",
      () => Promise<unknown>
    >;
    for (
      const method of ["findAllGlobal", "findAllIncludingAutoGlobal"] as const
    ) {
      const read = repo[method];
      repo[method] = () => {
        work.definitionReads++;
        return read();
      };
    }
    const service = ctx.policySnapshotLoader!.decisionService;
    for (const method of ["decide", "explain"] as const) {
      const decide = service[method].bind(service) as (
        ...args: Parameters<typeof service.decide>
      ) => unknown;
      (service as unknown as Record<string, unknown>)[method] = (
        ...args: Parameters<typeof service.decide>
      ) => {
        if (args[2].kind === "model") work.modelDecisions++;
        return decide(...args);
      };
    }
    const { socket, frames } = makeSearchSocket();
    await handleWorkflowSearch(
      socket,
      ctx,
      "req-work",
      new AbortController(),
      searchPrincipal,
      payload,
    );
    return { frame: frames[0], work };
  };

  for (
    const payload of [
      {},
      { query: "wf-1" },
      { query: "tag:team=platform" },
      { hasGuidance: true },
    ]
  ) {
    const { frame, work } = await search(payload);
    assertEquals(work, { definitionReads: 0, modelDecisions: 0 });
    for (const types of names(frame, "typesFromDefinitions")) {
      assertEquals(types, undefined);
    }
  }

  const { frame, work } = await search({ query: "uses:command" });
  assertEquals(work.definitionReads > 0, true);
  assertEquals(work.modelDecisions > 0, true);
  assertEquals(names(frame, "name"), ["wf-0", "wf-1"]);
  assertEquals(names(frame, "typesFromDefinitions"), [
    ["command/shell"],
    ["command/shell"],
  ]);
});

Deno.test("handleWorkflowSearch: total counts matches the reader may see, before paging", async () => {
  const frame = await searchFor(
    { query: "uses:db-server deploy", offset: 0, limit: 1 },
    [readGrant("g1", "wf-1"), readGrant("g3", "wf-3")],
  );
  assertEquals(names(frame, "name"), ["wf-1"]);
  assertEquals(frame.payload?.total, 2);
  const hidden = await searchFor(
    { query: "uses:db-server" },
    [readGrant("g1", "wf-1")],
  );
  assertEquals(names(hidden, "name"), ["wf-1"]);
  assertEquals(hidden.payload?.total, 1);
});

Deno.test("handleWorkflowSearch: workspace: matches nothing in an unregistered repo", async () => {
  const frame = await searchFor({ query: "workspace:anything" });
  assertEquals(names(frame, "name"), []);
  assertEquals(frame.payload?.total, 0);
});

Deno.test("handleWorkflowRunSearch: pages newest-first runs and reports total beside data", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSearch(
    socket,
    makeSearchCtx(),
    "req-4",
    new AbortController(),
    null,
    { offset: 2, limit: 2 },
  );

  assertEquals(frames.length, 1);
  assertEquals(names(frames[0], "workflowName"), ["wf-2", "wf-3"]);
  assertEquals(frames[0].payload?.total, 5);
  assertEquals("total" in (frames[0].payload?.data ?? {}), false);
  assertEquals("since" in (frames[0].payload ?? {}), false);
  assertEquals("oldestStartedAt" in (frames[0].payload ?? {}), false);
});

Deno.test("handleWorkflowRunSearch: with since, sends it and the oldest match's start beside total", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSearch(
    socket,
    makeSearchCtx(),
    "req-window",
    new AbortController(),
    null,
    { since: "2026-01-07T00:00:00Z", limit: 1 },
  );

  assertEquals(names(frames[0], "workflowName"), ["wf-0"]);
  assertEquals(frames[0].payload?.total, 4);
  assertEquals(frames[0].payload?.since, "2026-01-07T00:00:00.000Z");
  assertEquals(
    frames[0].payload?.oldestStartedAt,
    "2026-01-07T00:00:00.000Z",
  );
  assertEquals("oldestStartedAt" in (frames[0].payload?.data ?? {}), false);
});

Deno.test("handleWorkflowRunSearch: pages after authorization", async () => {
  const { socket, frames } = makeSearchSocket();
  const ctx = makeSearchCtx([
    readGrant("g1", "wf-1"),
    readGrant("g3", "wf-3"),
    readGrant("g4", "wf-4"),
  ]);
  await handleWorkflowRunSearch(
    socket,
    ctx,
    "req-5",
    new AbortController(),
    searchPrincipal,
    { offset: 1, limit: 5 },
  );

  assertEquals(names(frames[0], "workflowName"), ["wf-3", "wf-4"]);
  assertEquals(frames[0].payload?.total, 3);
});

Deno.test("handleWorkflowRunSearch: applies the default limit when none is sent", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSearch(
    socket,
    makeSearchCtx(undefined, 101),
    "req-6",
    new AbortController(),
    null,
  );

  assertEquals(
    names(frames[0], "runId").length,
    WORKFLOW_RUN_SEARCH_DEFAULT_LIMIT,
  );
  assertEquals(frames[0].payload?.total, 505);
});

Deno.test("handleWorkflowSearch: page two of fifty starts at the fifty-first workflow", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowSearch(
    socket,
    makeSearchCtx(undefined, 1, 120),
    "req-page-2",
    new AbortController(),
    null,
    { limit: 50, offset: 50 },
  );

  assertEquals(frames.length, 1);
  const page = names(frames[0], "name");
  assertEquals(page.length, 50);
  assertEquals(page[0], "wf-50");
  assertEquals(page[49], "wf-99");
  assertEquals(frames[0].payload?.total, 120);
});

Deno.test("handleWorkflowRunSearch: workflows, until and triggerSource filter before paging", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSearch(
    socket,
    makeSearchCtx(undefined, 3),
    "req-run-filters",
    new AbortController(),
    null,
    {
      workflows: ["wf-1", "wf-3", "wf-4"],
      until: "2026-01-09T00:00:00Z",
      limit: 2,
    },
  );

  assertEquals(names(frames[0], "workflowName"), ["wf-3", "wf-3"]);
  assertEquals(frames[0].payload?.total, 6);

  const sourced = makeSearchSocket();
  await handleWorkflowRunSearch(
    sourced.socket,
    makeSearchCtx(),
    "req-run-source",
    new AbortController(),
    null,
    { triggerSource: "schedule" },
  );
  assertEquals(sourced.frames[0].payload?.total, 0);
});

interface SummaryFrame {
  type: string;
  payload?: {
    data: {
      totals: Record<string, number>;
      workflows: Array<{ workflowName: string; runs: number; recent: [] }>;
      timeline?: Array<{ start: string; runs: number }>;
      oldestStartedAt?: string;
    };
  };
  error?: { code: string; details?: { reason?: string } };
}

Deno.test("handleWorkflowRunSummary: counts every run per workflow, with a timeline", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSummary(
    socket,
    makeSearchCtx(undefined, 3),
    "req-summary",
    new AbortController(),
    null,
    { timeline: true, recentLimit: 2 },
  );

  const frame = frames[0] as unknown as SummaryFrame;
  assertEquals(frame.type, "workflow.run.summary");
  const data = frame.payload!.data;
  assertEquals(data.totals.runs, 15);
  assertEquals(data.totals.succeeded, 15);
  assertEquals(data.totals.workflows, 5);
  assertEquals(data.workflows.map((w) => w.workflowName), [
    "wf-0",
    "wf-1",
    "wf-2",
    "wf-3",
    "wf-4",
  ]);
  assertEquals(data.workflows.map((w) => w.recent.length), [2, 2, 2, 2, 2]);
  assertEquals(data.timeline?.reduce((n, b) => n + b.runs, 0), 15);
});

Deno.test("handleWorkflowRunSummary: unreadable workflows never reach totals or the timeline", async () => {
  const { socket, frames } = makeSearchSocket();
  const ctx = makeSearchCtx(
    [readGrant("g1", "wf-1"), readGrant("g3", "wf-3")],
    2,
  );
  await handleWorkflowRunSummary(
    socket,
    ctx,
    "req-summary-auth",
    new AbortController(),
    searchPrincipal,
    { timeline: true },
  );

  const data = (frames[0] as unknown as SummaryFrame).payload!.data;
  assertEquals(data.totals.runs, 4);
  assertEquals(data.totals.workflows, 2);
  assertEquals(data.workflows.map((w) => w.workflowName), ["wf-1", "wf-3"]);
  assertEquals(data.timeline?.map((b) => b.start), [
    "2026-01-07T00:00:00.000Z",
    "2026-01-09T00:00:00.000Z",
  ]);
});

Deno.test("handleWorkflowRunSummary: since, until and workflows narrow the counts", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSummary(
    socket,
    makeSearchCtx(),
    "req-summary-window",
    new AbortController(),
    null,
    {
      since: "2026-01-07T00:00:00Z",
      until: "2026-01-10T00:00:00Z",
      workflows: ["wf-0", "wf-1", "wf-4"],
    },
  );

  const data = (frames[0] as unknown as SummaryFrame).payload!.data;
  assertEquals(data.workflows.map((w) => w.workflowName), ["wf-1"]);
  assertEquals(data.totals.runs, 1);
  assertEquals(data.oldestStartedAt, "2026-01-09T00:00:00.000Z");
  assertEquals(data.timeline, undefined);
});

Deno.test("handleWorkflowRunSummary: an unreadable time is refused as validation_failed", async () => {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSummary(
    socket,
    makeSearchCtx(),
    "req-summary-bad",
    new AbortController(),
    null,
    { since: "whenever" },
  );

  const frame = frames[0] as unknown as SummaryFrame;
  assertEquals(frame.error?.code, "workflow_run_summary_failed");
  assertEquals(frame.error?.details?.reason, "validation_failed");
});

const HISTORY_MODEL_TYPE = "command/shell";
const WRITER_ID = "0b8a3c1e-4f1d-4c7a-9a55-000000000001";
const SECRETS_ID = "0b8a3c1e-4f1d-4c7a-9a55-000000000002";

async function withHistoryRepo(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function historyResource(name: string, modelId: string, modelName: string) {
  return {
    id: `data-${name}`,
    name,
    version: 1,
    modelType: HISTORY_MODEL_TYPE,
    modelId,
    modelName,
    specName: "result",
    contentType: "application/json",
    tags: {},
    attributes: null,
    content: null,
  };
}

async function seedHistoryRun(
  dir: string,
  recordSize?: number,
): Promise<Workflow> {
  const workflow = Workflow.create({
    name: "history-wf",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "write",
            task: StepTask.model("writer", "execute"),
          }),
        ],
      }),
    ],
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const step = job.getStep("write")!;
  step.start();
  // the run record requires uuid data ids on artifacts
  const dataIds = { record: crypto.randomUUID(), token: crypto.randomUUID() };
  if (recordSize !== undefined) {
    for (const [name, dataId] of Object.entries(dataIds)) {
      step.addDataArtifact({ dataId, name, version: 1, tags: {} });
    }
  }
  step.succeed({
    type: "model_method",
    model: "writer",
    method: "execute",
    resources: {
      result: {
        record: {
          ...historyResource("record", WRITER_ID, "writer"),
          ...(recordSize !== undefined
            ? { id: dataIds.record, size: recordSize }
            : {}),
        },
        token: {
          ...historyResource("token", SECRETS_ID, "secrets"),
          ...(recordSize !== undefined ? { id: dataIds.token } : {}),
        },
      },
    },
  });
  job.succeed();
  run.complete();
  await new YamlWorkflowRunRepository(dir).save(workflow.id, run);

  const catalogStore = createCatalogStore(dir);
  try {
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalogStore,
    );
    const contents: Array<[string, string, Record<string, unknown>]> = [
      [WRITER_ID, "record", { stdout: "hello" }],
      [SECRETS_ID, "token", { apiKey: "not-for-you" }],
    ];
    for (const [modelId, name, attributes] of contents) {
      const path = dataRepo.getContentPath(
        ModelType.create(HISTORY_MODEL_TYPE),
        modelId,
        name,
        1,
      );
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(path, JSON.stringify(attributes));
    }
  } finally {
    catalogStore.close();
  }
  return workflow;
}

function makeHistoryCtx(
  dir: string,
  workflow: Workflow,
  grants?: Grant[],
): ConnectionContext {
  const definitionNames: Record<string, string> = {
    [WRITER_ID]: "writer",
    [SECRETS_ID]: "secrets",
  };
  const ctx: Record<string, unknown> = {
    repoDir: dir,
    authConfig: { ...searchAuthBase, mode: grants ? "token" : "none" },
    repoContext: {
      workflowRepo: makeWorkflowRepo(new Map([[workflow.name, workflow]])),
      definitionRepo: {
        findByNameGlobal: () => Promise.resolve(null),
        findById: (_type: unknown, id: string) =>
          Promise.resolve(
            definitionNames[id]
              ? { name: definitionNames[id], tags: {} }
              : null,
          ),
        findAllGlobal: () =>
          Promise.resolve(
            Object.entries(definitionNames).map(([id, name]) => ({
              definition: { id, name, tags: {} },
              type: { normalized: "command/shell" },
            })),
          ),
      },
    },
  };
  if (grants) {
    const snapshot = new PolicySnapshot(grants, []);
    ctx.policySnapshotLoader = {
      snapshot,
      decisionService: new GrantBasedAccessDecisionService(snapshot),
    } as unknown as PolicySnapshotLoader;
  }
  return ctx as unknown as ConnectionContext;
}

function grantFor(id: string, kind: string, pattern: string): Grant {
  return {
    ...readGrant(id, pattern),
    resource: { kind, pattern },
  } as Grant;
}

interface HistoryFrame {
  type: string;
  payload?: {
    data: {
      jobs: Array<{
        steps: Array<{
          outputs?: Record<string, unknown>;
          outputsPartial?: true;
          dataArtifacts?: Array<
            { name: string; attributes?: Record<string, unknown> }
          >;
        }>;
      }>;
    };
  };
  error?: { code: string };
}

async function historyGet(
  ctx: ConnectionContext,
  principal: Principal | null,
  allAttributes?: boolean,
): Promise<HistoryFrame> {
  const frames: HistoryFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => frames.push(JSON.parse(data)),
  } as unknown as WebSocket;
  await handleWorkflowHistoryGet(
    socket,
    ctx,
    "req-history",
    {
      workflowIdOrName: "history-wf",
      ...(allAttributes !== undefined ? { allAttributes } : {}),
    },
    new AbortController(),
    principal,
  );
  assertEquals(frames.length, 1);
  return frames[0];
}

Deno.test("handleWorkflowHistoryGet: returns step outputs read from the datastore", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);

    const frame = await historyGet(makeHistoryCtx(dir, workflow), null);

    assertEquals(frame.payload?.data.jobs[0].steps[0].outputs, {
      stdout: "hello",
      apiKey: "not-for-you",
    });
  });
});

Deno.test("handleWorkflowHistoryGet: names the run file relative to the serve's repo", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);

    const frame = await historyGet(makeHistoryCtx(dir, workflow), null);

    const data = frame.payload?.data as { id?: string; path?: string };
    const path = data.path ?? "";
    assert(!isAbsolute(path), path);
    assert(!path.startsWith(".."), path);
    assert(path.endsWith(`workflow-run-${data.id}.yaml`), path);
  });
});

async function workflowGetPath(
  dir: string,
  filePath: string,
): Promise<{ path?: string; name?: string }> {
  const workflow = Workflow.create({ name: "pathed", jobs: [] });
  const ctx = makeHistoryCtx(dir, workflow);
  const repoContext = ctx.repoContext as unknown as Record<string, unknown>;
  repoContext.workflowRepo = {
    ...makeWorkflowRepo(new Map([[workflow.name, workflow]])),
    getPath: () => filePath,
  };
  const frames: Array<
    { type: string; payload?: { data: { path?: string; name?: string } } }
  > = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => frames.push(JSON.parse(data)),
  } as unknown as WebSocket;
  await handleWorkflowGet(
    socket,
    ctx,
    "req-get",
    { workflowIdOrName: "pathed" },
    new AbortController(),
    null,
  );
  assertEquals(frames.map((f) => f.type), ["workflow.get"]);
  return frames[0].payload!.data;
}

Deno.test("handleWorkflowGet: names the workflow file relative to the serve's repo", async () => {
  await withHistoryRepo(async (dir) => {
    const data = await workflowGetPath(
      dir,
      join(dir, "workflows", "workflow-pathed.yaml"),
    );
    assertEquals(data.name, "pathed");
    assertEquals(data.path, join("workflows", "workflow-pathed.yaml"));
  });
});

Deno.test("handleWorkflowGet: leaves the path out for a workflow file outside the serve's repo", async () => {
  await withHistoryRepo(async (dir) => {
    const data = await workflowGetPath(
      dir,
      join(dirname(dir), "elsewhere", "workflow-pathed.yaml"),
    );
    assertEquals(data.name, "pathed");
    assertEquals("path" in data, false);
  });
});

Deno.test("handleWorkflowHistoryGet: a fan-out job's reply carries its plan, lanes and halt, with the policy from the run's evaluated workflow and no instance ids", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = Workflow.create({
      name: "history-wf",
      jobs: [
        Job.create({
          name: "patch",
          fanOut: { offline: "fail", minWorkers: 1 },
          labels: { role: "web" },
          steps: [
            Step.create({
              name: "apply",
              task: StepTask.directExecution("command/shell", "host", "run"),
            }),
          ],
        }),
      ],
    });
    const data = WorkflowRun.create(workflow).toData();
    data.status = "failed";
    data.runPlan = { fingerprint: "fp", evaluatedWorkflowId: data.id };
    data.jobs = [{
      jobName: "patch",
      status: "failed",
      steps: [
        { stepName: "apply[a]", status: "failed", error: "boom" },
        {
          stepName: "apply[b]",
          status: "skipped",
          skipReason: { kind: "job_skipped" },
        },
      ],
      fanOutPlan: {
        members: ["a", "b"].map((worker, batch) => ({
          worker,
          instanceUuid: `uuid-${worker}`,
          disposition: "dispatch" as const,
          batch,
        })),
        plannedLanes: 2,
        maxFailures: 0,
        batches: [["a"], ["b"]],
        lanes: ["a", "b"].map((worker) => ({
          name: `patch[${worker}]`,
          worker,
          instanceUuid: `uuid-${worker}`,
          steps: [],
        })),
      },
      fanOutHalts: [{ batch: 1, maxFailures: 0, failed: ["a"], held: ["b"] }],
    }];
    const run = WorkflowRun.fromData(data);
    await new YamlWorkflowRunRepository(dir).save(workflow.id, run);
    await new YamlEvaluatedWorkflowRepository(dir).saveForRun(run.id, workflow);

    const frame = await historyGet(makeHistoryCtx(dir, workflow), null);

    const fanOut = (frame.payload?.data.jobs[0] as {
      fanOut?: {
        policy?: unknown;
        members: Array<{ worker: string; lane?: string }>;
        halts: unknown[];
      };
    }).fanOut;
    assertEquals(fanOut?.policy, { offline: "fail", minWorkers: 1 });
    assertEquals(
      fanOut?.members.map((member) => [member.worker, member.lane]),
      [["a", "failed"], ["b", "held"]],
    );
    assertEquals(fanOut?.halts.length, 1);
    assertEquals(JSON.stringify(frame).includes("uuid-"), false);
  });
});

const PAST_ATTRIBUTE_CAP = 17 * 1024 * 1024;

Deno.test("handleWorkflowHistoryGet: a resource past the attribute budget is left out of outputs and marked partial", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir, PAST_ATTRIBUTE_CAP);

    const frame = await historyGet(makeHistoryCtx(dir, workflow), null);

    const step = frame.payload?.data.jobs[0].steps[0];
    assertEquals(step?.outputs, undefined);
    assertEquals(step?.outputsPartial, true);
  });
});

Deno.test("handleWorkflowHistoryGet: allAttributes reads past the budget and sends merged outputs without artifact attributes", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir, PAST_ATTRIBUTE_CAP);

    const frame = await historyGet(makeHistoryCtx(dir, workflow), null, true);

    const step = frame.payload?.data.jobs[0].steps[0];
    assertEquals(step?.outputs, { stdout: "hello", apiKey: "not-for-you" });
    assertEquals(step?.outputsPartial, undefined);
    assertEquals(step?.dataArtifacts?.map((a) => a.name), ["record", "token"]);
    assertEquals(step?.dataArtifacts?.map((a) => a.attributes), [
      undefined,
      undefined,
    ]);
  });
});

Deno.test("handleWorkflowHistoryGet: allAttributes still leaves out outputs of models the principal cannot read as data", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir, PAST_ATTRIBUTE_CAP);
    const ctx = makeHistoryCtx(dir, workflow, [
      grantFor("wf", "workflow", "history-wf"),
      grantFor("writer-data", "data", "writer"),
    ]);

    const frame = await historyGet(ctx, searchPrincipal, true);

    assertEquals(frame.payload?.data.jobs[0].steps[0].outputs, {
      stdout: "hello",
    });
  });
});

Deno.test("handleWorkflowHistoryGet: leaves out outputs of models the principal cannot read as data", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const ctx = makeHistoryCtx(dir, workflow, [
      grantFor("wf", "workflow", "history-wf"),
      grantFor("writer-data", "data", "writer"),
    ]);

    const frame = await historyGet(ctx, searchPrincipal);

    assertEquals(frame.payload?.data.jobs[0].steps[0].outputs, {
      stdout: "hello",
    });
  });
});

function definitionOf(
  id: string,
  name: string,
  tags: Record<string, string> = {},
): Definition {
  return Definition.fromData({
    ...Definition.create({ name, tags }).toData(),
    id,
  });
}

async function makeIndexedHistoryCtx(
  dir: string,
  workflow: Workflow,
  grants: Grant[],
  unrelated = 0,
) {
  const repo = new YamlDefinitionRepository(dir);
  const type = ModelType.create(HISTORY_MODEL_TYPE);
  await repo.save(type, definitionOf(WRITER_ID, "writer", { env: "dev" }));
  await repo.save(type, definitionOf(SECRETS_ID, "secrets"));
  for (let i = 0; i < unrelated; i++) {
    await repo.save(type, definitionOf(crypto.randomUUID(), `unrelated-${i}`));
  }
  const counts = { reads: 0, scans: 0 };
  const ctx = makeHistoryCtx(dir, workflow, grants);
  const snapshot = new PolicySnapshot(grants, [], createConditionEvaluator());
  ctx.policySnapshotLoader = {
    snapshot,
    decisionService: new GrantBasedAccessDecisionService(snapshot),
  } as unknown as PolicySnapshotLoader;
  const repoContext = ctx.repoContext as unknown as Record<string, unknown>;
  repoContext.definitionRepo = {
    ...(repoContext.definitionRepo as Record<string, unknown>),
    findAllIncludingAutoGlobal: () => {
      counts.scans++;
      return repo.findAllIncludingAutoGlobal();
    },
  };
  ctx.definitionIndex = new DefinitionIdIndex({
    definitionRoots: () => repo.definitionRoots(),
    readDefinitionFile: (path, segments, isSymlink) => {
      counts.reads++;
      return repo.readDefinitionFile(path, segments, isSymlink);
    },
  }, { now: () => Date.now() + 60_000 });
  return { ctx, repo, counts };
}

const indexedHistoryGrants = () => [
  grantFor("wf", "workflow", "history-wf"),
  grantFor("data", "data", "*"),
];

Deno.test("handleWorkflowHistoryGet: reads no definition file after its one listing while none changes, however many definitions there are and however many requests overlap (swamp-club#4231)", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, counts } = await makeIndexedHistoryCtx(
      dir,
      workflow,
      indexedHistoryGrants(),
      50,
    );

    const first = await historyGet(ctx, searchPrincipal);
    assertEquals(first.payload?.data.jobs[0].steps[0].outputs, {
      stdout: "hello",
      apiKey: "not-for-you",
    });
    assertEquals(counts.reads, 52);

    for (let i = 0; i < 5; i++) await historyGet(ctx, searchPrincipal);
    assertEquals(counts.reads, 52);

    await Promise.all(
      Array.from({ length: 10 }, () => historyGet(ctx, searchPrincipal)),
    );
    assertEquals(counts.reads, 52);
    assertEquals(counts.scans, 0);
  });
});

Deno.test("handleWorkflowHistoryGet: a tag deny on an owner whose tags changed between requests leaves its output out of the next one", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const deny = {
      ...grantFor("deny-prod", "data", "*"),
      effect: "deny",
      condition: '"env" in tags && tags.env == "prod"',
    } as Grant;
    const { ctx, repo } = await makeIndexedHistoryCtx(dir, workflow, [
      ...indexedHistoryGrants(),
      deny,
    ]);

    const before = await historyGet(ctx, searchPrincipal);
    assertEquals(before.payload?.data.jobs[0].steps[0].outputs, {
      stdout: "hello",
      apiKey: "not-for-you",
    });

    await repo.save(
      ModelType.create(HISTORY_MODEL_TYPE),
      definitionOf(WRITER_ID, "writer", { env: "prod" }),
    );
    await withCapturedSpans(async (spans) => {
      const after = await historyGet(ctx, searchPrincipal);
      assertEquals(after.payload?.data.jobs[0].steps[0].outputs, {
        apiKey: "not-for-you",
      });
      const outputs = findSpan(spans, "swamp.workflow.step_outputs.resolve");
      assertEquals(outputs.attributes["step_outputs.resources_denied"], 1);
      const validate = findSpan(
        spans,
        "swamp.serve.definition_index.validate",
      );
      assertEquals(validate.attributes["definition_index.definitions"], 2);
    });
  });
});

Deno.test("handleWorkflowHistoryGet: a cancelled request replies cancelled without reading any definition", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, counts } = await makeIndexedHistoryCtx(
      dir,
      workflow,
      indexedHistoryGrants(),
    );
    const frames: HistoryFrame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      send: (data: string) => frames.push(JSON.parse(data)),
    } as unknown as WebSocket;
    const controller = new AbortController();
    controller.abort();

    await handleWorkflowHistoryGet(
      socket,
      ctx,
      "req-history-cancelled",
      { workflowIdOrName: "history-wf" },
      controller,
      searchPrincipal,
    );

    assertEquals(frames.map((f) => f.error?.code), ["cancelled"]);
    assertEquals(counts.reads, 0);
  });
});

async function seedDetachedNestedRun(
  dir: string,
  secretRunId: string,
): Promise<Workflow> {
  const workflow = Workflow.create({
    name: "history-wf",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-child",
            task: StepTask.workflow("secret-wf"),
          }),
        ],
      }),
    ],
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const step = job.getStep("call-child")!;
  step.start();
  step.waitForNestedRun({
    workflowId: crypto.randomUUID(),
    workflowName: "secret-wf",
    runId: secretRunId,
  });
  run.endAsCancelled("stop");
  await new YamlWorkflowRunRepository(dir).save(workflow.id, run);
  return workflow;
}

Deno.test("handleWorkflowHistoryGet: hides a step's nested run, and the error naming it, from a principal who may not read its workflow", async () => {
  await withHistoryRepo(async (dir) => {
    const secretRunId = crypto.randomUUID();
    const workflow = await seedDetachedNestedRun(dir, secretRunId);
    const frame = await historyGet(
      makeHistoryCtx(dir, workflow, [grantFor("wf", "workflow", "history-wf")]),
      searchPrincipal,
    );
    const step = frame.payload?.data.jobs[0].steps[0] as Record<
      string,
      unknown
    >;
    assertEquals(step.nestedRun, undefined);
    assertEquals(String(step.error).includes("secret"), false);

    const shown = await historyGet(
      makeHistoryCtx(dir, workflow, [grantFor("wf", "workflow", "*")]),
      searchPrincipal,
    );
    const shownStep = shown.payload?.data.jobs[0].steps[0] as Record<
      string,
      unknown
    >;
    assertEquals(
      (shownStep.nestedRun as { runId: string }).runId,
      secretRunId,
    );
    assertEquals(String(shownStep.error).includes(secretRunId), true);
  });
});

Deno.test("createSocketSubscriber: without a transform a failed send throws to the buffer rather than escaping as a rejection", () => {
  const socket = {
    readyState: WebSocket.OPEN,
    send: () => {
      throw new Error("socket closed");
    },
  } as unknown as WebSocket;
  const subscriber = createSocketSubscriber(socket, "req-1");
  assertThrows(() => subscriber.onEvent(1, { kind: "started" }), Error);
  assertThrows(() => subscriber.onTerminal({ kind: "done" }), Error);
});

function recordingSocket(): { socket: WebSocket; kinds: string[] } {
  const kinds: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => {
      const frame = JSON.parse(data);
      if (frame.type === "event") kinds.push(frame.event.kind);
    },
  } as unknown as WebSocket;
  return { socket, kinds };
}

Deno.test("createSocketSubscriber: fan-out events go only to a subscriber that listed them, and every other kind goes to all", () => {
  const events = [
    "started",
    "job_started",
    "job_fanout_planned",
    "job_fanout_waiting",
    "step_failed",
    "job_fanout_summary",
    "job_completed",
  ];
  const old = recordingSocket();
  const current = recordingSocket();
  const partial = recordingSocket();
  const subscribers = [
    createSocketSubscriber(old.socket, "req-1"),
    createSocketSubscriber(current.socket, "req-2", undefined, undefined, [
      "job_fanout_planned",
      "job_fanout_waiting",
      "job_fanout_summary",
      "a_kind_from_a_newer_client",
    ]),
    createSocketSubscriber(partial.socket, "req-3", undefined, undefined, [
      "job_fanout_summary",
    ]),
  ];
  events.forEach((kind, i) => {
    for (const subscriber of subscribers) {
      subscriber.onEvent(i + 1, { kind });
    }
  });

  assertEquals(old.kinds, [
    "started",
    "job_started",
    "step_failed",
    "job_completed",
  ]);
  assertEquals(current.kinds, events);
  assertEquals(partial.kinds, [
    "started",
    "job_started",
    "step_failed",
    "job_fanout_summary",
    "job_completed",
  ]);
});

Deno.test("createSocketSubscriber: a client that lists only the earlier fan-out kinds gets no rollout events, and the kinds it lists keep their new fields", () => {
  const phaseTwo = recordingSocket();
  const frames: Record<string, unknown>[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => {
      const frame = JSON.parse(data);
      if (frame.type === "event") frames.push(frame.event);
    },
  } as unknown as WebSocket;
  const kinds = [
    "job_fanout_planned",
    "job_fanout_waiting",
    "job_fanout_summary",
  ];
  const subscribers = [
    createSocketSubscriber(
      phaseTwo.socket,
      "req-1",
      undefined,
      undefined,
      kinds,
    ),
    createSocketSubscriber(socket, "req-2", undefined, undefined, kinds),
  ];
  const events = [
    { kind: "job_fanout_planned", batches: [["w-a"], ["w-b"]], maxFailures: 0 },
    { kind: "job_fanout_batch_started", batch: 0, batches: 2, lanes: ["w-a"] },
    {
      kind: "job_fanout_halted",
      failed: ["w-a"],
      maxFailures: 0,
      held: ["w-b"],
    },
    {
      kind: "job_fanout_summary",
      held: ["w-b"],
      budget: { used: 1, allowed: 0 },
    },
  ];
  events.forEach((event, i) => {
    for (const subscriber of subscribers) subscriber.onEvent(i + 1, event);
  });

  assertEquals(phaseTwo.kinds, ["job_fanout_planned", "job_fanout_summary"]);
  assertEquals(frames[1].held, ["w-b"]);
});

Deno.test("subscribeUntilDetach: a redacting subscriber gets every event in order without links it may not read, and leaves the buffer intact", async () => {
  const ctx = makeSearchCtx([readGrant("child", "child-wf")]);
  const buffer = new RunEventBuffer(16);
  const run = {
    id: "child-run",
    workflowId: crypto.randomUUID(),
    workflowName: "child-wf",
    status: "succeeded",
    jobs: [],
    parentRun: {
      workflowId: crypto.randomUUID(),
      workflowName: "parent-wf",
      runId: "parent-run",
      stepName: "call-child",
    },
  };
  buffer.push({ kind: "started", runId: "child-run" });
  buffer.push({ kind: "completed", run });

  const { socket, frames } = makeSearchSocket();
  const subscribed = subscribeUntilDetach(
    buffer,
    socket,
    "req-1",
    new AbortController(),
    0,
    redactingFor(ctx, socket, searchPrincipal),
  );
  buffer.finish({ kind: "done" });
  await subscribed;

  const sent = frames as unknown as Array<{
    type: string;
    event?: { kind: string; seq: number; run?: Record<string, unknown> };
  }>;
  assertEquals(sent.map((f) => f.event?.kind ?? f.type), [
    "started",
    "completed",
    "done",
  ]);
  assertEquals(sent[1].event?.seq, 2);
  assertEquals(sent[1].event?.run?.parentRun, undefined);
  assertEquals(sent[1].event?.run?.workflowName, "child-wf");

  const { socket: plain, frames: unredacted } = makeSearchSocket();
  await subscribeUntilDetach(buffer, plain, "req-2", new AbortController());
  const replayed = unredacted as unknown as Array<{
    event?: { run?: { parentRun?: { workflowName: string } } };
  }>;
  assertEquals(replayed[1].event?.run?.parentRun?.workflowName, "parent-wf");
});

Deno.test("handleWorkflowHistoryGet: a principal with no data read sees no outputs", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const ctx = makeHistoryCtx(dir, workflow, [
      grantFor("wf", "workflow", "history-wf"),
    ]);

    const frame = await historyGet(ctx, searchPrincipal);

    assertEquals(frame.type, "workflow.history.get");
    assertEquals(frame.payload?.data.jobs[0].steps[0].outputs, undefined);
  });
});

Deno.test("handleWorkflowHistoryGet: forwards reason and entity type for an unknown run", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const frames: Array<{ error?: { code: string; details?: unknown } }> = [];
    const socket = {
      readyState: WebSocket.OPEN,
      send: (data: string) => frames.push(JSON.parse(data)),
    } as unknown as WebSocket;

    await handleWorkflowHistoryGet(
      socket,
      makeHistoryCtx(dir, workflow),
      "req-history-missing",
      { workflowIdOrName: "no-such-run" },
      new AbortController(),
      null,
    );

    assertEquals(frames[0].error?.code, "workflow_history_get_failed");
    assertEquals(frames[0].error?.details, {
      reason: "not_found",
      entityType: "Workflow run or workflow",
    });
  });
});

const WORKFLOW_EDITOR: Principal = { kind: "user", id: "editor" };

function workflowGrant(overrides: Partial<Grant>): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "editor" },
    effect: "allow",
    actions: ["write"],
    resource: { kind: "workflow", pattern: "*" },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function editSocket(): WebSocket & { sent: string[] } {
  const sent: string[] = [];
  return {
    readyState: WebSocket.OPEN,
    send(data: string) {
      sent.push(data);
    },
    sent,
    close() {},
  } as unknown as WebSocket & { sent: string[] };
}

function workflowEditCtx(
  repoDir: string,
  workflowRepo: YamlWorkflowRepository,
  grants?: Grant[],
  options: GrantBasedAccessDecisionServiceOptions = {},
): ConnectionContext {
  const ctx: Record<string, unknown> = {
    repoDir,
    repoContext: { workflowRepo },
    datastoreConfig: { type: "filesystem" },
    datastoreResolver: {},
    authConfig: { ...searchAuthBase, mode: grants ? "token" : "none" },
  };
  if (grants) {
    ctx.policySnapshotLoader = {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
        options,
      ),
    } as unknown as PolicySnapshotLoader;
  }
  return ctx as unknown as ConnectionContext;
}

async function withWorkflowRepo(
  fn: (dir: string, repo: YamlWorkflowRepository) => Promise<void>,
): Promise<void> {
  const tempDir = await Deno.makeTempDir({
    prefix: "swamp-workflow-edit-test-",
  });
  try {
    await fn(tempDir, new YamlWorkflowRepository(tempDir));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

async function saveEditWorkflow(
  repo: YamlWorkflowRepository,
  name: string,
  tags: Record<string, string> = {},
): Promise<Workflow> {
  const workflow = Workflow.create({
    name,
    tags,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "write",
            task: StepTask.model("writer", "execute"),
          }),
        ],
      }),
    ],
  });
  await repo.save(workflow);
  return workflow;
}

function workflowYaml(
  workflow: Workflow,
  overrides: Record<string, unknown> = {},
): string {
  // A JSON round trip drops the undefined fields stringifyYaml rejects.
  const data = JSON.parse(JSON.stringify(workflow.toData()));
  return stringifyYaml({ ...data, ...overrides });
}

function sentFrames(socket: { sent: string[] }) {
  return socket.sent.map((raw) => JSON.parse(raw));
}

Deno.test("handleWorkflowEdit: rejects a request without content instead of opening an editor on the server", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await saveEditWorkflow(repo, "no-content-wf");
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      workflowEditCtx(dir, repo),
      "req-no-content",
      { workflowIdOrName: "no-content-wf" },
      new AbortController(),
      null,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].error.code, "invalid_request");
  });
});

Deno.test("handleWorkflowEdit: a request by id cannot sidestep a name-scoped deny", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "prod-deploy");
    const ctx = workflowEditCtx(dir, repo, [
      workflowGrant({}),
      workflowGrant({
        effect: "deny",
        resource: { kind: "workflow", pattern: "prod-*" },
      }),
    ]);
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      ctx,
      "req-by-id",
      {
        workflowIdOrName: workflow.id,
        content: workflowYaml(workflow, { description: "edited" }),
      },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals(
      (await repo.findByName("prod-deploy"))?.description,
      undefined,
    );
  });
});

Deno.test("handleWorkflowEdit: a tag-conditioned deny applies to the edited workflow", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "tagged-wf", {
      env: "prod",
    });
    const ctx = workflowEditCtx(dir, repo, [
      workflowGrant({}),
      workflowGrant({ effect: "deny", condition: 'tags.env == "prod"' }),
    ]);
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      ctx,
      "req-tag-deny",
      { workflowIdOrName: "tagged-wf", content: workflowYaml(workflow) },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
  });
});

Deno.test("handleWorkflowEdit: a retag into a denied scope sends one error and writes nothing", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "retag-wf", {
      env: "dev",
    });
    const ctx = workflowEditCtx(dir, repo, [
      workflowGrant({}),
      workflowGrant({ effect: "deny", condition: 'tags.env == "prod"' }),
    ]);
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      ctx,
      "req-retag-denied",
      {
        workflowIdOrName: "retag-wf",
        content: workflowYaml(workflow, { tags: { env: "prod" } }),
      },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals((await repo.findByName("retag-wf"))?.tags, { env: "dev" });
  });
});

function teamTagWorkflowCtx(
  dir: string,
  repo: YamlWorkflowRepository,
): ConnectionContext {
  return workflowEditCtx(dir, repo, [
    workflowGrant({}),
    workflowGrant({ actions: ["tag"], condition: 'tags.team == "team-a"' }),
  ], { writeImpliesTag: false });
}

async function editWorkflowTags(
  ctx: ConnectionContext,
  workflow: Workflow,
  tags: Record<string, string>,
) {
  const socket = editSocket();
  await handleWorkflowEdit(
    socket,
    ctx,
    "req-retag",
    {
      workflowIdOrName: workflow.name,
      content: workflowYaml(workflow, { tags }),
    },
    new AbortController(),
    WORKFLOW_EDITOR,
  );
  return sentFrames(socket);
}

Deno.test("handleWorkflowEdit: a retag into another team's tag is refused without a tag grant for its current tags", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "other-wf", {
      team: "team-b",
    });

    const sent = await editWorkflowTags(
      teamTagWorkflowCtx(dir, repo),
      workflow,
      {
        team: "team-a",
      },
    );

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals(sent[0].error.code, "unauthorized");
    assertEquals((await repo.findByName("other-wf"))?.tags, { team: "team-b" });
  });
});

Deno.test("handleWorkflowEdit: a retag out of a granted team's tag is refused", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "own-wf", { team: "team-a" });

    const sent = await editWorkflowTags(
      teamTagWorkflowCtx(dir, repo),
      workflow,
      {
        team: "team-b",
      },
    );

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals((await repo.findByName("own-wf"))?.tags, { team: "team-a" });
  });
});

Deno.test("handleWorkflowEdit: a retag within a granted team's tag is saved", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "own-wf", { team: "team-a" });

    const sent = await editWorkflowTags(
      teamTagWorkflowCtx(dir, repo),
      workflow,
      {
        team: "team-a",
        env: "prod",
      },
    );

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "workflow.edit");
    assertEquals((await repo.findByName("own-wf"))?.tags, {
      team: "team-a",
      env: "prod",
    });
  });
});

Deno.test("handleWorkflowEdit: an edit that keeps the tags needs no tag grant", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "other-wf", {
      team: "team-b",
    });
    const ctx = workflowEditCtx(dir, repo, [workflowGrant({})], {
      writeImpliesTag: false,
    });

    const sent = await editWorkflowTags(ctx, workflow, { team: "team-b" });

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "workflow.edit");
  });
});

Deno.test("handleWorkflowEdit: a rename into a name-scoped tag grant is refused, so it cannot be followed by a retag", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "other-wf", {
      team: "team-b",
    });
    const ctx = workflowEditCtx(dir, repo, [
      workflowGrant({}),
      workflowGrant({
        actions: ["tag"],
        resource: { kind: "workflow", pattern: "team-a-*" },
      }),
    ], { writeImpliesTag: false });
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      ctx,
      "req-rename",
      {
        workflowIdOrName: "other-wf",
        content: workflowYaml(workflow, { name: "team-a-loot" }),
        allowRename: true,
      },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].error?.code, "unauthorized");
    assertEquals(await repo.findByName("team-a-loot"), null);
    assertEquals((await repo.findByName("other-wf"))?.tags, { team: "team-b" });
  });
});

Deno.test("handleWorkflowEdit: an edit carrying the tags it loaded cannot undo a retag stored before it saves", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "own-wf", { team: "team-a" });
    // The handler resolves the workflow, the edit loads it, and the save
    // re-reads it; another writer moves it to team-b right after the load.
    let lookups = 0;
    const racing = new Proxy(repo, {
      get(target, prop, receiver) {
        if (prop !== "findByName") return Reflect.get(target, prop, receiver);
        return async (name: string) => {
          const found = await target.findByName(name);
          if (++lookups === 2) {
            await target.save(
              Workflow.fromData({
                ...workflow.toData(),
                tags: { team: "team-b" },
              }),
            );
          }
          return found;
        };
      },
    });

    const sent = await editWorkflowTags(
      teamTagWorkflowCtx(dir, racing),
      workflow,
      { team: "team-a" },
    );

    assertEquals(lookups, 3);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].error?.code, "unauthorized");
    assertEquals((await repo.findByName("own-wf"))?.tags, { team: "team-b" });
  });
});

Deno.test("handleWorkflowEdit: a write grant still permits a retag when write implies tag", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "other-wf", {
      team: "team-b",
    });

    const sent = await editWorkflowTags(
      workflowEditCtx(dir, repo, [workflowGrant({})]),
      workflow,
      { team: "team-a" },
    );

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "workflow.edit");
  });
});

Deno.test("handleWorkflowEdit: an allowed rename saves the edited workflow", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "old-name");
    const ctx = workflowEditCtx(dir, repo, [workflowGrant({})]);
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      ctx,
      "req-rename",
      {
        workflowIdOrName: "old-name",
        content: workflowYaml(workflow, { name: "new-name" }),
        allowRename: true,
      },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "workflow.edit");
    assertEquals((await repo.findByName("new-name"))?.id, workflow.id);
  });
});

Deno.test("handleWorkflowEdit: reports an unknown workflow as not found", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      workflowEditCtx(dir, repo),
      "req-missing",
      { workflowIdOrName: "no-such-wf", content: "name: no-such-wf\n" },
      new AbortController(),
      null,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].error.code, "not_found");
  });
});

interface CancelFrame {
  type: string;
  payload?: { data: { runId: string; workflowName: string; status: string } };
  error?: { code: string; message: string };
}

function cancellableRun(
  runId: string,
  onAbort: () => void,
  kind: ActiveRun["kind"] = "workflow-resume",
): ActiveRun {
  const controller = new AbortController();
  controller.signal.addEventListener("abort", onAbort, { once: true });
  return {
    runId,
    kind,
    resourceName: "deploy",
    buffer: new RunEventBuffer(10),
    controller,
    startedAt: new Date(),
    completion: new Promise<void>(() => {}),
    principalId: null,
  };
}

function makeCancelCtx(
  registry: ActiveRunRegistry,
  suspendedRunId?: string,
): ConnectionContext {
  const workflow = Workflow.create({ name: "deploy" });
  const suspended = suspendedRunId === undefined ? [] : [{
    run: {
      id: suspendedRunId,
      workflowId: workflow.id,
      workflowName: "deploy",
      status: "suspended",
    },
    workflowId: workflow.id,
  }];
  return {
    authConfig: { ...searchAuthBase, mode: "none" },
    activeRunRegistry: registry,
    repoContext: {
      workflowRepo: makeWorkflowRepo(new Map([["deploy", workflow]])),
      workflowRunRepo: {
        findGlobalById: (runId: string) =>
          Promise.resolve(suspended.find((s) => s.run.id === runId) ?? null),
      },
    },
  } as unknown as ConnectionContext;
}

async function cancelRun(
  registry: ActiveRunRegistry,
  runId: string,
  workflowIdOrName?: string,
  persistedSuspended = false,
): Promise<CancelFrame[]> {
  const frames: CancelFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => frames.push(JSON.parse(data)),
  } as unknown as WebSocket;
  await handleWorkflowCancel(
    socket,
    makeCancelCtx(registry, persistedSuspended ? runId : undefined),
    "req-cancel",
    { runId, workflowIdOrName },
    new AbortController(),
    null,
  );
  return frames;
}

function abortMessage(run: ActiveRun): string | undefined {
  const reason = run.controller.signal.reason;
  return reason instanceof Error ? reason.message : undefined;
}

Deno.test("handleWorkflowCancel: reports busy when another operation takes the id as the aborted run leaves", async () => {
  const registry = new ActiveRunRegistry();
  const runId = crypto.randomUUID();
  const held: { release?: (() => void) | null } = {};
  const run = cancellableRun(runId, () => {
    registry.deregister(runId);
    held.release = registry.reserve(runId);
  });
  registry.register(run);

  try {
    const frames = await cancelRun(registry, runId, undefined, true);

    assertEquals(abortMessage(run), "cancelled by anonymous");
    assertEquals(frames.length, 1);
    assertEquals(frames[0].type, "error");
    assertEquals(frames[0].error, {
      code: "workflow_cancel_failed",
      message: SUSPENDED_RUN_BUSY_MESSAGE,
    });
  } finally {
    held.release?.();
  }
});

class ResumeRaceRegistry extends ActiveRunRegistry {
  replacement: ActiveRun | undefined;

  override reserve(runId: string): (() => void) | null {
    if (this.replacement) {
      this.register(this.replacement);
      this.replacement = undefined;
    }
    return super.reserve(runId);
  }
}

Deno.test("handleWorkflowCancel: aborts a run a resume registered again after the aborted run left", async () => {
  const registry = new ResumeRaceRegistry();
  const runId = crypto.randomUUID();
  const run = cancellableRun(runId, () => registry.deregister(runId));
  const replacement = cancellableRun(runId, () => {});
  registry.register(run);
  registry.replacement = replacement;

  try {
    const frames = await cancelRun(registry, runId, undefined, true);

    assertEquals(abortMessage(run), "cancelled by anonymous");
    assertEquals(abortMessage(replacement), "cancelled by anonymous");
    assertEquals(frames.length, 1);
    assertEquals(frames[0].payload?.data, {
      runId,
      workflowName: "deploy",
      status: "cancellation_requested",
    });
  } finally {
    registry.deregister(runId);
  }
});

Deno.test("handleWorkflowCancel: a run its abort ended has its suspended nested runs cancelled and listed in the reply", async () => {
  const built = nestedChain();
  const [parent, child] = built.chain;
  const registry = new ActiveRunRegistry();
  const run = {
    ...cancellableRun(parent.id, () => {
      cancelAndSettle(parent, undefined, "aborted");
      built.runs.add(parent);
      registry.deregister(parent.id);
    }),
    resourceName: parent.workflowName,
  };
  registry.register(run);
  let pushes = 0;
  const ctx = {
    authConfig: { ...searchAuthBase, mode: "none" },
    activeRunRegistry: registry,
    datastoreConfig: { type: "filesystem" },
    syncService: {
      pushChanged: () => {
        pushes++;
        return Promise.resolve();
      },
    },
    repoContext: {
      workflowRepo: {
        findByName: (name: string) =>
          Promise.resolve(
            built.workflows.find((w) => w.name === name) ?? null,
          ),
        findById: built.workflowRepo.findById.bind(built.workflowRepo),
        findAll: () => Promise.resolve(built.workflows),
      },
      workflowRunRepo: {
        findById: built.runs.findById.bind(built.runs),
        save: built.runs.save.bind(built.runs),
        findGlobalById: (runId: string) => {
          const found = built.runs.byId.get(runId.toLowerCase());
          return Promise.resolve(
            found ? { run: found, workflowId: found.workflowId } : null,
          );
        },
      },
    },
  } as unknown as ConnectionContext;
  const frames: {
    type: string;
    payload?: {
      data: { status: string; cancelledNestedRuns?: { runId: string }[] };
    };
  }[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => frames.push(JSON.parse(data)),
  } as unknown as WebSocket;

  await handleWorkflowCancel(
    socket,
    ctx,
    "req-cancel",
    { runId: parent.id },
    new AbortController(),
    null,
  );

  assertEquals(frames.length, 1);
  assertEquals(frames[0].payload?.data.status, "cancelled");
  assertEquals(
    frames[0].payload?.data.cancelledNestedRuns?.map((r) => r.runId),
    [child.id],
  );
  assertEquals(built.runs.get(child).status, "cancelled");
  assertEquals(built.runs.saved, [child.id]);
  assertEquals(pushes, 1);
});

Deno.test("handleWorkflowCancel: does not abort a registered method run", async () => {
  const registry = new ActiveRunRegistry();
  const runId = crypto.randomUUID();
  const run = cancellableRun(runId, () => {}, "method-run");
  registry.register(run);

  try {
    const frames = await cancelRun(registry, runId);

    assertEquals(run.controller.signal.aborted, false);
    assertEquals(frames[0].error, {
      code: "workflow_cancel_failed",
      message: `No cancellable run with id ${runId}`,
    });
  } finally {
    registry.deregister(runId);
  }
});

Deno.test("handleWorkflowCancel: does not abort a run of another workflow than the payload names", async () => {
  const registry = new ActiveRunRegistry();
  const runId = crypto.randomUUID();
  const run = cancellableRun(runId, () => {});
  registry.register(run);

  try {
    const frames = await cancelRun(registry, runId, "other");

    assertEquals(run.controller.signal.aborted, false);
    assertEquals(frames[0].error, {
      code: "workflow_cancel_failed",
      message: `No cancellable run with id ${runId}`,
    });
  } finally {
    registry.deregister(runId);
  }
});

Deno.test("handleWorkflowCancel: a run id that is not a UUID gets the not-found reply without a repository read", async () => {
  const registry = new ActiveRunRegistry();
  const ctx = makeCancelCtx(registry);
  const unreachable = () => {
    throw new Error("a malformed run id must not reach a repository");
  };
  (ctx.repoContext as unknown as Record<string, unknown>).workflowRepo = {
    findByName: unreachable,
    findById: unreachable,
    findAll: unreachable,
  };
  (ctx.repoContext as unknown as Record<string, unknown>).workflowRunRepo = {
    findById: unreachable,
    findGlobalById: unreachable,
    findGlobalByStatus: unreachable,
  };

  for (const runId of ["-", "../x", "not-a-uuid"]) {
    for (const workflowIdOrName of [undefined, "deploy"]) {
      const frames: CancelFrame[] = [];
      const socket = {
        readyState: WebSocket.OPEN,
        send: (data: string) => frames.push(JSON.parse(data)),
      } as unknown as WebSocket;

      await handleWorkflowCancel(
        socket,
        ctx,
        "req-cancel",
        { runId, workflowIdOrName },
        new AbortController(),
        null,
      );

      assertEquals(frames.length, 1);
      assertEquals(frames[0].error, {
        code: "workflow_cancel_failed",
        message: `No cancellable run with id ${runId}`,
      });
    }
  }
});

Deno.test("handleWorkflowEdit: a rename without allowRename is refused and writes nothing", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "keep-wf");
    const ctx = workflowEditCtx(dir, repo, [workflowGrant({})]);
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      ctx,
      "req-rename-unasked",
      {
        workflowIdOrName: "keep-wf",
        content: workflowYaml(workflow, { name: "keep-wf-template" }),
      },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals((await repo.findByName("keep-wf"))?.id, workflow.id);
    assertEquals(await repo.findByName("keep-wf-template"), null);
  });
});

Deno.test("handleWorkflowEdit: an allowed rename onto another workflow's name leaves both intact", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const mover = await saveEditWorkflow(repo, "mover-wf");
    const holder = await saveEditWorkflow(repo, "holder-wf");
    const ctx = workflowEditCtx(dir, repo, [workflowGrant({})]);
    const socket = editSocket();

    await handleWorkflowEdit(
      socket,
      ctx,
      "req-rename-taken",
      {
        workflowIdOrName: "mover-wf",
        content: workflowYaml(mover, { name: "holder-wf" }),
        allowRename: true,
      },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    const sent = sentFrames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals((await repo.findByName("mover-wf"))?.id, mover.id);
    assertEquals((await repo.findByName("holder-wf"))?.id, holder.id);
  });
});

const TRACED_EDITOR: Principal = { kind: "user", id: "editor" };

function tracedWorkflowCtx(
  repoDir: string,
  workflowRepo: YamlWorkflowRepository,
): ConnectionContext {
  return {
    ...workflowEditCtx(repoDir, workflowRepo),
    datastoreResolver: {
      resolvePath: (subdir: string) => join(repoDir, ".swamp", subdir),
    },
  } as unknown as ConnectionContext;
}

Deno.test("handleWorkflowEdit: records the edited workflow and the requesting principal on the span", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "traced-wf");
    await withCapturedSpans(async (spans) => {
      await handleWorkflowEdit(
        editSocket(),
        workflowEditCtx(dir, repo),
        "req-edit-traced",
        { workflowIdOrName: workflow.id, content: workflowYaml(workflow) },
        new AbortController(),
        TRACED_EDITOR,
      );
      const span = findSpan(spans, "swamp.workflow.edit");
      assertEquals(span.attributes["workflow.name"], "traced-wf");
      assertEquals(span.attributes["workflow.id"], workflow.id);
      assertEquals(span.attributes["auth.principal.id"], "user:editor");
    });
  });
});

Deno.test("handleWorkflowEdit: records no principal on the span for an unauthenticated request", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "anonymous-wf");
    await withCapturedSpans(async (spans) => {
      await handleWorkflowEdit(
        editSocket(),
        workflowEditCtx(dir, repo),
        "req-edit-anonymous",
        { workflowIdOrName: workflow.id, content: workflowYaml(workflow) },
        new AbortController(),
        null,
      );
      const span = findSpan(spans, "swamp.workflow.edit");
      assertEquals(span.attributes["workflow.name"], "anonymous-wf");
      assertEquals(span.attributes["auth.principal.id"], undefined);
    });
  });
});

Deno.test("handleWorkflowCreate: records the requesting principal on the span", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await withCapturedSpans(async (spans) => {
      await handleWorkflowCreate(
        editSocket(),
        workflowEditCtx(dir, repo),
        "req-create-traced",
        { name: "created-wf" },
        new AbortController(),
        TRACED_EDITOR,
      );
      const span = findSpan(spans, "swamp.workflow.create");
      assertEquals(span.attributes["workflow.name"], "created-wf");
      assertEquals(span.attributes["auth.principal.id"], "user:editor");
    });
  });
});

Deno.test("handleWorkflowDelete: records the deleted workflow and the requesting principal on the span", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "doomed-wf");
    await withCapturedSpans(async (spans) => {
      await handleWorkflowDelete(
        editSocket(),
        tracedWorkflowCtx(dir, repo),
        "req-delete-traced",
        { workflowIdOrName: workflow.id },
        new AbortController(),
        TRACED_EDITOR,
      );
      const span = findSpan(spans, "swamp.workflow.delete");
      assertEquals(span.attributes["workflow.name"], "doomed-wf");
      assertEquals(span.attributes["workflow.id"], workflow.id);
      assertEquals(span.attributes["auth.principal.id"], "user:editor");
    });
  });
});

async function saveRuns(
  dir: string,
  workflow: Workflow,
  count: number,
): Promise<YamlWorkflowRunRepository> {
  const runRepo = new YamlWorkflowRunRepository(dir);
  for (let i = 0; i < count; i++) {
    const run = WorkflowRun.create(workflow);
    run.start();
    await runRepo.save(workflow.id, run);
  }
  return runRepo;
}

function deleteSocket(
  onFrame: (frame: { type: string; payload?: unknown }) => void,
): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    send(data: string) {
      onFrame(JSON.parse(data));
    },
    close() {},
  } as unknown as WebSocket;
}

Deno.test("handleWorkflowDelete: takes the sync gate a batch at a time, so a write queued during the delete runs before it ends", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "big-wf");
    const runRepo = await saveRuns(dir, workflow, 101);
    const syncGate = createSyncGate();
    const order: string[] = [];
    let queued: Promise<void> | undefined;
    const socket = deleteSocket((frame) => {
      if (frame.type === "workflow.delete.part") {
        const { deleted, total } = frame.payload as {
          deleted: number;
          total: number;
        };
        order.push(`part:${deleted}/${total}`);
        queued ??= withSyncGate(syncGate, () => {
          order.push("other write");
          return Promise.resolve();
        });
      } else {
        order.push(frame.type);
      }
    });

    await handleWorkflowDelete(
      socket,
      { ...tracedWorkflowCtx(dir, repo), syncGate } as ConnectionContext,
      "req-delete-batched",
      { workflowIdOrName: workflow.id },
      new AbortController(),
      null,
    );
    await queued;

    assertEquals(order, [
      "part:50/101",
      "other write",
      "part:100/101",
      "part:101/101",
      "workflow.delete",
    ]);
    assertEquals(await repo.findById(workflow.id), null);
    assertEquals((await runRepo.findAllByWorkflowId(workflow.id)).length, 0);
  });
});

Deno.test("handleWorkflowDelete: a cancel between batches keeps the workflow and the runs not yet deleted", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "kept-wf");
    const runRepo = await saveRuns(dir, workflow, 60);
    const controller = new AbortController();
    const frames: {
      type: string;
      error?: { code: string; message: string };
    }[] = [];
    const socket = deleteSocket((frame) => {
      frames.push(
        frame as { type: string; error?: { code: string; message: string } },
      );
      if (frame.type === "workflow.delete.part") controller.abort();
    });

    await handleWorkflowDelete(
      socket,
      {
        ...tracedWorkflowCtx(dir, repo),
        syncGate: createSyncGate(),
      } as ConnectionContext,
      "req-delete-cancelled",
      { workflowIdOrName: workflow.id },
      controller,
      null,
    );

    assertEquals(frames.map((frame) => frame.type), [
      "workflow.delete.part",
      "error",
    ]);
    assertEquals(frames[1].error!.code, "cancelled");
    assertStringIncludes(frames[1].error!.message, "after 50 of 60 runs");
    assertEquals((await repo.findById(workflow.id))?.name, "kept-wf");
    assertEquals((await runRepo.findAllByWorkflowId(workflow.id)).length, 10);
  });
});

Deno.test("handleWorkflowDelete: where members forward records, a run serve starts driving during a write-only delete stops it with the workflow kept", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "turns-guarded-wf");
    const runRepo = await saveRuns(dir, workflow, 60);
    const ids = (await runRepo.findAllByWorkflowId(workflow.id))
      .map((run) => run.id).sort();
    const syncGate = createSyncGate();
    const ctx = {
      ...workflowEditCtx(dir, repo, [workflowGrant({ actions: ["write"] })]),
      datastoreResolver: {
        resolvePath: (subdir: string) => join(dir, ".swamp", subdir),
      },
      syncGate,
    } as unknown as Record<string, unknown>;
    ctx.repoContext = {
      workflowRepo: repo,
      workflowRunRepo: runRepo,
      takesForwardedRunRecords: true,
    };
    const frames: { type: string; error?: { message: string } }[] = [];
    let guarding: Promise<void> | undefined;
    const socket = deleteSocket((frame) => {
      frames.push(frame as { type: string; error?: { message: string } });
      // queued behind the gate before the second batch asks for it
      guarding ??= withSyncGate(syncGate, async () => {
        const run = await runRepo.findById(workflow.id, ids[55]);
        run!.start(1, "serve-node");
        await runRepo.save(workflow.id, run!);
      });
    });

    await handleWorkflowDelete(
      socket,
      ctx as unknown as ConnectionContext,
      "req-delete-turns-guarded",
      { workflowIdOrName: workflow.id },
      new AbortController(),
      WORKFLOW_EDITOR,
    );
    await guarding;

    assertEquals(frames.map((frame) => frame.type), [
      "workflow.delete.part",
      "error",
    ]);
    assertStringIncludes(frames[1].error!.message, "asks for admin");
    assertEquals((await repo.findById(workflow.id))?.name, workflow.name);
    assertEquals((await runRepo.findAllByWorkflowId(workflow.id)).length, 10);
  });
});

Deno.test("handleWorkflowDelete: where members forward records, a run that cannot be read during a write-only delete stops it and says why", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = await saveEditWorkflow(repo, "turns-unreadable-wf");
    const runRepo = await saveRuns(dir, workflow, 60);
    const ids = (await runRepo.findAllByWorkflowId(workflow.id))
      .map((run) => run.id).sort();
    const syncGate = createSyncGate();
    const ctx = {
      ...workflowEditCtx(dir, repo, [workflowGrant({ actions: ["write"] })]),
      datastoreResolver: {
        resolvePath: (subdir: string) => join(dir, ".swamp", subdir),
      },
      syncGate,
    } as unknown as Record<string, unknown>;
    ctx.repoContext = {
      workflowRepo: repo,
      workflowRunRepo: runRepo,
      takesForwardedRunRecords: true,
    };
    const frames: { type: string; error?: { message: string } }[] = [];
    let breaking: Promise<void> | undefined;
    const socket = deleteSocket((frame) => {
      frames.push(frame as { type: string; error?: { message: string } });
      breaking ??= withSyncGate(syncGate, () =>
        Deno.writeTextFile(
          runRepo.getPath(workflow.id, ids[55]),
          "id: [not a run\n",
        ));
    });

    await handleWorkflowDelete(
      socket,
      ctx as unknown as ConnectionContext,
      "req-delete-turns-unreadable",
      { workflowIdOrName: workflow.id },
      new AbortController(),
      WORKFLOW_EDITOR,
    );
    await breaking;

    assertEquals(frames.map((frame) => frame.type), [
      "workflow.delete.part",
      "error",
    ]);
    assertStringIncludes(frames[1].error!.message, "could not be read");
    assertEquals((await repo.findById(workflow.id))?.name, workflow.name);
  });
});

function tracedRequest(
  type: string,
  socket: WebSocket,
  principal: Principal | null,
  fn: () => Promise<void>,
): Promise<void> {
  return traceWebSocketRequest({
    type,
    socket,
    activeRequests: 1,
    principal,
    datastoreType: "filesystem",
    datastoreEngine: "test",
  }, fn);
}

function assertChildren(
  spans: readonly ReadableSpan[],
  parent: string,
  children: string[],
): ReadableSpan {
  const parentSpan = findSpan(spans, parent);
  for (const child of children) {
    assertEquals(
      isChildOf(findSpan(spans, child), parentSpan),
      true,
      `${child} is not a child of ${parent}`,
    );
  }
  return parentSpan;
}

Deno.test("handleWorkflowHistoryGet: traces the lookup, authorization, read, redaction and send under the request span", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const ctx = makeHistoryCtx(dir, workflow, [
      grantFor("wf", "workflow", "history-wf"),
      grantFor("writer-data", "data", "writer"),
    ]);
    await withCapturedSpans(async (spans) => {
      const { socket, frames } = makeSearchSocket();
      await tracedRequest(
        "workflow.history.get",
        socket,
        searchPrincipal,
        () =>
          handleWorkflowHistoryGet(
            socket,
            ctx,
            "req-history-traced",
            { workflowIdOrName: "history-wf" },
            new AbortController(),
            searchPrincipal,
          ),
      );
      assertEquals(frames.map((f) => f.type), ["workflow.history.get"]);

      const request = assertChildren(spans, "swamp.serve.request", [
        "swamp.workflow.run_reference.resolve",
        "swamp.serve.authorize",
        "swamp.workflow.history.get",
        "swamp.serve.redact",
        "swamp.serve.response.send",
      ]);
      const get = assertChildren(spans, "swamp.workflow.history.get", [
        "swamp.workflow.step_outputs.resolve",
      ]);
      assertEquals(get.attributes["workflow.name"], "history-wf");
      assertEquals(get.attributes["workflow.id"], workflow.id);
      assertEquals(typeof get.attributes["workflow.run_id"], "string");

      const outputs = findSpan(spans, "swamp.workflow.step_outputs.resolve");
      assertEquals(outputs.attributes["step_outputs.resources_read"], 1);
      assertEquals(outputs.attributes["step_outputs.resources_denied"], 1);
      assertEquals(outputs.attributes["step_outputs.child_runs_read"], 0);

      const traceId = request.spanContext().traceId;
      assertEquals(
        spans.every((s) => s.spanContext().traceId === traceId),
        true,
      );
      assertEquals(request.parentSpanId, undefined);
      assertEquals(
        request.attributes["swamp.serve.request.type"],
        "workflow.history.get",
      );
      assertEquals(request.status.code, SpanStatusCode.UNSET);
    });
  });
});

Deno.test("handleWorkflowHistoryGet: records the error code of an unknown run on the request span", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    await withCapturedSpans(async (spans) => {
      const { socket, frames } = makeSearchSocket();
      await tracedRequest(
        "workflow.history.get",
        socket,
        null,
        () =>
          handleWorkflowHistoryGet(
            socket,
            makeHistoryCtx(dir, workflow),
            "req-history-traced-missing",
            { workflowIdOrName: "no-such-run" },
            new AbortController(),
            null,
          ),
      );
      assertEquals(frames[0].error?.code, "workflow_history_get_failed");

      const request = findSpan(spans, "swamp.serve.request");
      assertEquals(
        request.attributes["swamp.serve.response.error_code"],
        "workflow_history_get_failed",
      );
      assertEquals(
        request.attributes["swamp.serve.response.error_reason"],
        "not_found",
      );
      assertEquals(request.status.code, SpanStatusCode.UNSET);
      assertEquals(
        spans.some((s) => s.name === "swamp.serve.response.send"),
        false,
      );
    });
  });
});

Deno.test("handleWorkflowHistoryLogs: traces the logs read and the send under the request span", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    await withCapturedSpans(async (spans) => {
      const { socket, frames } = makeSearchSocket();
      await tracedRequest(
        "workflow.history.logs",
        socket,
        null,
        () =>
          handleWorkflowHistoryLogs(
            socket,
            makeHistoryCtx(dir, workflow),
            "req-logs-traced",
            { runIdOrWorkflow: "history-wf" },
            new AbortController(),
            null,
          ),
      );
      assertEquals(frames.map((f) => f.type), ["workflow.history.logs"]);

      assertChildren(spans, "swamp.serve.request", [
        "swamp.workflow.run_reference.resolve",
        "swamp.serve.authorize",
        "swamp.workflow.history.logs",
        "swamp.serve.response.send",
      ]);
      const logs = findSpan(spans, "swamp.workflow.history.logs");
      assertEquals(logs.attributes["workflow.name"], "history-wf");
      assertEquals(logs.attributes["workflow.id"], workflow.id);
    });
  });
});

Deno.test("handleWorkflowRunSearch: traces the search, its run selection, redaction and send under the request span", async () => {
  await withCapturedSpans(async (spans) => {
    const { socket, frames } = makeSearchSocket();
    await tracedRequest(
      "workflow.run.search",
      socket,
      null,
      () =>
        handleWorkflowRunSearch(
          socket,
          makeSearchCtx(),
          "req-run-search-traced",
          new AbortController(),
          null,
          { limit: 2 },
        ),
    );
    assertEquals(frames.map((f) => f.type), ["workflow.run.search"]);

    assertChildren(spans, "swamp.serve.request", [
      "swamp.workflow.run_search",
      "swamp.serve.redact",
      "swamp.serve.response.send",
    ]);
    assertChildren(spans, "swamp.workflow.run_search", [
      "swamp.workflow.run_selection",
    ]);
  });
});

Deno.test("handleWorkflowSearch: traces the search, its definitions load, authorization and send under the request span", async () => {
  const ctx = makeSearchCtx([
    readGrant("g0", "wf-0"),
    readGrant("g2", "wf-2"),
    readGrant("g3", "wf-3"),
  ]);
  await withCapturedSpans(async (spans) => {
    const { socket, frames } = makeSearchSocket();
    await tracedRequest(
      "workflow.search",
      socket,
      searchPrincipal,
      () =>
        handleWorkflowSearch(
          socket,
          ctx,
          "req-search-traced",
          new AbortController(),
          searchPrincipal,
          { offset: 0, limit: 2 },
        ),
    );
    assertEquals(frames.map((f) => f.type), ["workflow.search"]);

    const request = assertChildren(spans, "swamp.serve.request", [
      "swamp.workflow.search",
      "swamp.serve.authorize",
      "swamp.serve.response.send",
    ]);
    const search = assertChildren(spans, "swamp.workflow.search", [
      "swamp.workflow.definitions.load",
    ]);
    assertEquals(search.attributes["search.results"], 5);
    const load = findSpan(spans, "swamp.workflow.definitions.load");
    assertEquals(load.attributes["workflows.count"], 5);
    assertEquals(
      spans.some((s) => s.name === "swamp.workflow.search.definition_types"),
      false,
    );

    const authorize = findSpan(spans, "swamp.serve.authorize");
    assertEquals(authorize.attributes["workflow_search.considered"], 5);
    assertEquals(authorize.attributes["workflow_search.readable"], 3);
    assertEquals(request.attributes["workflow_search.total"], 3);
    assertEquals(request.attributes["workflow_search.results"], 2);
    const sendSpan = findSpan(spans, "swamp.serve.response.send");
    assertEquals(
      typeof sendSpan.attributes["swamp.serve.response.bytes"],
      "number",
    );

    const traceId = request.spanContext().traceId;
    assertEquals(
      spans.every((s) => s.spanContext().traceId === traceId),
      true,
    );
    assertEquals(request.parentSpanId, undefined);
    assertEquals(
      request.attributes["swamp.serve.request.type"],
      "workflow.search",
    );
  });
});

Deno.test("handleWorkflowSearch: records the error code of a failed search on the request span", async () => {
  const ctx = makeSearchCtx();
  ctx.repoContext = {
    ...ctx.repoContext,
    workflowRepo: {
      ...ctx.repoContext.workflowRepo,
      findAll: () => Promise.reject(new Error("unreadable workflows")),
    },
  } as ConnectionContext["repoContext"];
  await withCapturedSpans(async (spans) => {
    const { socket, frames } = makeSearchSocket();
    await tracedRequest(
      "workflow.search",
      socket,
      null,
      () =>
        handleWorkflowSearch(
          socket,
          ctx,
          "req-search-traced-failed",
          new AbortController(),
          null,
        ),
    );
    assertEquals(frames[0].error?.code, "workflow_search_failed");

    const request = findSpan(spans, "swamp.serve.request");
    assertEquals(
      request.attributes["swamp.serve.response.error_code"],
      "workflow_search_failed",
    );
    assertEquals(
      spans.some((s) => s.name === "swamp.serve.response.send"),
      false,
    );
  });
});

Deno.test("handleWorkflowRunSummary: traces the summary, its run selection and send under the request span", async () => {
  await withCapturedSpans(async (spans) => {
    const { socket, frames } = makeSearchSocket();
    await tracedRequest(
      "workflow.run.summary",
      socket,
      null,
      () =>
        handleWorkflowRunSummary(
          socket,
          makeSearchCtx(),
          "req-run-summary-traced",
          new AbortController(),
          null,
          {},
        ),
    );
    assertEquals(frames.map((f) => f.type), ["workflow.run.summary"]);

    assertChildren(spans, "swamp.serve.request", [
      "swamp.workflow.run_summary",
      "swamp.serve.response.send",
    ]);
    assertChildren(spans, "swamp.workflow.run_summary", [
      "swamp.workflow.run_selection",
      "swamp.workflow.run_summary.aggregate",
    ]);
    assertChildren(spans, "swamp.workflow.run_selection", [
      "swamp.workflow.run_index.read",
    ]);
  });
});

Deno.test("handleWorkflowApprovals: traces the approvals read, its suspended-run find and definitions load, authorization and send under the request span", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const ctx = {
      ...makeHistoryCtx(dir, workflow),
      datastoreResolver: {
        resolvePath: (subdir: string) => join(dir, ".swamp", subdir),
      },
    } as unknown as ConnectionContext;
    ctx.repoContext = {
      ...ctx.repoContext,
      workflowRepo: {
        ...ctx.repoContext.workflowRepo,
        findById: () => Promise.resolve(workflow),
      },
      workflowRunRepo: new YamlWorkflowRunRepository(dir),
    };
    await withCapturedSpans(async (spans) => {
      const { socket, frames } = makeSearchSocket();
      await tracedRequest(
        "workflow.approvals",
        socket,
        null,
        () =>
          handleWorkflowApprovals(
            socket,
            ctx,
            "req-approvals-traced",
            new AbortController(),
            null,
          ),
      );
      assertEquals(frames.map((f) => f.type), ["workflow.approvals"]);

      assertChildren(spans, "swamp.serve.request", [
        "swamp.workflow.approvals",
        "swamp.serve.authorize",
        "swamp.serve.response.send",
      ]);
      const approvals = findSpan(spans, "swamp.workflow.approvals");
      const find = findSpan(spans, "swamp.workflow.suspended_runs.find");
      const load = findSpan(spans, "swamp.workflow.definitions.load");
      assertEquals(isChildOf(find, approvals), true);
      assertEquals(isChildOf(load, approvals), true);
      // the seeded run is not suspended, so no definition is read
      assertEquals(find.attributes["runs.count"], 0);
      assertEquals(load.attributes["workflows.count"], 0);
    });
  });
});

async function seedGatedRun(
  dir: string,
  repo: YamlWorkflowRepository,
  name: string,
  tags: Record<string, string>,
): Promise<Workflow> {
  const workflow = Workflow.create({
    name,
    tags,
    jobs: [
      Job.create({
        name: "review",
        steps: [
          Step.create({
            name: "approval",
            task: StepTask.manualApproval("Ship it?"),
          }),
        ],
      }),
    ],
  });
  await repo.save(workflow);
  const run = WorkflowRun.create(workflow, {}, "user:alice");
  run.start();
  const job = run.getJob("review")!;
  job.start();
  const step = job.getStep("approval")!;
  step.start();
  step.waitForApproval("Ship it?");
  run.suspend();
  await new YamlWorkflowRunRepository(dir).save(workflow.id, run);
  return workflow;
}

async function listApprovals(
  ctx: ConnectionContext,
  principal: Principal | null,
): Promise<Array<Record<string, unknown>>> {
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowApprovals(
    socket,
    ctx,
    "req-approvals",
    new AbortController(),
    principal,
  );
  assertEquals(frames.map((f) => f.type), ["workflow.approvals"]);
  const data = (frames[0].payload as unknown as {
    data: { approvals: Array<Record<string, unknown>> };
  }).data;
  return data.approvals;
}

function approvalsCtx(
  dir: string,
  repo: YamlWorkflowRepository,
  grants?: Grant[],
  options: GrantBasedAccessDecisionServiceOptions = {},
): ConnectionContext {
  const ctx = workflowEditCtx(dir, repo, grants, options);
  ctx.repoContext = {
    ...ctx.repoContext,
    workflowRunRepo: new YamlWorkflowRunRepository(dir),
  };
  (ctx as unknown as Record<string, unknown>).datastoreResolver = {
    resolvePath: (subdir: string) => join(dir, ".swamp", subdir),
  };
  return ctx;
}

Deno.test("handleWorkflowApprovals: canDecide says whether this caller holds approve on each readable gate's workflow", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await seedGatedRun(dir, repo, "team-a-deploy", { team: "team-a" });
    await seedGatedRun(dir, repo, "team-b-deploy", { team: "team-b" });
    await seedGatedRun(dir, repo, "hidden-deploy", { team: "hidden" });
    const ctx = approvalsCtx(dir, repo, [
      workflowGrant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "team-*" },
      }),
      workflowGrant({
        actions: ["approve"],
        resource: { kind: "workflow", pattern: "*" },
        condition: 'tags.team == "team-a"',
      }),
    ]);
    const approvals = await listApprovals(ctx, WORKFLOW_EDITOR);
    const byName = new Map(approvals.map((a) => [a.workflowName, a]));
    assertEquals([...byName.keys()].sort(), ["team-a-deploy", "team-b-deploy"]);
    assertEquals(byName.get("team-a-deploy")?.canDecide, true);
    assertEquals(byName.get("team-b-deploy")?.canDecide, false);
    assertEquals(byName.get("team-a-deploy")?.initiatedBy, "user:alice");
  });
});

Deno.test("handleWorkflowApprovals: canCancel says whether this caller's cancel of each gate's run would be allowed", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await seedGatedRun(dir, repo, "team-a-deploy", { team: "team-a" });
    await seedGatedRun(dir, repo, "team-b-deploy", { team: "team-b" });
    const read = workflowGrant({
      actions: ["read"],
      resource: { kind: "workflow", pattern: "*" },
    });
    const run = workflowGrant({
      actions: ["run"],
      resource: { kind: "workflow", pattern: "team-a-*" },
    });
    const canCancel = async (grants: Grant[], restricted: string[] = []) => {
      const ctx = approvalsCtx(dir, repo, grants);
      (ctx.authConfig as { restrictedCommands: string[] }).restrictedCommands =
        restricted;
      const rows = await listApprovals(ctx, WORKFLOW_EDITOR);
      return Object.fromEntries(
        rows.map((r) => [r.workflowName, r.canCancel]),
      );
    };
    assertEquals(await canCancel([read, run]), {
      "team-a-deploy": true,
      "team-b-deploy": false,
    });
    const admin = workflowGrant({
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    const denyRun = workflowGrant({
      effect: "deny",
      actions: ["run"],
      resource: { kind: "workflow", pattern: "*" },
    });
    assertEquals(await canCancel([read, admin, denyRun]), {
      "team-a-deploy": true,
      "team-b-deploy": true,
    });
    assertEquals(await canCancel([read, run], ["workflow.cancel"]), {
      "team-a-deploy": false,
      "team-b-deploy": false,
    });
    assertEquals(await canCancel([read, admin], ["workflow.cancel"]), {
      "team-a-deploy": true,
      "team-b-deploy": true,
    });
    // restricting cancel leaves resume to who holds run
    const ctx = approvalsCtx(dir, repo, [read, run]);
    (ctx.authConfig as { restrictedCommands: string[] }).restrictedCommands = [
      "workflow.cancel",
    ];
    const rows = await listApprovals(ctx, WORKFLOW_EDITOR);
    assertEquals(
      Object.fromEntries(rows.map((r) => [r.workflowName, r.canResume])),
      { "team-a-deploy": true, "team-b-deploy": false },
    );
  });
});

Deno.test("handleWorkflowApprovals: canDecide follows run-implies-approve and its explicit-grant setting", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await seedGatedRun(dir, repo, "deploy", {});
    const grants = [
      workflowGrant({
        actions: ["read", "run"],
        resource: { kind: "workflow", pattern: "*" },
      }),
    ];
    const implied = await listApprovals(
      approvalsCtx(dir, repo, grants),
      WORKFLOW_EDITOR,
    );
    assertEquals(implied.map((a) => a.canDecide), [true]);
    const explicit = await listApprovals(
      approvalsCtx(dir, repo, grants, { runImpliesApprove: false }),
      WORKFLOW_EDITOR,
    );
    assertEquals(explicit.map((a) => a.canDecide), [false]);
  });
});

Deno.test("handleWorkflowApprovals: with authorization off every gate can be decided", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await seedGatedRun(dir, repo, "deploy", {});
    const approvals = await listApprovals(approvalsCtx(dir, repo), null);
    assertEquals(approvals.map((a) => a.canDecide), [true]);
  });
});

class SignalRecordingRunRepository extends YamlWorkflowRunRepository {
  readonly signals: Array<AbortSignal | undefined> = [];

  override findGlobalByStatus(
    status: string | string[],
    since?: Date,
    signal?: AbortSignal,
  ) {
    this.signals.push(signal);
    return super.findGlobalByStatus(status, since, signal);
  }
}

Deno.test("handleWorkflowApprovals: a request cancelled during its suspended-run read, while the search share is held, stops the read and replies cancelled (swamp-club#4088)", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await seedGatedRun(dir, repo, "deploy", {});
    const runRepo = new SignalRecordingRunRepository(dir);
    const ctx = approvalsCtx(dir, repo);
    ctx.repoContext = { ...ctx.repoContext, workflowRunRepo: runRepo };

    // Other searches hold the whole search share, so the read's first
    // listing waits in the permit queue.
    const held = Promise.withResolvers<void>();
    const holders = Array.from(
      { length: SEARCH_SCAN_SHARE },
      () => withScanPermit("search", () => held.promise),
    );
    try {
      const { socket, frames } = makeSearchSocket();
      const controller = new AbortController();
      const request = handleWorkflowApprovals(
        socket,
        ctx,
        "req-approvals",
        controller,
        null,
      );
      await waitFor(
        () => runRepo.signals.length > 0,
        "the suspended-run read",
      );
      controller.abort();

      await waitFor(() => frames.length > 0, "the cancelled reply");
      await request;
      assertEquals(runRepo.signals, [controller.signal]);
      assertEquals(frames.map((f) => f.type), ["error"]);
      assertEquals(frames[0].error?.code, "cancelled");
    } finally {
      held.resolve();
      await Promise.all(holders);
    }
  });
});

Deno.test("handleWorkflowDelete: where members forward records, deleting a workflow with a run serve drives or a decided run needs admin, and a refusal is audited (swamp-club#4290)", async () => {
  const deleteAs = async (
    options: {
      forwards: boolean;
      guarded: boolean | "unreadable";
      actions: Grant["actions"];
    },
  ) => {
    let outcome: { deleted: boolean; frames: { type: string }[] } | undefined;
    const denials: AuditEvent[] = [];
    await withWorkflowRepo(async (dir, repo) => {
      const workflow = await saveEditWorkflow(repo, "guarded-wf");
      const run = WorkflowRun.create(workflow);
      if (options.guarded === true) run.start(1, "serve-node");
      const ctx = {
        ...workflowEditCtx(dir, repo, [
          workflowGrant({ actions: options.actions }),
        ]),
        datastoreResolver: {
          resolvePath: (subdir: string) => join(dir, ".swamp", subdir),
        },
      } as unknown as Record<string, unknown>;
      ctx.repoContext = {
        workflowRepo: repo,
        takesForwardedRunRecords: options.forwards,
        workflowRunRepo: {
          findAllByWorkflowId: () =>
            options.guarded === "unreadable"
              ? Promise.reject(new Error("unparseable run file"))
              : Promise.resolve([run]),
        },
      };
      ctx.auditEmitter = {
        emit: (event: AuditEvent) => {
          if (event.outcome === "denied") denials.push(event);
        },
        durableStalled: false,
      };
      const socket = editSocket();
      await handleWorkflowDelete(
        socket,
        ctx as unknown as ConnectionContext,
        "req-delete-guarded",
        { workflowIdOrName: workflow.name },
        new AbortController(),
        WORKFLOW_EDITOR,
      );
      outcome = {
        deleted: (await repo.findById(workflow.id)) === null,
        frames: sentFrames(socket),
      };
    });
    assert(outcome !== undefined);
    return { ...outcome, denials };
  };

  const refused = await deleteAs({
    forwards: true,
    guarded: true,
    actions: ["write"],
  });
  assertEquals(refused.deleted, false);
  assertEquals(refused.frames.map((f) => f.type), ["error"]);
  assertEquals(refused.denials.map((e) => e.action), ["admin"]);

  const unreadable = await deleteAs({
    forwards: true,
    guarded: "unreadable",
    actions: ["write"],
  });
  assertEquals(unreadable.deleted, false);
  assertEquals(unreadable.denials.map((e) => e.action), ["admin"]);

  for (
    const allowed of [
      { forwards: true, guarded: true, actions: ["write", "admin"] },
      { forwards: true, guarded: "unreadable", actions: ["write", "admin"] },
      { forwards: true, guarded: false, actions: ["write"] },
      { forwards: false, guarded: true, actions: ["write"] },
    ] as const
  ) {
    const result = await deleteAs({
      ...allowed,
      actions: [...allowed.actions],
    });
    assertEquals(result.deleted, true, JSON.stringify(allowed));
    assertEquals(result.denials, []);
  }
});

class CountingExtensionWorkflows extends ExtensionWorkflowRepository {
  walks = 0;
  protected override scanListings() {
    this.walks++;
    return super.scanListings();
  }
  override findAll(): Promise<Workflow[]> {
    this.walks++;
    return super.findAll();
  }
}

async function writeExtensionWorkflows(
  dir: string,
  names: string[],
): Promise<Workflow[]> {
  await Deno.mkdir(dir, { recursive: true });
  const workflows = names.map((name) =>
    Workflow.create({
      name,
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "write",
              task: StepTask.model("writer", "execute"),
            }),
          ],
        }),
      ],
    })
  );
  for (const workflow of workflows) {
    await Deno.writeTextFile(
      join(dir, `${workflow.name}.yaml`),
      stringifyYaml(JSON.parse(JSON.stringify(workflow.toData()))),
    );
  }
  return workflows;
}

const PARENT_WORKFLOWS = [
  "readable-parent",
  "hidden-0",
  "hidden-1",
  "hidden-2",
  "hidden-3",
];

async function runSearchOverExtensionParents(
  dir: string,
  linkParents: boolean,
): Promise<{ walks: number; frame: SentFrame }> {
  const extensionDir = join(dir, crypto.randomUUID());
  const [child, ...parents] = await writeExtensionWorkflows(extensionDir, [
    "child-wf",
    ...PARENT_WORKFLOWS,
  ]);
  const extension = new CountingExtensionWorkflows(extensionDir);
  const grants = [
    readGrant("child", "child-wf"),
    readGrant("parent", "readable-parent"),
  ];
  const snapshot = new PolicySnapshot(grants, []);
  const ctx = {
    authConfig: { ...searchAuthBase, mode: "token" },
    policySnapshotLoader: {
      snapshot,
      decisionService: new GrantBasedAccessDecisionService(snapshot),
    } as unknown as PolicySnapshotLoader,
    repoContext: {
      definitionRepo: {},
      workflowRepo: new CompositeWorkflowRepository(
        new YamlWorkflowRepository(join(dir, crypto.randomUUID())),
        extension,
      ),
      workflowRunRepo: {
        runIndexSnapshot: (workflowId: string) =>
          Promise.resolve(RunIndexSnapshot.of(
            workflowId !== child.id ? [] : parents.map((parent, i) => ({
              id: crypto.randomUUID(),
              workflowId: child.id,
              workflowName: child.name,
              status: "succeeded",
              startedAt: new Date(Date.UTC(2026, 0, 10, 0, 0, i)),
              tags: {},
              inputs: {},
              ...(linkParents
                ? {
                  parentRun: {
                    workflowId: parent.id,
                    workflowName: parent.name,
                    runId: crypto.randomUUID(),
                    stepName: "call-child",
                  },
                }
                : {}),
            })) as unknown as WorkflowRunSummary[],
          )),
      },
    },
  } as unknown as ConnectionContext;
  const { socket, frames } = makeSearchSocket();
  await handleWorkflowRunSearch(
    socket,
    ctx,
    "req-parents",
    new AbortController(),
    searchPrincipal,
    {},
  );
  assertEquals(frames.length, 1);
  return { walks: extension.walks, frame: frames[0] };
}

Deno.test("handleWorkflowRunSearch: redacting parent links to many extension workflows reads them no more than the search itself does", async () => {
  await withHistoryRepo(async (dir) => {
    const unlinked = await runSearchOverExtensionParents(dir, false);
    const linked = await runSearchOverExtensionParents(dir, true);

    assertEquals(linked.walks, unlinked.walks);
    const parentNames = (linked.frame.payload?.data.results ?? []).map((r) =>
      (r.parentRun as { workflowName?: string } | undefined)?.workflowName
    );
    assertEquals(parentNames.length, 5);
    assertEquals(parentNames.filter((name) => name !== undefined), [
      "readable-parent",
    ]);
  });
});

async function historyGetOverNestedRuns(
  dir: string,
  nestedNames: string[],
): Promise<{ walks: number; frame: HistoryFrame }> {
  const runDir = join(dir, crypto.randomUUID());
  const extensionDir = join(dir, crypto.randomUUID());
  const nested = await writeExtensionWorkflows(
    extensionDir,
    [...new Set(nestedNames)],
  );
  const workflow = Workflow.create({
    name: "history-wf",
    jobs: [
      Job.create({
        name: "main",
        steps: nestedNames.map((name, i) =>
          Step.create({
            name: `call-${i}`,
            task: StepTask.workflow(name),
          })
        ),
      }),
    ],
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  for (const [i, name] of nestedNames.entries()) {
    const step = job.getStep(`call-${i}`)!;
    step.start();
    step.waitForNestedRun({
      workflowId: nested.find((w) => w.name === name)!.id,
      workflowName: name,
      runId: crypto.randomUUID(),
    });
  }
  run.endAsCancelled("stop");
  await new YamlWorkflowRunRepository(runDir).save(workflow.id, run);

  const extension = new CountingExtensionWorkflows(extensionDir);
  const ctx = makeHistoryCtx(runDir, workflow, [
    grantFor("wf", "workflow", "history-wf"),
    grantFor("nested", "workflow", "nested-0"),
  ]);
  ctx.repoContext.workflowRepo = new CompositeWorkflowRepository(
    makeWorkflowRepo(new Map([[workflow.name, workflow]])),
    extension,
  );
  const frame = await historyGet(ctx, searchPrincipal);
  return { walks: extension.walks, frame };
}

Deno.test("handleWorkflowHistoryGet: redacting nested runs of many extension workflows reads them once", async () => {
  await withHistoryRepo(async (dir) => {
    const distinct = ["nested-0", "nested-1", "nested-2", "nested-3"];
    const one = await historyGetOverNestedRuns(
      dir,
      distinct.map(() => "nested-0"),
    );
    const many = await historyGetOverNestedRuns(dir, distinct);

    assertEquals(many.walks, one.walks);
    const steps = many.frame.payload?.data.jobs[0].steps as Array<
      { nestedRun?: { workflowName: string } }
    >;
    assertEquals(steps.map((s) => s.nestedRun?.workflowName), [
      "nested-0",
      undefined,
      undefined,
      undefined,
    ]);
  });
});

async function saveScheduledWorkflow(
  repo: YamlWorkflowRepository,
  name: string,
  trigger: {
    schedule: string;
    timezone?: string;
    catchUp?: { policy: "none" | "latest"; maxDelay?: string };
  },
): Promise<Workflow> {
  const workflow = Workflow.create({
    name,
    trigger,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "write",
            task: StepTask.model("writer", "execute"),
          }),
        ],
      }),
    ],
  });
  await repo.save(workflow);
  return workflow;
}

async function triggerSet(
  ctx: ConnectionContext,
  payload: Parameters<typeof handleWorkflowTriggerSet>[3],
) {
  const socket = editSocket();
  await handleWorkflowTriggerSet(
    socket,
    ctx,
    "req-trigger-set",
    payload,
    new AbortController(),
    null,
  );
  return sentFrames(socket);
}

async function triggerGet(ctx: ConnectionContext, workflowName: string) {
  const socket = editSocket();
  await handleWorkflowTriggerGet(
    socket,
    ctx,
    "req-trigger-get",
    { workflowName },
    new AbortController(),
    null,
  );
  return sentFrames(socket);
}

Deno.test("handleWorkflowTriggerSet: writes the catch-up policy into serve.yaml and the response", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await saveScheduledWorkflow(repo, "scan-cves", { schedule: "0 6 * * *" });
    const catchUp = { policy: "latest" as const, maxDelay: "6h" };

    const frames = await triggerSet(workflowEditCtx(dir, repo), {
      workflowName: "scan-cves",
      schedule: "0 3 * * *",
      catchUp,
    });

    assertEquals(frames.length, 1);
    assertEquals(frames[0].type, "workflow.trigger.set");
    assertEquals(frames[0].payload.data, {
      workflowName: "scan-cves",
      entry: { schedule: "0 3 * * *", catchUp },
    });
    const config = await readServeConfigFile(dir);
    assertEquals(config?.triggers?.["scan-cves"], {
      schedule: "0 3 * * *",
      catchUp,
    });
  });
});

Deno.test("handleWorkflowTriggerSet: keeps serve.yaml's version and federation", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await writeServeConfigFile(dir, {
      version: 2,
      federation: { hub: "https://hub.example" },
    });
    const frames = await triggerSet(workflowEditCtx(dir, repo), {
      workflowName: "scan-cves",
      schedule: "0 3 * * *",
    });

    assertEquals(frames[0].type, "workflow.trigger.set");
    const config = await readServeConfigFile(dir);
    assertEquals(config?.version, 2);
    assertEquals(config?.federation, { hub: "https://hub.example" });
    assertEquals(config?.triggers?.["scan-cves"], { schedule: "0 3 * * *" });
  });
});

Deno.test("handleWorkflowTriggerSet: an entry without a catch-up policy writes none", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const frames = await triggerSet(workflowEditCtx(dir, repo), {
      workflowName: "scan-cves",
      schedule: "0 3 * * *",
    });

    assertEquals(frames[0].type, "workflow.trigger.set");
    assertEquals(frames[0].payload.data.entry, { schedule: "0 3 * * *" });
    const config = await readServeConfigFile(dir);
    assertEquals(config?.triggers?.["scan-cves"], { schedule: "0 3 * * *" });
  });
});

Deno.test("handleWorkflowTriggerSet: refuses an invalid catch-up policy and writes nothing", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const invalid = [
      { policy: "latest" },
      { policy: "none", maxDelay: "6h" },
      { policy: "sometimes", maxDelay: "6h" },
    ] as unknown as Array<{ policy: "none" | "latest"; maxDelay?: string }>;
    for (const catchUp of invalid) {
      const frames = await triggerSet(workflowEditCtx(dir, repo), {
        workflowName: "scan-cves",
        schedule: "0 3 * * *",
        catchUp,
      });

      assertEquals(frames.length, 1, JSON.stringify(catchUp));
      assertEquals(frames[0].type, "error");
      assertEquals(frames[0].error.code, "workflow_trigger_set_failed");
      assertEquals(await readServeConfigFile(dir), null);
    }
  });
});

Deno.test("handleWorkflowTriggerSet: writes the time zone into serve.yaml and the response", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const frames = await triggerSet(workflowEditCtx(dir, repo), {
      workflowName: "scan-cves",
      schedule: "0 7 * * *",
      timezone: "Europe/Berlin",
    });

    assertEquals(frames[0].type, "workflow.trigger.set");
    assertEquals(frames[0].payload.data.entry, {
      schedule: "0 7 * * *",
      timezone: "Europe/Berlin",
    });
    const config = await readServeConfigFile(dir);
    assertEquals(config?.triggers?.["scan-cves"], {
      schedule: "0 7 * * *",
      timezone: "Europe/Berlin",
    });
  });
});

Deno.test("handleWorkflowTriggerSet: refuses an unknown time zone and writes nothing", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const frames = await triggerSet(workflowEditCtx(dir, repo), {
      workflowName: "scan-cves",
      schedule: "0 7 * * *",
      timezone: "Nowhere/Land",
    });

    assertEquals(frames[0].type, "error");
    assertEquals(frames[0].error.code, "workflow_trigger_set_failed");
    assertEquals(await readServeConfigFile(dir), null);
  });
});

Deno.test("handleWorkflowTriggerGet: the zone resolves with the schedule it was written for", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await saveScheduledWorkflow(repo, "zoned", {
      schedule: "0 6 * * *",
      timezone: "Asia/Tokyo",
    });
    await saveScheduledWorkflow(repo, "overridden", {
      schedule: "0 6 * * *",
      timezone: "Asia/Tokyo",
    });
    await writeServeConfigFile(dir, {
      triggers: { overridden: { schedule: "0 3 * * *" } },
    });

    const [zoned] = await triggerGet(workflowEditCtx(dir, repo), "zoned");
    assertEquals(zoned.payload.data.builtIn.timezone, "Asia/Tokyo");
    assertEquals(zoned.payload.data.effective.timezone, "Asia/Tokyo");

    const [overridden] = await triggerGet(
      workflowEditCtx(dir, repo),
      "overridden",
    );
    assertEquals(overridden.payload.data.builtIn.timezone, "Asia/Tokyo");
    assertEquals(overridden.payload.data.effective.schedule, "0 3 * * *");
    assertEquals(overridden.payload.data.effective.timezone, null);
  });
});

Deno.test("handleWorkflowTriggerGet: the override's catch-up policy wins over the built-in one", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await saveScheduledWorkflow(repo, "scan-cves", {
      schedule: "0 6 * * *",
      catchUp: { policy: "latest", maxDelay: "2h" },
    });
    await writeServeConfigFile(dir, {
      triggers: {
        "scan-cves": {
          schedule: "0 3 * * *",
          catchUp: { policy: "none" },
        },
      },
    });

    const [frame] = await triggerGet(workflowEditCtx(dir, repo), "scan-cves");

    assertEquals(frame.type, "workflow.trigger.get");
    assertEquals(frame.payload.data.builtIn.catchUp, {
      policy: "latest",
      maxDelay: "2h",
    });
    assertEquals(frame.payload.data.override.catchUp, { policy: "none" });
    assertEquals(frame.payload.data.effective.catchUp, { policy: "none" });
    assertEquals(frame.payload.data.effective.schedule, "0 3 * * *");
  });
});

Deno.test("handleWorkflowTriggerGet: the running scheduler's override catch-up policy wins over the built-in one", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await saveScheduledWorkflow(repo, "scan-cves", {
      schedule: "0 6 * * *",
      catchUp: { policy: "none" },
    });
    const override: TriggerOverrideEntry = {
      schedule: "0 6 * * *",
      catchUp: { policy: "latest", maxDelay: "6h" },
    };
    const ctx = {
      ...workflowEditCtx(dir, repo),
      scheduledExecution: {
        getTriggerOverride: (name: string) =>
          name === "scan-cves" ? override : undefined,
      },
    } as unknown as ConnectionContext;

    const [frame] = await triggerGet(ctx, "scan-cves");

    assertEquals(frame.payload.data.effective.catchUp, {
      policy: "latest",
      maxDelay: "6h",
    });
    assertEquals(frame.payload.data.effective.schedule, "0 6 * * *");
  });
});

Deno.test("handleWorkflowTriggerGet: the built-in catch-up policy applies when the override sets none", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await saveScheduledWorkflow(repo, "scan-cves", {
      schedule: "0 6 * * *",
      catchUp: { policy: "latest", maxDelay: "2h" },
    });
    await writeServeConfigFile(dir, {
      triggers: { "scan-cves": { schedule: "0 3 * * *" } },
    });

    const [frame] = await triggerGet(workflowEditCtx(dir, repo), "scan-cves");

    assertEquals(frame.payload.data.effective.catchUp, {
      policy: "latest",
      maxDelay: "2h",
    });
  });
});

Deno.test("handleWorkflowTriggerGet: effective catch-up is null when neither sets one", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    await saveScheduledWorkflow(repo, "scan-cves", { schedule: "0 6 * * *" });
    await writeServeConfigFile(dir, {
      triggers: { "scan-cves": { schedule: "0 3 * * *" } },
    });

    const [frame] = await triggerGet(workflowEditCtx(dir, repo), "scan-cves");

    assertEquals(frame.payload.data.builtIn.catchUp, null);
    assertEquals(frame.payload.data.effective.catchUp, null);
  });
});

Deno.test("handleWorkflowValidate: without a workflow, skips pulled extension workflows and counts only those the caller may read", async () => {
  await withHistoryRepo(async (dir) => {
    const ownDir = join(dir, "workflows");
    const extensionsDir = join(dir, "extensions", "workflows");
    const pulledDir = join(
      dir,
      ".swamp",
      "pulled-extensions",
      "@someone",
      "ext",
      "workflows",
    );
    const [own] = await writeExtensionWorkflows(
      join(dir, "scratch"),
      ["own-wf"],
    );
    await writeExtensionWorkflows(extensionsDir, ["authored-ext-wf"]);
    await writeExtensionWorkflows(pulledDir, [
      "readable-pulled",
      "hidden-pulled",
    ]);
    const yamlWorkflowRepo = new YamlWorkflowRepository(dir, undefined, ownDir);
    await yamlWorkflowRepo.save(own);
    const extensionWorkflowRepo = new ExtensionWorkflowRepository(
      extensionsDir,
      [pulledDir],
    );
    const snapshot = new PolicySnapshot([
      readGrant("own", "own-wf"),
      readGrant("authored", "authored-ext-wf"),
      readGrant("pulled", "readable-pulled"),
    ], []);
    const ctx = {
      repoDir: dir,
      authConfig: { ...searchAuthBase, mode: "token" },
      policySnapshotLoader: {
        snapshot,
        decisionService: new GrantBasedAccessDecisionService(snapshot),
      } as unknown as PolicySnapshotLoader,
      repoContext: {
        definitionRepo: new YamlDefinitionRepository(dir),
        yamlWorkflowRepo,
        extensionWorkflowRepo,
        workflowRepo: new CompositeWorkflowRepository(
          yamlWorkflowRepo,
          extensionWorkflowRepo,
        ),
      },
    } as unknown as ConnectionContext;

    const { socket, frames } = makeSearchSocket();
    await handleWorkflowValidate(
      socket,
      ctx,
      "req-validate",
      undefined,
      new AbortController(),
      searchPrincipal,
    );

    assertEquals(frames.length, 1);
    const data = frames[0].payload?.data as unknown as {
      workflows: Array<{ workflowName: string }>;
      pulledWorkflowsSkipped: number;
    };
    assertEquals(
      data.workflows.map((w) => w.workflowName),
      ["own-wf", "authored-ext-wf"],
    );
    assertEquals(data.pulledWorkflowsSkipped, 1);
  });
});

interface AttributeFrame {
  type: string;
  event?: {
    kind: string;
    run?: {
      jobs: Array<{
        steps: Array<{
          outputs?: Record<string, unknown>;
          dataArtifacts?: Array<
            { name: string; attributes?: Record<string, unknown> }
          >;
        }>;
      }>;
    };
  };
}

/**
 * a seeded history run as a served run leaves it: the live run in its slot
 * and its completed event in a finished buffer, carrying no attributes
 */
async function servedHistoryRun(
  dir: string,
  workflow: Workflow,
  grants?: Grant[],
): Promise<{
  ctx: ConnectionContext;
  slot: CompletedRunSlot;
  buffer: RunEventBuffer;
  close: () => void;
}> {
  const runRepo = new YamlWorkflowRunRepository(dir);
  const live = await runRepo.findLatestByWorkflowId(workflow.id);
  if (!live) throw new Error("no seeded run");
  const step = live.getJob("main")!.getStep("write")!;
  step.addDataArtifact({
    dataId: "data-record",
    name: "record",
    version: 1,
    tags: {},
  });
  step.addDataArtifact({
    dataId: "data-token",
    name: "token",
    version: 1,
    tags: {},
  });
  const catalogStore = createCatalogStore(dir);
  const ctx = makeHistoryCtx(dir, workflow, grants);
  const repoContext = ctx.repoContext as unknown as Record<string, unknown>;
  repoContext.unifiedDataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalogStore,
  );
  repoContext.workflowRunRepo = runRepo;
  const buffer = new RunEventBuffer(16);
  buffer.push({ kind: "started", runId: live.id });
  buffer.push(serializeEvent({ kind: "completed", run: toRunData(live) }));
  buffer.finish({ kind: "done" });
  return {
    ctx,
    slot: { run: live },
    buffer,
    close: () => catalogStore.close(),
  };
}

async function attributesSent(
  ctx: ConnectionContext,
  buffer: RunEventBuffer,
  slot: CompletedRunSlot,
  principal: Principal | null,
): Promise<NonNullable<AttributeFrame["event"]>["run"]> {
  const { socket, frames } = makeSearchSocket();
  const controller = new AbortController();
  await subscribeUntilDetach(
    buffer,
    socket,
    "req-attrs",
    controller,
    0,
    runStreamFor(ctx, socket, principal, slot, controller.signal),
  );
  const completed = (frames as unknown as AttributeFrame[]).find((f) =>
    f.event?.kind === "completed"
  );
  return completed?.event?.run;
}

Deno.test("runStreamFor: each subscriber of one buffer gets only the attributes it may read, and the buffered event keeps none", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, buffer, close } = await servedHistoryRun(
      dir,
      workflow,
      [
        grantFor("wf", "workflow", "history-wf"),
        grantFor("writer-data", "data", "writer"),
      ],
    );
    try {
      const reader = await attributesSent(ctx, buffer, slot, searchPrincipal);
      const stranger = await attributesSent(ctx, buffer, slot, {
        kind: "user",
        id: "stranger",
      });

      const readerStep = reader?.jobs[0].steps[0];
      assertEquals(readerStep?.outputs, { stdout: "hello" });
      assertEquals(
        readerStep?.dataArtifacts?.map((a) => [a.name, a.attributes]),
        [["record", { stdout: "hello" }], ["token", undefined]],
      );
      assertEquals(stranger?.jobs[0].steps[0].outputs, undefined);
      assertEquals(
        stranger?.jobs[0].steps[0].dataArtifacts?.map((a) => a.attributes),
        [undefined, undefined],
      );

      const plain = await attributesSent(ctx, buffer, {}, null);
      assertEquals(plain?.jobs[0].steps[0].outputs, undefined);
    } finally {
      close();
    }
  });
});

Deno.test("runStreamFor: without auth every attribute is added", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, buffer, close } = await servedHistoryRun(dir, workflow);
    try {
      const run = await attributesSent(ctx, buffer, slot, null);

      assertEquals(run?.jobs[0].steps[0].outputs, {
        stdout: "hello",
        apiKey: "not-for-you",
      });
    } finally {
      close();
    }
  });
});

Deno.test("runStreamFor: attributes are masked by the live run's sensitive values", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, buffer, close } = await servedHistoryRun(dir, workflow);
    try {
      const values = new RunSensitiveValues(
        undefined,
        new SecretBagRegistry(),
      );
      values.addSecret("not-for-you", { vaultName: "v", key: "k" });
      slot.run!.attachSensitiveValues(values);

      const run = await attributesSent(ctx, buffer, slot, null);

      assertEquals(run?.jobs[0].steps[0].outputs?.apiKey, "***");
      assertEquals(
        JSON.stringify(run).includes("not-for-you"),
        false,
      );
    } finally {
      close();
    }
  });
});

Deno.test("runStreamFor: a subscriber whose read is cancelled gets the completed event name-only", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, close } = await servedHistoryRun(dir, workflow);
    try {
      const { socket, frames } = makeSearchSocket();
      const aborted = new AbortController();
      aborted.abort();
      const forClient = runStreamFor(ctx, socket, null, slot, aborted.signal);
      const completed = serializeEvent({
        kind: "completed",
        run: toRunData(slot.run!),
      });

      const sent = await forClient(completed);

      assertEquals(sent, completed);
      assertEquals(frames.length, 0);
    } finally {
      close();
    }
  });
});

Deno.test("runStreamFor: a run event names its run file relative to the serve's repo, and not at all outside it", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, close } = await servedHistoryRun(dir, workflow);
    try {
      const { socket } = makeSearchSocket();
      const forClient = runStreamFor(ctx, socket, null, slot);
      const sentPath = async (path: string) => {
        const sent = await forClient(serializeEvent({
          kind: "cancelled",
          run: toRunData(slot.run!, path),
        }));
        return sent.run as Record<string, unknown>;
      };

      const inRepo = await sentPath(join(dir, ".swamp", "run.yaml"));
      assertEquals(inRepo.path, join(".swamp", "run.yaml"));
      const outside = await sentPath(join(dirname(dir), "datastore", "r.yaml"));
      assertEquals("path" in outside, false);
      assertEquals(outside.id, slot.run!.id);
    } finally {
      close();
    }
  });
});

Deno.test("dataAttributesFor: a completed event its attributes would push past the frame budget is sent name-only", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, close } = await servedHistoryRun(dir, workflow);
    try {
      const { socket } = makeSearchSocket();
      const completed = serializeEvent({
        kind: "completed",
        run: toRunData(slot.run!),
      });
      const bareBytes = JSON.stringify(completed).length;

      const tight = await dataAttributesFor(
        ctx,
        socket,
        null,
        slot,
        undefined,
        bareBytes + 8,
      )(completed);
      const roomy = await dataAttributesFor(
        ctx,
        socket,
        null,
        { run: slot.run },
        undefined,
        bareBytes * 10,
      )(completed);

      assertEquals(tight, completed);
      const step = (roomy as unknown as AttributeFrame["event"])?.run
        ?.jobs[0].steps[0];
      assertEquals(step?.outputs, {
        stdout: "hello",
        apiKey: "not-for-you",
      });
    } finally {
      close();
    }
  });
});

function countContentReads(ctx: ConnectionContext): { reads: number } {
  const counter = { reads: 0 };
  const dataRepo = ctx.repoContext.unifiedDataRepo;
  const getContent = dataRepo.getContent.bind(dataRepo);
  dataRepo.getContent = (...args: Parameters<typeof getContent>) => {
    counter.reads++;
    return getContent(...args);
  };
  return counter;
}

Deno.test("runStreamFor: clients attached to one run share its data reads, each still judged on its own", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, buffer, close } = await servedHistoryRun(
      dir,
      workflow,
      [
        grantFor("wf", "workflow", "history-wf"),
        grantFor("data", "data", "*"),
      ],
    );
    try {
      const counter = countContentReads(ctx);

      const first = await attributesSent(ctx, buffer, slot, searchPrincipal);
      const second = await attributesSent(ctx, buffer, slot, searchPrincipal);
      const stranger = await attributesSent(ctx, buffer, slot, {
        kind: "user",
        id: "stranger",
      });

      assertEquals(counter.reads, 2);
      assertEquals(first?.jobs[0].steps[0].outputs, {
        stdout: "hello",
        apiKey: "not-for-you",
      });
      assertEquals(second?.jobs[0].steps[0].outputs, {
        stdout: "hello",
        apiKey: "not-for-you",
      });
      assertEquals(stranger?.jobs[0].steps[0].outputs, undefined);
    } finally {
      close();
    }
  });
});

Deno.test("dataAttributesFor: once a run's attributes pass the budget, later clients are sent name-only without reading", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, close } = await servedHistoryRun(dir, workflow);
    try {
      const counter = countContentReads(ctx);
      const { socket } = makeSearchSocket();
      const completed = serializeEvent({
        kind: "completed",
        run: toRunData(slot.run!),
      });
      const forClient = dataAttributesFor(
        ctx,
        socket,
        null,
        slot,
        undefined,
        8,
      );

      const first = await forClient(completed);
      const readsAfterFirst = counter.reads;
      const second = await forClient(completed);

      assertEquals(first, completed);
      assertEquals(second, completed);
      assertEquals(readsAfterFirst > 0, true);
      assertEquals(counter.reads, readsAfterFirst);
      assertEquals(slot.reads?.cache.size, 0);
    } finally {
      close();
    }
  });
});

Deno.test("runStreamFor: a read that failed for one client is tried again for the next", async () => {
  await withHistoryRepo(async (dir) => {
    const workflow = await seedHistoryRun(dir);
    const { ctx, slot, buffer, close } = await servedHistoryRun(dir, workflow);
    try {
      const dataRepo = ctx.repoContext.unifiedDataRepo;
      const getContent = dataRepo.getContent.bind(dataRepo);
      let failNext = true;
      dataRepo.getContent = (...args: Parameters<typeof getContent>) => {
        if (failNext && args[2] === "record") {
          failNext = false;
          return Promise.reject(new Error("datastore briefly offline"));
        }
        return getContent(...args);
      };

      const first = await attributesSent(ctx, buffer, slot, null);
      const second = await attributesSent(ctx, buffer, slot, null);

      assertEquals(first?.jobs[0].steps[0].outputs, { apiKey: "not-for-you" });
      assertEquals(second?.jobs[0].steps[0].outputs, {
        stdout: "hello",
        apiKey: "not-for-you",
      });
    } finally {
      close();
    }
  });
});

function heldEntry(
  runId: string,
  resource: { id?: string; name: string },
): ActiveRun {
  return {
    runId,
    kind: "workflow-run",
    resourceName: resource.name,
    resourceId: resource.id,
    buffer: new RunEventBuffer(10),
    controller: new AbortController(),
    startedAt: new Date(),
    completion: new Promise<void>(() => {}),
    principalId: null,
  };
}

function gatedDeploy(): Workflow {
  return Workflow.create({
    name: "deploy",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "gate",
        task: StepTask.manualApproval("ok?"),
      })],
    })],
  });
}

function storedRunOf(
  workflow: Workflow,
  status: "suspended" | "running",
): WorkflowRun {
  const run = WorkflowRun.create(workflow);
  run.start();
  if (status === "suspended") run.suspend();
  return run;
}

async function windingDownSelection(
  fn: (
    workflow: Workflow,
    stored: Map<string, WorkflowRun>,
    registry: ActiveRunRegistry,
    select: (target: { workflowIdOrName: string; runId?: string }) => Promise<
      string[]
    >,
  ) => Promise<void>,
): Promise<void> {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = gatedDeploy();
    await repo.save(workflow);
    const stored = new Map<string, WorkflowRun>();
    const registry = new ActiveRunRegistry();
    const ctx = {
      repoDir: dir,
      authConfig: { ...searchAuthBase, mode: "none" },
      activeRunRegistry: registry,
      repoContext: {
        workflowRepo: repo,
        workflowRunRepo: {
          findById: (_workflowId: WorkflowId, runId: string) =>
            Promise.resolve(stored.get(runId) ?? null),
        },
      },
    } as unknown as ConnectionContext;
    const socket = { readyState: WebSocket.OPEN, send: () => {} };
    await fn(
      workflow,
      stored,
      registry,
      async (target) =>
        (await windingDownDecisionRuns(
          ctx,
          socket as unknown as WebSocket,
          null,
          target,
        )).map((run) => run.runId),
    );
  });
}

Deno.test("windingDownDecisionRuns: picks a registered run whose record already reads suspended", async () => {
  await windingDownSelection(async (workflow, stored, registry, select) => {
    const suspended = storedRunOf(workflow, "suspended");
    const running = storedRunOf(workflow, "running");
    stored.set(suspended.id, suspended);
    stored.set(running.id, running);
    registry.register(heldEntry(suspended.id, workflow));
    registry.register(heldEntry(running.id, workflow));

    assertEquals(await select({ workflowIdOrName: "deploy" }), [suspended.id]);
    assertEquals(
      await select({ workflowIdOrName: workflow.id, runId: running.id }),
      [],
    );
  });
});

Deno.test("windingDownDecisionRuns: never picks a run of another workflow that has the same name", async () => {
  await windingDownSelection(async (workflow, stored, registry, select) => {
    const other = gatedDeploy();
    const run = storedRunOf(other, "suspended");
    stored.set(run.id, run);
    registry.register(heldEntry(run.id, other));
    const unnamed = storedRunOf(workflow, "suspended");
    stored.set(unnamed.id, unnamed);
    registry.register(heldEntry(unnamed.id, { name: "deploy" }));

    assertEquals(await select({ workflowIdOrName: "deploy" }), []);
  });
});

Deno.test("windingDownDecisionRuns: picks nothing for a workflow that does not resolve", async () => {
  await windingDownSelection(async (workflow, stored, registry, select) => {
    const run = storedRunOf(workflow, "suspended");
    stored.set(run.id, run);
    registry.register(heldEntry(run.id, workflow));

    assertEquals(await select({ workflowIdOrName: "no-such-workflow" }), []);
  });
});

Deno.test("handleWorkflowSearch: hasGuidance keeps only readable workflows with guidance, before paging", async () => {
  const { socket, frames } = makeSearchSocket();
  const ctx = makeSearchCtx(
    [
      readGrant("g0", "wf-0"),
      readGrant("g1", "wf-1"),
      readGrant("g3", "wf-3"),
      readGrant("g4", "wf-4"),
    ],
    1,
    5,
    [1, 2, 3, 4],
  );
  await handleWorkflowSearch(
    socket,
    ctx,
    "req-guided",
    new AbortController(),
    searchPrincipal,
    { hasGuidance: true, offset: 1, limit: 1 },
  );

  assertEquals(names(frames[0], "name"), ["wf-3"]);
  assertEquals(names(frames[0], "guidance"), [{ description: "use wf-3" }]);
  assertEquals(frames[0].payload?.total, 3);
});

Deno.test("handleWorkflowEdit: where members forward records, shortening a workflow's run retention needs admin", async () => {
  const editAs = async (options: {
    forwards: boolean;
    actions: Grant["actions"];
    before?: string;
    after: string;
  }) => {
    let outcome: { stored?: string; frames: { type: string }[] } | undefined;
    await withWorkflowRepo(async (dir, repo) => {
      const saved = await saveEditWorkflow(repo, "retention-wf");
      const workflow = options.before === undefined
        ? saved
        : Workflow.fromData({
          ...saved.toData(),
          garbageCollection: options.before,
        });
      if (options.before !== undefined) await repo.save(workflow);
      const ctx = workflowEditCtx(dir, repo, [
        workflowGrant({
          actions: options.actions,
          resource: { kind: "workflow", pattern: "retention-wf" },
        }),
      ]) as unknown as { repoContext: Record<string, unknown> };
      ctx.repoContext = {
        ...ctx.repoContext,
        takesForwardedRunRecords: options.forwards,
      };
      const socket = editSocket();
      await handleWorkflowEdit(
        socket,
        ctx as unknown as ConnectionContext,
        "req-retention",
        {
          workflowIdOrName: "retention-wf",
          content: workflowYaml(workflow, {
            garbageCollection: options.after,
          }),
        },
        new AbortController(),
        WORKFLOW_EDITOR,
      );
      outcome = {
        stored: (await repo.findByName("retention-wf"))?.garbageCollection,
        frames: sentFrames(socket),
      };
    });
    assert(outcome !== undefined);
    return outcome;
  };

  const member = await editAs({
    forwards: true,
    actions: ["write"],
    after: "1m",
  });
  assertEquals(member.frames.map((f) => f.type), ["error"]);
  assertEquals(member.stored, undefined);

  const admin = await editAs({
    forwards: true,
    actions: ["write", "admin"],
    after: "1m",
  });
  assertEquals(admin.frames.map((f) => f.type), ["workflow.edit"]);
  assertEquals(admin.stored, "1m");

  const shortened = await editAs({
    forwards: true,
    actions: ["write"],
    before: "30d",
    after: "7d",
  });
  assertEquals(shortened.stored, "30d");

  const lengthened = await editAs({
    forwards: true,
    actions: ["write"],
    before: "7d",
    after: "14d",
  });
  assertEquals(lengthened.frames.map((f) => f.type), ["workflow.edit"]);
  assertEquals(lengthened.stored, "14d");

  const unforwarded = await editAs({
    forwards: false,
    actions: ["write"],
    after: "1m",
  });
  assertEquals(unforwarded.frames.map((f) => f.type), ["workflow.edit"]);
  assertEquals(unforwarded.stored, "1m");
});

Deno.test("handleWorkflowCreate: a create carries no run retention, so a member cannot set one around the edit check", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const ctx = workflowEditCtx(dir, repo, [
      workflowGrant({
        actions: ["write"],
        resource: { kind: "workflow", pattern: "fresh-wf" },
      }),
    ]) as unknown as { repoContext: Record<string, unknown> };
    ctx.repoContext = { ...ctx.repoContext, takesForwardedRunRecords: true };
    const socket = editSocket();

    await handleWorkflowCreate(
      socket,
      ctx as unknown as ConnectionContext,
      "req-create-retention",
      { name: "fresh-wf", garbageCollection: "1m" } as unknown as {
        name: string;
      },
      new AbortController(),
      WORKFLOW_EDITOR,
    );

    assertEquals(sentFrames(socket).map((f) => f.type), ["workflow.create"]);
    assertEquals(
      (await repo.findByName("fresh-wf"))?.garbageCollection,
      undefined,
    );
  });
});

Deno.test("handleWorkflowSearch: with the definition index, a uses: search reads and authorizes only the definitions steps reference, and answers as a scan of every definition does", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
  try {
    const primary = join(dir, "models");
    const repo = new YamlDefinitionRepository(
      dir,
      undefined,
      primary,
      join(dir, ".swamp", "auto-definitions"),
    );
    const autoRepo = new YamlDefinitionRepository(
      dir,
      undefined,
      join(dir, ".swamp", "auto-definitions"),
      false,
    );
    const shell = ModelType.create("command/shell");
    const rds = ModelType.create("@swamp/aws/rds");
    const s3 = ModelType.create("@swamp/aws/s3");
    const byId = crypto.randomUUID();
    const upperId = crypto.randomUUID().toUpperCase();
    await repo.save(shell, Definition.create({ name: "shared" }));
    await repo.save(rds, Definition.create({ name: "shared" }));
    await repo.save(shell, Definition.create({ name: "shadowed" }));
    await autoRepo.save(s3, Definition.create({ name: "shadowed" }));
    await autoRepo.save(rds, Definition.create({ name: "auto-only" }));
    await repo.save(s3, definitionOf(byId, "by-id"));
    await repo.save(rds, definitionOf(upperId, "upper"));
    await repo.save(shell, Definition.create({ name: "secret-db" }));
    for (let i = 0; i < 20; i++) {
      await repo.save(s3, Definition.create({ name: `unreferenced-${i}` }));
    }
    const references = [
      "shared",
      "shadowed",
      "auto-only",
      byId,
      upperId.toLowerCase(),
      "secret-db",
      "missing",
    ];
    const callsDefinition = (i: number) => ({
      jobs: [{
        name: "main",
        steps: [{
          name: "s",
          task: {
            type: "model_method",
            modelIdOrName: references[i],
            methodName: "get",
          },
        }],
      }],
    });
    const modelGrant = (pattern: string): Grant => ({
      ...readGrant(`model-${pattern}`, pattern),
      resource: { kind: "model", pattern },
    });

    const search = async (grants: Grant[], indexed: boolean) => {
      const ctx = makeSearchCtx(
        grants,
        1,
        references.length,
        [],
        callsDefinition,
      );
      const work = { scans: 0, reads: [] as string[], decided: [] as string[] };
      (ctx.repoContext as unknown as Record<string, unknown>).definitionRepo = {
        findAllGlobal: () => repo.findAllGlobal(),
        findAllIncludingAutoGlobal: () => {
          work.scans++;
          return repo.findAllIncludingAutoGlobal();
        },
      };
      if (indexed) {
        const index = new DefinitionIdIndex({
          definitionRoots: () => repo.definitionRoots(),
          readDefinitionFile: (path, segments, isSymlink) => {
            work.reads.push(path);
            return repo.readDefinitionFile(path, segments, isSymlink);
          },
        }, { now: () => Date.now() + 60_000 });
        // the listing a serve's first request makes, read once
        await index.begin();
        work.reads.length = 0;
        ctx.definitionIndex = index;
      }
      const service = ctx.policySnapshotLoader!.decisionService;
      const decide = service.decide.bind(service);
      service.decide = (...args: Parameters<typeof service.decide>) => {
        if (args[2].kind === "model") work.decided.push(args[2].name);
        return decide(...args);
      };
      const { socket, frames } = makeSearchSocket();
      await handleWorkflowSearch(
        socket,
        ctx,
        "req-indexed",
        new AbortController(),
        searchPrincipal,
        { query: "uses:@swamp" },
      );
      return {
        frame: frames[0],
        work,
        typesByWorkflow: Object.fromEntries(
          names(frames[0], "name").map((
            name,
            i,
          ) => [name, names(frames[0], "typesFromDefinitions")[i]]),
        ),
      };
    };

    for (
      const [wide, grants] of [
        [true, [readGrant("wf", "*"), modelGrant("*")]],
        [false, [readGrant("wf", "*"), modelGrant("s*")]],
      ] satisfies [boolean, Grant[]][]
    ) {
      const scanned = await search(grants, false);
      const indexed = await search(grants, true);
      assert(scanned.work.scans > 0);
      assertEquals(indexed.work.scans, 0);
      assertEquals(
        indexed.work.reads.filter((path) => path.includes("unreferenced")),
        [],
      );
      assertEquals(
        indexed.work.decided.filter((name) => name.startsWith("unreferenced")),
        [],
      );
      assert(
        scanned.work.decided.some((name) => name.startsWith("unreferenced")),
      );

      // a run calls an id as written, so the upper-case id is not reached
      const { "wf-4": upper, ...rest } = scanned.typesByWorkflow;
      assertEquals(upper, wide ? ["@swamp/aws/rds"] : undefined);
      assertEquals(indexed.typesByWorkflow, rest);
    }

    const all = await search([readGrant("wf", "*"), modelGrant("*")], true);
    assertEquals(all.typesByWorkflow, {
      "wf-0": ["@swamp/aws/rds", "command/shell"],
      "wf-2": ["@swamp/aws/rds"],
      "wf-3": ["@swamp/aws/s3"],
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("handleWorkflowTriggerGet: a workflow's signal trigger is returned with its key, scope and input mapping", async () => {
  await withWorkflowRepo(async (dir, repo) => {
    const workflow = Workflow.create({
      name: "on-pr",
      inputs: {
        required: ["pr"],
        properties: { pr: { type: "string" }, title: { type: "string" } },
      },
      trigger: {
        signal: {
          key: "pr-opened",
          scope: "pr",
          inputs: { title: "${{ signal.payload.title }}" },
        },
      },
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "write",
              task: StepTask.model("writer", "execute"),
            }),
          ],
        }),
      ],
    });
    await repo.save(workflow);

    const [frame] = await triggerGet(workflowEditCtx(dir, repo), "on-pr");

    assertEquals(frame.type, "workflow.trigger.get");
    assertEquals(frame.payload.data.signal, {
      key: "pr-opened",
      scope: "pr",
      inputs: { title: "${{ signal.payload.title }}" },
    });
  });
});
