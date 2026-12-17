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
  assert,
  assertEquals,
  assertGreater,
  assertStringIncludes,
} from "@std/assert";
import {
  disableOutputSummaries,
  withMockedEnv,
} from "../../infrastructure/persistence/path_test_helpers.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { stringify as stringifyYaml } from "@std/yaml";
import { dirname, join } from "@std/path";
import { SERVER_TOKEN_MODEL_TYPE } from "../../domain/models/access/server_token_model.ts";
import {
  handleModelCreate,
  handleModelDelete,
  handleModelEdit,
  handleModelGet,
  handleModelLifecycleHistory,
  handleModelMethodDescribe,
  handleModelMethodHistoryGet,
  handleModelMethodHistoryLogs,
  handleModelMethodHistorySearch,
  handleModelOutputGet,
  handleModelOutputSearch,
  handleModelSearch,
  handleModelUsageSummary,
  redactWorkflowLinks,
} from "./model_handlers.ts";
import {
  diagnosticPhases,
  findSpan,
  withCapturedSpans,
  withObservedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { YamlOutputRepository } from "../../infrastructure/persistence/yaml_output_repository.ts";
import { DefaultDatastorePathResolver } from "../../infrastructure/persistence/default_datastore_path_resolver.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { ExtensionWorkflowRepository } from "../../infrastructure/persistence/extension_workflow_repository.ts";
import { CompositeWorkflowRepository } from "../../infrastructure/persistence/composite_workflow_repository.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { ModelOutput } from "../../domain/models/model_output.ts";
import type { ConnectionContext } from "./shared.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { LifecycleDefinitionSchema } from "../../domain/models/lifecycle.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  createDefinitionId,
  Definition,
  type DefinitionId,
} from "../../domain/definitions/definition.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { DefinitionIdIndex } from "../../infrastructure/persistence/definition_id_index.ts";
import type {
  DatastoreSyncOptions,
  DatastoreSyncService,
} from "../../domain/datastore/datastore_sync_service.ts";
import type { Grant } from "../../domain/models/access/grant_model.ts";
import {
  GrantBasedAccessDecisionService,
  type GrantBasedAccessDecisionServiceOptions,
} from "../../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../../domain/access/policy_snapshot_loader.ts";
import type { PolicySnapshotLoader } from "../../domain/access/policy_snapshot_loader.ts";
import type { Principal } from "../../domain/access/principal.ts";
import type { SelectReadableOutputs } from "../../domain/models/repositories.ts";

function createMockSocket(): WebSocket & { sent: string[] } {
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

function createMockSyncService(): {
  service: DatastoreSyncService;
  pushCalls: DatastoreSyncOptions[];
  markDirtyCalls: DatastoreSyncOptions[];
} {
  const pushCalls: DatastoreSyncOptions[] = [];
  const markDirtyCalls: DatastoreSyncOptions[] = [];
  const service: DatastoreSyncService = {
    pullChanged(_options?: DatastoreSyncOptions): Promise<number | void> {
      return Promise.resolve(0);
    },
    pushChanged(options?: DatastoreSyncOptions): Promise<number | void> {
      pushCalls.push(options ?? {});
      return Promise.resolve(0);
    },
    markDirty(options?: DatastoreSyncOptions): Promise<void> {
      markDirtyCalls.push(options ?? {});
      return Promise.resolve();
    },
  };
  return { service, pushCalls, markDirtyCalls };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

const EDIT_TEST_TYPE = ModelType.create("command/shell");

// a file's timestamp can run ahead of Date.now() (Windows), and the index would
// rightly re-read a file it cannot yet trust
const aheadOfFileTimes = () => Date.now() + 60_000;

function createEditCtx(
  repoDir: string,
  definitionRepo: YamlDefinitionRepository,
  syncService?: DatastoreSyncService,
): ConnectionContext {
  return {
    repoDir,
    repoContext: {
      definitionRepo,
    } as unknown as ConnectionContext["repoContext"],
    datastoreConfig: {
      type: "custom",
      provider: "test",
      namespace: "shared",
      config: {},
      datastorePath: "/tmp/test-datastore",
    } as unknown as ConnectionContext["datastoreConfig"],
    datastoreResolver: {} as ConnectionContext["datastoreResolver"],
    syncService,
    authConfig: {
      mode: "none" as const,
      admins: [],
      allowedCollectives: [],
      allowedUsers: [],
      oauthProvider: "",
      groupsField: "collectives",
      restrictedModelTypes: [],
      restrictedCommands: [],
      approveRequiresExplicitGrant: false,
      signalRequiresExplicitGrant: false,
      tagRequiresExplicitGrant: false,
      stepsRequireExplicitGrant: false,
    },
  } as ConnectionContext;
}

Deno.test("handleModelEdit: pushChanged called after edit, per-path markDirty from repo (no bare override)", async () => {
  await withTempDir(async (dir) => {
    const { service, pushCalls, markDirtyCalls } = createMockSyncService();
    const markDirtyHook = (relPath?: string) =>
      service.markDirty(relPath ? { relPath } : undefined);
    const repo = new YamlDefinitionRepository(
      dir,
      undefined,
      undefined,
      false,
      markDirtyHook,
    );
    const definition = Definition.create({
      name: "sync-test-model",
      globalArguments: {},
    });
    await repo.save(EDIT_TEST_TYPE, definition);
    markDirtyCalls.length = 0;

    const ctx = createEditCtx(dir, repo, service);
    const socket = createMockSocket();

    const updatedYaml = stringifyYaml({
      id: definition.id,
      name: "sync-test-model",
      type: "command/shell",
      version: 1,
      tags: { edited: "true" },
      globalArguments: {},
      methods: {},
    });

    await handleModelEdit(
      socket,
      ctx,
      "req-edit",
      { modelIdOrName: "sync-test-model", content: updatedYaml },
      new AbortController(),
      null,
    );

    const response = JSON.parse(socket.sent[0]);
    assertEquals(response.type, "model.edit");
    assertEquals(response.payload.data.status, "updated");

    assertGreater(pushCalls.length, 0);
    assertEquals(pushCalls[0].namespace, "shared");
    const bareCalls = markDirtyCalls.filter((c) => !c.relPath);
    assertEquals(bareCalls.length, 0, "bare markDirty() must not be called");
    const perPathCalls = markDirtyCalls.filter((c) => !!c.relPath);
    assertGreater(perPathCalls.length, 0, "repo must send per-path markDirty");
  });
});

Deno.test("handleModelEdit: works without syncService (local-only mode)", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = Definition.create({
      name: "local-test-model",
      globalArguments: {},
    });
    await repo.save(EDIT_TEST_TYPE, definition);

    const ctx = createEditCtx(dir, repo);
    const socket = createMockSocket();

    const updatedYaml = stringifyYaml({
      id: definition.id,
      name: "local-test-model",
      type: "command/shell",
      version: 1,
      tags: {},
      globalArguments: {},
      methods: {},
    });

    await handleModelEdit(
      socket,
      ctx,
      "req-edit-local",
      { modelIdOrName: "local-test-model", content: updatedYaml },
      new AbortController(),
      null,
    );

    const response = JSON.parse(socket.sent[0]);
    assertEquals(response.type, "model.edit");
    assertEquals(response.payload.data.status, "updated");
  });
});

const EDITOR: Principal = { kind: "user", id: "editor" };

function grant(overrides: Partial<Grant>): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "editor" },
    effect: "allow",
    actions: ["write"],
    resource: { kind: "model", pattern: "*" },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function createPolicyEditCtx(
  repoDir: string,
  definitionRepo: YamlDefinitionRepository,
  grants: Grant[],
  options: GrantBasedAccessDecisionServiceOptions = {},
): ConnectionContext {
  const ctx = createEditCtx(repoDir, definitionRepo);
  return {
    ...ctx,
    authConfig: { ...ctx.authConfig, mode: "token" },
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
        options,
      ),
    } as unknown as PolicySnapshotLoader,
  };
}

async function saveEditModel(
  repo: YamlDefinitionRepository,
  name: string,
  tags: Record<string, string> = {},
): Promise<Definition> {
  const definition = Definition.create({ name, globalArguments: {}, tags });
  await repo.save(EDIT_TEST_TYPE, definition);
  return definition;
}

function editYaml(
  definition: Definition,
  overrides: Record<string, unknown> = {},
): string {
  return stringifyYaml({
    id: definition.id,
    name: definition.name,
    type: "command/shell",
    version: 1,
    tags: definition.tags,
    globalArguments: {},
    methods: {},
    ...overrides,
  });
}

function frames(socket: { sent: string[] }) {
  return socket.sent.map((raw) => JSON.parse(raw));
}

Deno.test("handleModelEdit: rejects a request without content instead of opening an editor on the server", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    await saveEditModel(repo, "no-content-model");
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      createEditCtx(dir, repo),
      "req-no-content",
      { modelIdOrName: "no-content-model" },
      new AbortController(),
      null,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals(sent[0].error.code, "invalid_request");
  });
});

Deno.test("handleModelEdit: a request by id cannot sidestep a name-scoped deny", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "prod-db");
    const ctx = createPolicyEditCtx(dir, repo, [
      grant({}),
      grant({
        effect: "deny",
        resource: { kind: "model", pattern: "prod-*" },
      }),
    ]);
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      ctx,
      "req-by-id",
      {
        modelIdOrName: definition.id,
        content: editYaml(definition, { tags: { edited: "true" } }),
      },
      new AbortController(),
      EDITOR,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    const reread = await repo.findByNameGlobal("prod-db");
    assertEquals(reread?.definition.tags, {});
  });
});

Deno.test("handleModelEdit: a tag-conditioned deny applies to the edited model", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "tagged-model", {
      env: "prod",
    });
    const ctx = createPolicyEditCtx(dir, repo, [
      grant({}),
      grant({ effect: "deny", condition: 'tags.env == "prod"' }),
    ]);
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      ctx,
      "req-tag-deny",
      { modelIdOrName: "tagged-model", content: editYaml(definition) },
      new AbortController(),
      EDITOR,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
  });
});

Deno.test("handleModelEdit: a rename into a denied name sends one error and writes nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "dev-x");
    const ctx = createPolicyEditCtx(dir, repo, [
      grant({}),
      grant({
        effect: "deny",
        resource: { kind: "model", pattern: "prod-*" },
      }),
    ]);
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      ctx,
      "req-rename-denied",
      {
        modelIdOrName: "dev-x",
        content: editYaml(definition, { name: "prod-x" }),
        allowRename: true,
      },
      new AbortController(),
      EDITOR,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals(
      (await repo.findByNameGlobal("dev-x"))?.definition.id,
      definition.id,
    );
    assertEquals(await repo.findByNameGlobal("prod-x"), null);
  });
});

Deno.test("handleModelEdit: an allowed rename saves the edited model", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "dev-y");
    const ctx = createPolicyEditCtx(dir, repo, [grant({})]);
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      ctx,
      "req-rename-allowed",
      {
        modelIdOrName: definition.id,
        content: editYaml(definition, { name: "dev-z" }),
        allowRename: true,
      },
      new AbortController(),
      EDITOR,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "model.edit");
    assertEquals(sent[0].payload.data.name, "dev-z");
    assertEquals(
      (await repo.findByNameGlobal("dev-z"))?.definition.id,
      definition.id,
    );
  });
});

Deno.test("handleModelEdit: reports an unknown model as not found", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      createEditCtx(dir, repo),
      "req-missing",
      { modelIdOrName: "no-such-model", content: "name: no-such-model\n" },
      new AbortController(),
      null,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].error.code, "not_found");
  });
});

function createTeamTagCtx(
  dir: string,
  repo: YamlDefinitionRepository,
  extra: Grant[] = [],
): ConnectionContext {
  return createPolicyEditCtx(dir, repo, [
    grant({}),
    grant({ actions: ["tag"], condition: 'tags.team == "team-a"' }),
    ...extra,
  ], { writeImpliesTag: false });
}

async function editModel(
  ctx: ConnectionContext,
  definition: Definition,
  overrides: Record<string, unknown>,
) {
  const socket = createMockSocket();
  await handleModelEdit(
    socket,
    ctx,
    "req-retag",
    {
      modelIdOrName: definition.name,
      content: editYaml(definition, overrides),
      allowRename: true,
    },
    new AbortController(),
    EDITOR,
  );
  return frames(socket);
}

Deno.test("handleModelEdit: a retag into another team's tag is refused without a tag grant for its current tags", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "other-model", {
      team: "team-b",
    });

    const sent = await editModel(createTeamTagCtx(dir, repo), definition, {
      tags: { team: "team-a" },
    });

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertEquals(sent[0].error.code, "unauthorized");
    const reread = await repo.findByNameGlobal("other-model");
    assertEquals(reread?.definition.tags, { team: "team-b" });
  });
});

Deno.test("handleModelEdit: a retag out of a granted team's tag is refused", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "own-model", {
      team: "team-a",
    });

    const sent = await editModel(createTeamTagCtx(dir, repo), definition, {
      tags: { team: "team-b" },
    });

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    const reread = await repo.findByNameGlobal("own-model");
    assertEquals(reread?.definition.tags, { team: "team-a" });
  });
});

Deno.test("handleModelEdit: a retag within a granted team's tag is saved", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "own-model", {
      team: "team-a",
    });

    const sent = await editModel(createTeamTagCtx(dir, repo), definition, {
      tags: { team: "team-a", env: "prod" },
    });

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "model.edit");
    const reread = await repo.findByNameGlobal("own-model");
    assertEquals(reread?.definition.tags, { team: "team-a", env: "prod" });
  });
});

Deno.test("handleModelEdit: an edit that keeps the tags and name needs no tag grant", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "other-model", {
      team: "team-b",
    });
    const ctx = createPolicyEditCtx(dir, repo, [grant({})], {
      writeImpliesTag: false,
    });

    const sent = await editModel(ctx, definition, { tags: { team: "team-b" } });

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "model.edit");
  });
});

Deno.test("handleModelEdit: a rename into a name-scoped tag grant is refused, so it cannot be followed by a retag", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "other-model", {
      team: "team-b",
    });
    const ctx = createPolicyEditCtx(dir, repo, [
      grant({}),
      grant({
        actions: ["tag"],
        resource: { kind: "model", pattern: "team-a-*" },
      }),
    ], { writeImpliesTag: false });

    const sent = await editModel(ctx, definition, { name: "team-a-loot" });

    assertEquals(sent.length, 1);
    assertEquals(sent[0].error?.code, "unauthorized");
    assertEquals(await repo.findByNameGlobal("team-a-loot"), null);
    assertEquals(
      (await repo.findByNameGlobal("other-model"))?.definition.tags,
      { team: "team-b" },
    );
  });
});

Deno.test("handleModelEdit: an edit carrying the tags it loaded cannot undo a retag stored before it saves", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "own-model", {
      team: "team-a",
    });
    // The handler resolves the model, the edit loads it, and the save re-reads
    // it; another writer moves it to team-b right after the edit loads it.
    let lookups = 0;
    const racing = new Proxy(repo, {
      get(target, prop, receiver) {
        if (prop !== "findByNameGlobal") {
          return Reflect.get(target, prop, receiver);
        }
        return async (name: string) => {
          const found = await target.findByNameGlobal(name);
          if (++lookups === 2) {
            await target.save(
              EDIT_TEST_TYPE,
              Definition.fromData({
                ...definition.toData(),
                tags: { team: "team-b" },
              }),
            );
          }
          return found;
        };
      },
    });

    const sent = await editModel(
      createTeamTagCtx(dir, racing),
      definition,
      { tags: { team: "team-a" } },
    );

    assertEquals(lookups, 3);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].error?.code, "unauthorized");
    assertEquals(
      (await repo.findByNameGlobal("own-model"))?.definition.tags,
      { team: "team-b" },
    );
  });
});

Deno.test("handleModelEdit: a write grant still permits a retag when write implies tag", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "other-model", {
      team: "team-b",
    });

    const sent = await editModel(
      createPolicyEditCtx(dir, repo, [grant({})]),
      definition,
      { tags: { team: "team-a" } },
    );

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "model.edit");
  });
});

Deno.test("handleModelEdit: a restricted model's retag stays an admin decision", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "restricted-model", {
      team: "team-b",
    });
    const base = createPolicyEditCtx(dir, repo, [
      grant({ actions: ["admin"], resource: { kind: "access", pattern: "*" } }),
    ], { writeImpliesTag: false });
    const ctx: ConnectionContext = {
      ...base,
      authConfig: {
        ...base.authConfig,
        restrictedModelTypes: [EDIT_TEST_TYPE.normalized],
      },
    };

    const sent = await editModel(ctx, definition, { tags: { team: "team-a" } });

    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "model.edit");
  });
});

function createDeleteCtx(repoDir: string): ConnectionContext {
  const definitionRepo = new YamlDefinitionRepository(
    repoDir,
    undefined,
    undefined,
    false,
  );
  const base = createEditCtx(repoDir, definitionRepo);
  return {
    ...base,
    repoContext: {
      definitionRepo,
      // The lookup misses before any data is read, so a stub avoids opening a
      // catalog store for the test.
      unifiedDataRepo: {},
    } as unknown as ConnectionContext["repoContext"],
    datastoreResolver: {
      resolvePath: (subdir: string) => join(repoDir, ".swamp", subdir),
    } as unknown as ConnectionContext["datastoreResolver"],
  };
}

for (
  const [label, modelIdOrName] of [
    ["name", "no-such-model"],
    ["id", "8a0f1b2c-3d4e-4f56-8789-0abcdef12345"],
  ]
) {
  Deno.test(`handleModelDelete: a missing model by ${label} replies with the not-found message, not [object Object]`, async () => {
    await withTempDir(async (dir) => {
      const socket = createMockSocket();
      await handleModelDelete(
        socket,
        createDeleteCtx(dir),
        "req-delete",
        { modelIdOrName },
        new AbortController(),
        null,
      );

      const sent = frames(socket);
      assertEquals(sent.length, 1);
      assertEquals(sent[0].type, "error");
      assertEquals(sent[0].error.code, "model_delete_failed");
      assertEquals(
        sent[0].error.message,
        `Behavior not found: ${modelIdOrName}`,
      );
      assertEquals(sent[0].error.details, {
        reason: "not_found",
        entityType: "Model",
      });
    });
  });
}

function linkedWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve"),
          }),
        ],
      }),
    ],
  });
}

Deno.test("handleModelOutputSearch: drops the workflow linkage of a run whose workflow the principal may not read", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const workflowRepo = new YamlWorkflowRepository(dir);
    const definition = await saveEditModel(definitionRepo, "watched");
    const readable = linkedWorkflow("readable-wf");
    const hidden = linkedWorkflow("hidden-wf");
    await workflowRepo.save(readable);
    await workflowRepo.save(hidden);

    const save = (
      startedAt: string,
      provenance: Record<string, unknown>,
    ) =>
      outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: definition.id,
          methodName: "execute",
          status: "succeeded",
          startedAt: new Date(startedAt),
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            ...provenance,
          } as ModelOutput["provenance"],
        }),
      );
    await save("2026-01-01T00:00:00Z", { triggeredBy: "manual" });
    await save("2026-01-02T00:00:00Z", {
      triggeredBy: "workflow",
      workflowId: readable.id,
      workflowRunId: "run-readable",
      stepName: "step-a",
    });
    await save("2026-01-03T00:00:00Z", {
      triggeredBy: "workflow",
      workflowId: hidden.id,
      workflowRunId: "run-hidden",
      stepName: "step-b",
    });

    const base = createPolicyEditCtx(dir, definitionRepo, [
      grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } }),
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "readable-wf" },
      }),
    ]);
    const ctx = {
      ...base,
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo,
      } as unknown as ConnectionContext["repoContext"],
    };
    const socket = createMockSocket();
    await handleModelOutputSearch(
      socket,
      ctx,
      "req-1",
      new AbortController(),
      EDITOR,
      { model: "watched", limit: 2 },
    );

    const [response] = frames(socket);
    assertEquals(response.type, "model.output.search");
    const results = response.payload.data.results;
    assertEquals(results.length, 2);
    assertEquals(results[0].triggeredBy, "workflow");
    assertEquals(results[0].workflowId, undefined);
    assertEquals(results[0].workflowName, undefined);
    assertEquals(results[0].workflowRunId, undefined);
    assertEquals(results[0].stepName, undefined);
    assertEquals(results[1].workflowId, readable.id);
    assertEquals(results[1].workflowName, "readable-wf");
    assertEquals(results[1].workflowRunId, "run-readable");
    assertEquals(results[1].stepName, "step-a");

    const historySocket = createMockSocket();
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      await handleModelMethodHistorySearch(
        historySocket,
        ctx,
        "req-history",
        new AbortController(),
        EDITOR,
        {},
      );
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
    const [history] = frames(historySocket);
    assertEquals(history.type, "model.method.history.search");
    assertEquals(history.payload.data.results.length, 3);
    for (const item of history.payload.data.results) {
      assertEquals(Object.keys(item).sort(), [
        "definitionId",
        "id",
        "methodName",
        "modelName",
        "startedAt",
        "status",
        "type",
      ]);
    }
  });
});

Deno.test("handleModelOutputSearch and handleModelMethodHistorySearch: name history holding many deleted definitions from bounded definition scans", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const workflowRepo = new YamlWorkflowRepository(dir);
    const kept = await saveEditModel(definitionRepo, "kept");
    await saveEditModel(definitionRepo, "unused");

    const save = (definitionId: string, startedAt: Date) =>
      outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: createDefinitionId(definitionId),
          methodName: "execute",
          status: "succeeded",
          startedAt,
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            triggeredBy: "manual",
          } as ModelOutput["provenance"],
        }),
      );
    await save(kept.id, new Date("2026-01-01T00:00:00Z"));
    await save(kept.id, new Date("2026-01-01T00:00:01Z"));
    const deleted = 30;
    for (let i = 0; i < deleted; i++) {
      await save(crypto.randomUUID(), new Date(Date.UTC(2026, 0, 2, 0, 0, i)));
    }

    let findByIdCalls = 0;
    let scans = 0;
    const findById = definitionRepo.findById.bind(definitionRepo);
    definitionRepo.findById = (type, id) => {
      findByIdCalls++;
      return findById(type, id);
    };
    const scanAll = definitionRepo.findAllIncludingAutoGlobal.bind(
      definitionRepo,
    );
    definitionRepo.findAllIncludingAutoGlobal = () => {
      scans++;
      return scanAll();
    };

    // Only the kept model is readable, so the limit must apply after
    // authorization to return its two runs past the newer deleted ones.
    const base = createPolicyEditCtx(dir, definitionRepo, [
      grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "kept" },
      }),
    ]);
    const ctx = {
      ...base,
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo,
      } as unknown as ConnectionContext["repoContext"],
    };
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        { limit: 2 },
      );
      const [response] = frames(socket);
      assertEquals(response.type, "model.output.search");
      assertEquals(
        response.payload.data.results.map((r: { modelName?: string }) =>
          r.modelName
        ),
        ["kept", "kept"],
      );
      assertEquals(findByIdCalls, 0);
      // without a definition index, one scan names the outputs and authorizes
      // them
      assertEquals(scans, 1);

      scans = 0;
      const historySocket = createMockSocket();
      await handleModelMethodHistorySearch(
        historySocket,
        ctx,
        "req-history",
        new AbortController(),
        EDITOR,
        {},
      );
      const [history] = frames(historySocket);
      assertEquals(history.type, "model.method.history.search");
      assertEquals(
        history.payload.data.results.map((r: { modelName?: string }) =>
          r.modelName
        ),
        ["kept", "kept"],
      );
      assertEquals(findByIdCalls, 0);
      assertEquals(scans, 1);
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
});

Deno.test("handleModelOutputSearch and handleModelMethodHistorySearch: with a definition index, read each definition owning an output once and no other (swamp-club#4141)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const kept = await saveEditModel(definitionRepo, "kept");
    const hidden = await saveEditModel(definitionRepo, "hidden");
    const unused = [
      await saveEditModel(definitionRepo, "unused-1"),
      await saveEditModel(definitionRepo, "unused-2"),
    ];
    const save = (definition: Definition, startedAt: string) =>
      outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: definition.id,
          methodName: "execute",
          status: "succeeded",
          startedAt: new Date(startedAt),
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            triggeredBy: "manual",
          },
        }),
      );
    await save(kept, "2026-01-01T00:00:00Z");
    await save(kept, "2026-01-02T00:00:00Z");
    await save(hidden, "2026-01-03T00:00:00Z");

    const reads = new Map<string, number>();
    const readFile = definitionRepo.readDefinitionFile.bind(definitionRepo);
    definitionRepo.readDefinitionFile = (path, segments, isSymlink) => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return readFile(path, segments, isSymlink);
    };
    let scans = 0;
    const scanAll = definitionRepo.findAllIncludingAutoGlobal.bind(
      definitionRepo,
    );
    definitionRepo.findAllIncludingAutoGlobal = () => {
      scans++;
      return scanAll();
    };
    // Settled at once, so a request's check of the index relists nothing.
    const definitionIndex = new DefinitionIdIndex(definitionRepo, {
      racyWindowMs: 0,
      now: aheadOfFileTimes,
    });
    await definitionIndex.begin();

    const base = createPolicyEditCtx(dir, definitionRepo, [
      grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "kept" },
      }),
    ]);
    const ctx: ConnectionContext = {
      ...base,
      definitionIndex,
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      // output search decides each key before its scan reads, and its
      // authorization decides again only the key its results carry, on the same
      // lookups; the history search decides each of its two keys once
      const requests = [
        {
          run: (socket: WebSocket) =>
            handleModelOutputSearch(
              socket,
              ctx,
              "req-search",
              new AbortController(),
              EDITOR,
              {},
            ),
          authorizationLookups: 1,
          scanLookups: 2,
        },
        {
          run: (socket: WebSocket) =>
            handleModelMethodHistorySearch(
              socket,
              ctx,
              "req-history",
              new AbortController(),
              EDITOR,
              {},
            ),
          authorizationLookups: 2,
          scanLookups: undefined,
        },
      ];
      let moved = Date.UTC(2020, 0, 1);
      for (const { run, authorizationLookups, scanLookups } of requests) {
        reads.clear();
        // a file whose stat has not moved is answered without a read, so
        // moving them has each request read its owners
        for (const owner of [kept, hidden]) {
          moved += 1_000;
          await Deno.utime(
            definitionRepo.getPath(EDIT_TEST_TYPE, owner.id),
            new Date(moved),
            new Date(moved),
          );
        }
        await withObservedSpans(async (spans) => {
          const socket = createMockSocket();
          await run(socket);
          const [response] = frames(socket);
          assertEquals(
            response.payload.data.results.map((r: { modelName?: string }) =>
              r.modelName
            ),
            ["kept", "kept"],
          );

          assertEquals(
            Object.fromEntries(reads),
            {
              [definitionRepo.getPath(EDIT_TEST_TYPE, kept.id)]: 1,
              [definitionRepo.getPath(EDIT_TEST_TYPE, hidden.id)]: 1,
            },
          );
          for (const definition of unused) {
            assertEquals(
              reads.has(definitionRepo.getPath(EDIT_TEST_TYPE, definition.id)),
              false,
            );
          }

          const phase = (name: string) =>
            findSpan(spans, `swamp.diagnostic.${name}`).attributes;
          assertEquals(
            phase("definition_names")["swamp.diagnostic.files_read"],
            2,
          );
          assertEquals(
            phase("authorization")["swamp.diagnostic.files_read"],
            undefined,
          );
          assertEquals(
            phase("authorization")["swamp.diagnostic.owner_lookups"],
            authorizationLookups,
          );
          assertEquals(
            phase("authorization")["swamp.diagnostic.owner_lookups_reused"],
            authorizationLookups,
          );
          if (scanLookups !== undefined) {
            assertEquals(
              phase(
                "candidate_authorization",
              )["swamp.diagnostic.owner_lookups"],
              scanLookups,
            );
            assertEquals(
              phase("candidate_authorization")[
                "swamp.diagnostic.owner_lookups_reused"
              ],
              scanLookups,
            );
          }
        });
      }
      assertEquals(scans, 0);
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
});

async function withHeldDefinitionReads(
  owning: number,
  fn: (fixture: {
    ctx: ConnectionContext;
    owners: Definition[];
    unused: Definition[];
    definitionRepo: YamlDefinitionRepository;
    reads: {
      held: Array<PromiseWithResolvers<void>>;
      byPath: Map<string, number>;
      inFlight: number;
      peak: number;
    };
  }) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const owners: Definition[] = [];
    for (let i = 0; i < owning; i++) {
      const owner = await saveEditModel(definitionRepo, `owner-${i}`);
      owners.push(owner);
      await outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: owner.id,
          methodName: "execute",
          status: "succeeded",
          startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            triggeredBy: "manual",
          },
        }),
      );
    }
    const unused = [
      await saveEditModel(definitionRepo, "unused-1"),
      await saveEditModel(definitionRepo, "unused-2"),
    ];
    // Settled at once, so a request's check of the index relists nothing.
    const definitionIndex = new DefinitionIdIndex(definitionRepo, {
      racyWindowMs: 0,
      now: aheadOfFileTimes,
    });
    await definitionIndex.begin();
    // a file whose stat has not moved is answered without a read, so moving
    // them has a request read its owners
    const moved = new Date(Date.UTC(2020, 0, 1));
    for (const owner of owners) {
      await Deno.utime(
        definitionRepo.getPath(EDIT_TEST_TYPE, owner.id),
        moved,
        moved,
      );
    }

    // Held only after the index's first check, which reads every file.
    const reads = {
      held: [] as Array<PromiseWithResolvers<void>>,
      byPath: new Map<string, number>(),
      inFlight: 0,
      peak: 0,
    };
    const readFile = definitionRepo.readDefinitionFile.bind(definitionRepo);
    definitionRepo.readDefinitionFile = async (path, segments, isSymlink) => {
      reads.byPath.set(path, (reads.byPath.get(path) ?? 0) + 1);
      reads.inFlight++;
      reads.peak = Math.max(reads.peak, reads.inFlight);
      const hold = Promise.withResolvers<void>();
      reads.held.push(hold);
      try {
        await hold.promise;
        return await readFile(path, segments, isSymlink);
      } finally {
        reads.inFlight--;
      }
    };

    const ctx: ConnectionContext = {
      ...createPolicyEditCtx(dir, definitionRepo, [
        grant({ actions: ["read"] }),
      ]),
      definitionIndex,
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      await fn({ ctx, owners, unused, definitionRepo, reads });
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
}

Deno.test("handleModelOutputSearch: with a definition index, a repeat request reads no definition file, and a change to an owner reaches the next request, a deny on its tags included (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const owner = await saveEditModel(definitionRepo, "first");
    await outputRepo.save(
      EDIT_TEST_TYPE,
      "execute",
      ModelOutput.create({
        definitionId: owner.id,
        methodName: "execute",
        status: "succeeded",
        startedAt: new Date("2026-01-01T00:00:00Z"),
        provenance: {
          definitionHash: "h",
          modelVersion: "1",
          triggeredBy: "manual",
        },
      }),
    );
    // Settled at once, so only a stat that moved has a request read a file.
    const definitionIndex = new DefinitionIdIndex(definitionRepo, {
      racyWindowMs: 0,
      now: aheadOfFileTimes,
    });
    await definitionIndex.begin();
    const ctx: ConnectionContext = {
      ...createPolicyEditCtx(dir, definitionRepo, [
        grant({ actions: ["read"] }),
        grant({
          effect: "deny",
          actions: ["read"],
          condition: '"env" in tags && tags.env == "prod"',
        }),
      ]),
      definitionIndex,
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });

    const search = async () => {
      let result: { names: unknown[]; filesRead: unknown } | undefined;
      await withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelOutputSearch(
          socket,
          ctx,
          "req-search",
          new AbortController(),
          EDITOR,
          {},
        );
        const [response] = frames(socket);
        result = {
          names: response.payload.data.results.map((
            r: { modelName?: string },
          ) => r.modelName),
          filesRead: findSpan(spans, "swamp.diagnostic.definition_names")
            .attributes["swamp.diagnostic.files_read"],
        };
      });
      return result!;
    };
    const path = definitionRepo.getPath(EDIT_TEST_TYPE, owner.id);
    const yamlWith = (name: string, env: string) =>
      stringifyYaml({
        id: owner.id,
        name,
        version: 1,
        tags: { env },
        globalArguments: {},
      });

    try {
      // Warm from the index's first check, and stays so.
      for (let request = 0; request < 2; request++) {
        assertEquals(await search(), {
          names: ["first"],
          filesRead: undefined,
        });
      }

      // Rewritten in place: the directory's stat does not move.
      await Deno.writeTextFile(path, yamlWith("renamed", "dev"));
      assertEquals(await search(), { names: ["renamed"], filesRead: 1 });
      assertEquals(await search(), {
        names: ["renamed"],
        filesRead: undefined,
      });

      await Deno.writeTextFile(path, yamlWith("renamed", "prod"));
      assertEquals((await search()).names, []);

      // Renamed over, as swamp's saves and a datastore's pulls replace a file.
      await Deno.writeTextFile(`${path}.tmp`, yamlWith("renamed", "qa"));
      await Deno.rename(`${path}.tmp`, path);
      assertEquals((await search()).names, ["renamed"]);

      await Deno.remove(path);
      assertEquals((await search()).names, [undefined]);
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
});

Deno.test("handleModelOutputSearch: looks up the definitions naming its outputs at most 8 at a time, each once, and names each output after its own (swamp-club#4150)", async () => {
  await withHeldDefinitionReads(
    12,
    async ({ ctx, owners, unused, definitionRepo, reads }) => {
      await withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        const search = handleModelOutputSearch(
          socket,
          ctx,
          "req-search",
          new AbortController(),
          EDITOR,
          {},
        );
        await waitFor(() => reads.held.length === 8, "8 lookups in flight");
        for (const hold of [...reads.held].reverse()) hold.resolve();
        for (let i = 8; i < owners.length; i++) {
          await waitFor(() => reads.held.length > i, `lookup ${i + 1}`);
          reads.held[i].resolve();
        }
        await search;

        assertEquals(reads.peak, 8);
        const [response] = frames(socket);
        const names = new Map(owners.map((o) => [o.id as string, o.name]));
        const results = response.payload.data.results as Array<
          { definitionId: string; modelName?: string }
        >;
        assertEquals(results.length, owners.length);
        for (const result of results) {
          assertEquals(result.modelName, names.get(result.definitionId));
        }

        assertEquals(
          Object.fromEntries(reads.byPath),
          Object.fromEntries(
            owners.map((
              o,
            ) => [definitionRepo.getPath(EDIT_TEST_TYPE, o.id), 1]),
          ),
        );
        for (const definition of unused) {
          assertEquals(
            reads.byPath.has(
              definitionRepo.getPath(EDIT_TEST_TYPE, definition.id),
            ),
            false,
          );
        }

        const authorization =
          findSpan(spans, "swamp.diagnostic.authorization").attributes;
        assertEquals(authorization["swamp.diagnostic.files_read"], undefined);
        assertEquals(
          authorization["swamp.diagnostic.owner_lookups_reused"],
          authorization["swamp.diagnostic.owner_lookups"],
        );
      });
    },
  );
});

Deno.test("handleModelOutputSearch: a cancel starts no further definition lookup and replies cancelled (swamp-club#4150)", async () => {
  await withHeldDefinitionReads(12, async ({ ctx, reads }) => {
    const socket = createMockSocket();
    const controller = new AbortController();
    const search = handleModelOutputSearch(
      socket,
      ctx,
      "req-search",
      controller,
      EDITOR,
      {},
    );
    await waitFor(() => reads.held.length === 8, "8 lookups in flight");
    controller.abort();
    for (const hold of reads.held) hold.resolve();
    await search;

    assertEquals(reads.held.length, 8);
    const [response] = frames(socket);
    assertEquals(response.error.code, "cancelled");
  });
});

Deno.test("handleModelOutputSearch: a failed definition lookup starts no further one, and replies only after those in flight finish (swamp-club#4150)", async () => {
  await withHeldDefinitionReads(12, async ({ ctx, reads }) => {
    let inFlightAtReply: number | undefined;
    const socket = createMockSocket();
    const sendFrame = socket.send.bind(socket);
    socket.send = (data: string) => {
      inFlightAtReply ??= reads.inFlight;
      sendFrame(data);
    };
    const search = handleModelOutputSearch(
      socket,
      ctx,
      "req-search",
      new AbortController(),
      EDITOR,
      {},
    );
    await waitFor(() => reads.held.length === 8, "8 lookups in flight");
    const [failing, ...rest] = reads.held;
    failing.reject(new Deno.errors.PermissionDenied("denied"));
    await waitFor(() => reads.inFlight === 7, "the failed read to finish");
    for (const hold of rest) hold.resolve();
    await search;

    assertEquals(reads.held.length, 8);
    assertEquals(inFlightAtReply, 0);
    const [response] = frames(socket);
    assertEquals(response.error.code, "model_output_search_failed");
  });
});

Deno.test("redactWorkflowLinks: keeps every linkage without authorization, drops an unresolved one with it", async () => {
  const items = () => [{
    id: "o1",
    definitionId: "d1",
    type: "command/shell",
    methodName: "execute",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    triggeredBy: "workflow" as const,
    workflowId: "gone",
    workflowRunId: "r1",
    stepName: "s1",
  }];
  const denyAll = () => Promise.resolve(false);

  const open = items();
  await redactWorkflowLinks(open, true, denyAll);
  assertEquals(open[0].workflowRunId, "r1");

  const restricted = items();
  await redactWorkflowLinks(restricted, false, () => Promise.resolve(true));
  assertEquals(restricted[0].workflowId, undefined);
  assertEquals(restricted[0].workflowRunId, undefined);
  assertEquals(restricted[0].stepName, undefined);
});

Deno.test("redactWorkflowLinks: over many items, each keeps or drops its own linkage as its workflow is decided", async () => {
  const items = Array.from({ length: 20_000 }, (_, i) => ({
    id: `o${i}`,
    definitionId: "d1",
    type: "command/shell",
    methodName: "execute",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    triggeredBy: "workflow" as const,
    workflowId: `w${i % 3}`,
    workflowName: `workflow-${i % 3}`,
    workflowRunId: `r${i}`,
    stepName: "s1",
  }));
  await redactWorkflowLinks(
    items,
    false,
    (workflow) => Promise.resolve(workflow.workflowId !== "w1"),
  );
  assertEquals(
    items.every((item, i) =>
      i % 3 === 1
        ? item.workflowRunId === undefined && item.workflowId === undefined
        : item.workflowRunId === `r${i}`
    ),
    true,
  );
});

function linkedItems(count: number, workflows: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `o${i}`,
    definitionId: "d1",
    type: "command/shell",
    methodName: "execute",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    triggeredBy: "workflow" as const,
    workflowId: `w${i % workflows}`,
    workflowName: `workflow-${i % workflows}`,
    workflowRunId: `r${i}`,
    stepName: "s1",
  }));
}

Deno.test("redactWorkflowLinks: decides distinct workflows concurrently, at most 8 at a time, each once", async () => {
  const items = linkedItems(5_000, 20);
  const asked: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const waiting: Array<() => void> = [];
  const redaction = redactWorkflowLinks(items, false, (workflow) => {
    asked.push(workflow.workflowId);
    inFlight++;
    peak = Math.max(peak, inFlight);
    return new Promise<boolean>((resolve) => {
      waiting.push(() => {
        inFlight--;
        resolve(workflow.workflowId !== "w1");
      });
    });
  });
  await waitFor(() => waiting.length === 8, "8 lookups in flight");
  while (waiting.length > 0 || asked.length < 20) {
    await waitFor(() => waiting.length > 0, "a lookup in flight");
    waiting.shift()!();
  }
  await redaction;

  assertEquals(peak, 8);
  assertEquals(new Set(asked).size, 20);
  assertEquals(asked.length, 20);
  assertEquals(
    items.every((item, i) =>
      i % 20 === 1
        ? item.workflowRunId === undefined
        : item.workflowRunId === `r${i}`
    ),
    true,
  );
});

Deno.test("redactWorkflowLinks: asks nothing when the server has no authorization", async () => {
  const items = linkedItems(100, 5);
  let asked = 0;
  await redactWorkflowLinks(items, true, () => {
    asked++;
    return Promise.resolve(false);
  });
  assertEquals(asked, 0);
  assertEquals(items.every((item, i) => item.workflowRunId === `r${i}`), true);
});

Deno.test("handleModelEdit: a rename without allowRename is refused and writes nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "keep-me");
    const ctx = createPolicyEditCtx(dir, repo, [grant({})]);
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      ctx,
      "req-rename-unasked",
      {
        modelIdOrName: "keep-me",
        content: editYaml(definition, { name: "keep-me-template" }),
      },
      new AbortController(),
      EDITOR,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertStringIncludes(sent[0].error.message, "--allow-rename");
    assertEquals(
      (await repo.findByNameGlobal("keep-me"))?.definition.id,
      definition.id,
    );
    assertEquals(await repo.findByNameGlobal("keep-me-template"), null);
  });
});

Deno.test("handleModelEdit: an allowed rename onto another model's name leaves both intact", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const mover = await saveEditModel(repo, "mover");
    const holder = await saveEditModel(repo, "holder");
    const ctx = createPolicyEditCtx(dir, repo, [grant({})]);
    const socket = createMockSocket();

    await handleModelEdit(
      socket,
      ctx,
      "req-rename-taken",
      {
        modelIdOrName: "mover",
        content: editYaml(mover, { name: "holder" }),
        allowRename: true,
      },
      new AbortController(),
      EDITOR,
    );

    const sent = frames(socket);
    assertEquals(sent.length, 1);
    assertEquals(sent[0].type, "error");
    assertStringIncludes(sent[0].error.message, "already has that name");
    assertEquals(
      (await repo.findByNameGlobal("mover"))?.definition.id,
      mover.id,
    );
    assertEquals(
      (await repo.findByNameGlobal("holder"))?.definition.id,
      holder.id,
    );
  });
});

Deno.test("handleModelEdit: records the edited model and the requesting principal on the span", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "traced-model");
    await withCapturedSpans(async (spans) => {
      await handleModelEdit(
        createMockSocket(),
        createPolicyEditCtx(dir, repo, [grant({})]),
        "req-edit-traced",
        { modelIdOrName: definition.id, content: editYaml(definition) },
        new AbortController(),
        EDITOR,
      );
      const span = findSpan(spans, "swamp.model.edit");
      assertEquals(span.attributes["model.name"], "traced-model");
      assertEquals(span.attributes["model.id"], definition.id);
      assertEquals(span.attributes["auth.principal.id"], "user:editor");
    });
  });
});

Deno.test("handleModelEdit: records no principal on the span for an unauthenticated request", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "anonymous-model");
    await withCapturedSpans(async (spans) => {
      await handleModelEdit(
        createMockSocket(),
        createEditCtx(dir, repo),
        "req-edit-anonymous",
        { modelIdOrName: definition.id, content: editYaml(definition) },
        new AbortController(),
        null,
      );
      const span = findSpan(spans, "swamp.model.edit");
      assertEquals(span.attributes["model.name"], "anonymous-model");
      assertEquals(span.attributes["auth.principal.id"], undefined);
    });
  });
});

Deno.test("handleModelCreate: records the requesting principal on the span", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    await withCapturedSpans(async (spans) => {
      await handleModelCreate(
        createMockSocket(),
        createEditCtx(dir, repo),
        "req-create-traced",
        { typeArg: "command/shell", name: "created-model" },
        new AbortController(),
        EDITOR,
      );
      const span = findSpan(spans, "swamp.model.create");
      assertEquals(span.attributes["model.name"], "created-model");
      assertEquals(span.attributes["auth.principal.id"], "user:editor");
    });
  });
});

Deno.test("handleModelDelete: records the deleted model and the requesting principal on the span", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir, undefined, undefined, false);
    const definition = await saveEditModel(repo, "doomed-model");
    const base = createDeleteCtx(dir);
    const ctx = {
      ...base,
      repoContext: {
        ...base.repoContext,
        // The model has no data, so only the lookup is ever called.
        unifiedDataRepo: { findAllForModel: () => Promise.resolve([]) },
      },
    } as unknown as ConnectionContext;
    await withCapturedSpans(async (spans) => {
      await handleModelDelete(
        createMockSocket(),
        ctx,
        "req-delete-traced",
        { modelIdOrName: definition.id },
        new AbortController(),
        EDITOR,
      );
      const span = findSpan(spans, "swamp.model.delete");
      assertEquals(span.attributes["model.name"], "doomed-model");
      assertEquals(span.attributes["model.id"], definition.id);
      assertEquals(span.attributes["auth.principal.id"], "user:editor");
    });
  });
});

async function saveRunUnder(
  repoDir: string,
  datastore: { path: string; namespace?: string } | undefined,
  logFile?: string,
): Promise<{ ctx: ConnectionContext; output: ModelOutput }> {
  const definitionRepo = new YamlDefinitionRepository(repoDir);
  const definition = await saveEditModel(definitionRepo, "watched");
  const resolver = new DefaultDatastorePathResolver(repoDir, {
    type: "filesystem",
    path: datastore?.path ?? join(repoDir, ".swamp"),
    ...(datastore?.namespace ? { namespace: datastore.namespace } : {}),
  });
  const outputRepo = new YamlOutputRepository(
    repoDir,
    resolver.resolvePath("outputs"),
  );
  const ownLog = join(
    repoDir,
    ".swamp",
    "outputs",
    "command",
    "shell",
    "execute",
    `${definition.id}.log`,
  );
  await Deno.mkdir(join(ownLog, ".."), { recursive: true });
  await Deno.writeTextFile(ownLog, "hello from the run\n");
  const output = ModelOutput.create({
    definitionId: definition.id,
    methodName: "execute",
    status: "succeeded",
    startedAt: new Date("2026-01-01T00:00:00Z"),
    provenance: {
      definitionHash: "h",
      modelVersion: "1",
      triggeredBy: "manual",
    } as ModelOutput["provenance"],
    logFile: logFile ?? ownLog,
  });
  await outputRepo.save(EDIT_TEST_TYPE, "execute", output);
  const ctx = {
    ...createEditCtx(repoDir, definitionRepo),
    datastoreResolver: resolver,
  } as ConnectionContext;
  return { ctx, output };
}

async function withEditTestTypeRegistered(fn: () => Promise<void>) {
  modelRegistry.register({
    type: EDIT_TEST_TYPE,
    version: "2026.01.01.1",
    methods: {},
  });
  try {
    await fn();
  } finally {
    modelRegistry.invalidateType(EDIT_TEST_TYPE);
  }
}

for (
  const [label, layout] of [
    ["a filesystem datastore outside the repo", { namespace: undefined }],
    ["a namespaced datastore", { namespace: "team-a" }],
  ] as const
) {
  Deno.test(`handleModelMethodHistoryGet, handleModelOutputGet and handleModelMethodHistoryLogs: find a run whose record is in ${label}`, async () => {
    await withEditTestTypeRegistered(() =>
      withTempDir(async (dir) => {
        const repoDir = join(dir, "repo");
        const { ctx, output } = await saveRunUnder(repoDir, {
          path: join(dir, "datastore"),
          namespace: layout.namespace,
        });
        for (const ref of [output.id, output.id.slice(0, 8), "watched"]) {
          const historySocket = createMockSocket();
          await handleModelMethodHistoryGet(
            historySocket,
            ctx,
            "req-history-get",
            { outputIdOrModelName: ref },
            new AbortController(),
            null,
          );
          const [history] = frames(historySocket);
          assertEquals(
            history.type,
            "model.method.history.get",
            JSON.stringify(history),
          );
          assertEquals(history.payload.data.id, output.id);

          const outputSocket = createMockSocket();
          await handleModelOutputGet(
            outputSocket,
            ctx,
            "req-output-get",
            { outputIdOrModelName: ref },
            new AbortController(),
            null,
          );
          const [got] = frames(outputSocket);
          assertEquals(got.type, "model.output.get", JSON.stringify(got));
          assertEquals(got.payload.data.id, output.id);

          const logsSocket = createMockSocket();
          await handleModelMethodHistoryLogs(
            logsSocket,
            ctx,
            "req-history-logs",
            { outputIdOrModelName: ref },
            new AbortController(),
            null,
          );
          const [logs] = frames(logsSocket);
          assertEquals(
            logs.type,
            "model.method.history.logs",
            JSON.stringify(logs),
          );
          assertEquals(logs.payload.data.type, "log");
          assertEquals(logs.payload.data.log.lines, ["hello from the run"]);
        }
      })
    );
  });
}

Deno.test("model output and history reads: a methods-scoped read grant decides by the method that produced the output", async () => {
  await withEditTestTypeRegistered(() =>
    withTempDir(async (dir) => {
      const repoDir = join(dir, "repo");
      const { ctx, output } = await saveRunUnder(repoDir, undefined);
      const scopedTo = (methods: string[]): ConnectionContext => ({
        ...ctx,
        authConfig: { ...ctx.authConfig, mode: "token" },
        policySnapshotLoader: {
          decisionService: new GrantBasedAccessDecisionService(
            new PolicySnapshot(
              [grant({
                actions: ["read"],
                resource: { kind: "model", pattern: "watched" },
                methods,
              })],
              [],
              createConditionEvaluator(),
            ),
          ),
        } as unknown as PolicySnapshotLoader,
      });
      const reads = [
        handleModelOutputGet,
        handleModelMethodHistoryGet,
        handleModelMethodHistoryLogs,
      ];
      for (const ref of [output.id, "watched"]) {
        for (const read of reads) {
          const allowed = createMockSocket();
          await read(
            allowed,
            scopedTo(["execute"]),
            "req",
            { outputIdOrModelName: ref },
            new AbortController(),
            EDITOR,
          );
          const [ok] = frames(allowed);
          assert(
            ok.type !== "error",
            `${read.name} ${ref}: ${JSON.stringify(ok)}`,
          );

          const refused = createMockSocket();
          await read(
            refused,
            scopedTo(["other"]),
            "req",
            { outputIdOrModelName: ref },
            new AbortController(),
            EDITOR,
          );
          const [denied] = frames(refused);
          assertEquals(
            denied.error?.code,
            "unauthorized",
            `${read.name} ${ref}`,
          );
        }
      }
    })
  );
});

Deno.test("handleModelMethodDescribe: a methods-scoped read grant admits describing only its methods", async () => {
  await withEditTestTypeRegistered(() =>
    withTempDir(async (dir) => {
      const definitionRepo = new YamlDefinitionRepository(dir);
      await saveEditModel(definitionRepo, "scoped-model");
      const ctx = createPolicyEditCtx(dir, definitionRepo, [
        grant({
          actions: ["read"],
          resource: { kind: "model", pattern: "scoped-model" },
          methods: ["execute"],
        }),
      ]);
      const describe = async (methodName: string) => {
        const socket = createMockSocket();
        await handleModelMethodDescribe(
          socket,
          ctx,
          "req",
          { modelIdOrName: "scoped-model", methodName },
          new AbortController(),
          EDITOR,
        );
        return frames(socket)[0];
      };
      assert((await describe("execute")).error?.code !== "unauthorized");
      assertEquals((await describe("other")).error?.code, "unauthorized");
    })
  );
});

Deno.test("model requests that name no method: a methods-scoped grant does not admit get, edit or delete", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const definition = await saveEditModel(definitionRepo, "scoped-model");
    const ctx = createPolicyEditCtx(dir, definitionRepo, [
      grant({
        actions: ["read", "write"],
        resource: { kind: "model", pattern: "scoped-model" },
        methods: ["execute"],
      }),
    ]);
    const unscoped = createPolicyEditCtx(dir, definitionRepo, [
      grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "scoped-model" },
      }),
    ]);

    const get = async (c: ConnectionContext) => {
      const socket = createMockSocket();
      await handleModelGet(
        socket,
        c,
        "req",
        { modelIdOrName: "scoped-model" },
        new AbortController(),
        EDITOR,
      );
      return frames(socket)[0];
    };
    assertEquals((await get(ctx)).error?.code, "unauthorized");
    assertEquals((await get(unscoped)).type, "model.get");

    const editSocket = createMockSocket();
    await handleModelEdit(
      editSocket,
      ctx,
      "req",
      { modelIdOrName: "scoped-model", content: editYaml(definition) },
      new AbortController(),
      EDITOR,
    );
    assertEquals(frames(editSocket)[0].error?.code, "unauthorized");

    const deleteSocket = createMockSocket();
    await handleModelDelete(
      deleteSocket,
      ctx,
      "req",
      { modelIdOrName: "scoped-model" },
      new AbortController(),
      EDITOR,
    );
    assertEquals(frames(deleteSocket)[0].error?.code, "unauthorized");
    assert(await definitionRepo.findByName(EDIT_TEST_TYPE, "scoped-model"));
  });
});

Deno.test("handleModelMethodHistoryLogs: never reads a log file outside the repo's outputs directory", async () => {
  await withEditTestTypeRegistered(() =>
    withTempDir(async (dir) => {
      const secret = join(dir, "secret.txt");
      await Deno.writeTextFile(secret, "server secret\n");
      const repoDir = join(dir, "repo");
      const escapeLink = join(repoDir, ".swamp", "outputs", "escape.log");

      for (const logFile of [secret, escapeLink]) {
        await Deno.remove(repoDir, { recursive: true }).catch(() => {});
        await Deno.mkdir(join(repoDir, ".swamp", "outputs"), {
          recursive: true,
        });
        await Deno.symlink(secret, escapeLink, { type: "file" });
        const { ctx, output } = await saveRunUnder(repoDir, undefined, logFile);

        const socket = createMockSocket();
        await handleModelMethodHistoryLogs(
          socket,
          ctx,
          "req-history-logs",
          { outputIdOrModelName: output.id },
          new AbortController(),
          null,
        );
        const [logs] = frames(socket);
        assertEquals(
          logs.type,
          "model.method.history.logs",
          JSON.stringify(logs),
        );
        assertEquals(logs.payload.data.type, "empty_log", logFile);
        assertEquals(JSON.stringify(logs).includes("server secret"), false);
      }
    })
  );
});

Deno.test("handleModelMethodHistoryLogs: reads a workflow step's log from its workflow run", async () => {
  await withEditTestTypeRegistered(() =>
    withTempDir(async (dir) => {
      const repoDir = join(dir, "repo");
      const workflowLog = join(
        repoDir,
        ".swamp",
        "workflow-runs",
        crypto.randomUUID(),
        "workflow-run-1.log",
      );
      await Deno.mkdir(join(workflowLog, ".."), { recursive: true });
      await Deno.writeTextFile(workflowLog, "hello from the workflow\n");
      const { ctx, output } = await saveRunUnder(
        repoDir,
        { path: join(dir, "datastore") },
        workflowLog,
      );

      const socket = createMockSocket();
      await handleModelMethodHistoryLogs(
        socket,
        ctx,
        "req-history-logs",
        { outputIdOrModelName: output.id },
        new AbortController(),
        null,
      );
      const [logs] = frames(socket);
      assertEquals(
        logs.type,
        "model.method.history.logs",
        JSON.stringify(logs),
      );
      assertEquals(logs.payload.data.type, "log");
      assertEquals(logs.payload.data.log.lines, ["hello from the workflow"]);
    })
  );
});

Deno.test("handleModelOutputSearch: a limit counts only outputs the caller may read, and exports output_search phases", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    await disableOutputSummaries(dir);
    const readable = await saveEditModel(definitionRepo, "readable");
    const hidden = await saveEditModel(definitionRepo, "hidden");
    const save = (definition: Definition, startedAt: string) =>
      outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: definition.id,
          methodName: "execute",
          status: "succeeded",
          startedAt: new Date(startedAt),
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            triggeredBy: "manual",
          },
        }),
      );
    await save(readable, "2026-01-01T00:00:00Z");
    await save(readable, "2026-01-02T00:00:00Z");
    await save(hidden, "2026-01-03T00:00:00Z");
    await save(hidden, "2026-01-04T00:00:00Z");
    await save(hidden, "2026-01-05T00:00:00Z");

    const base = createPolicyEditCtx(dir, definitionRepo, [
      grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "readable" },
      }),
    ]);
    const ctx = {
      ...base,
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      await withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelOutputSearch(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          EDITOR,
          { limit: 2 },
        );

        const [response] = frames(socket);
        assertEquals(response.type, "model.output.search");
        assertEquals(
          response.payload.data.results.map((r: { startedAt: string }) =>
            r.startedAt
          ),
          ["2026-01-02T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
        );
        const phase = (name: string) =>
          findSpan(spans, `swamp.diagnostic.${name}`).attributes;
        assertEquals(
          phase("candidate_scan")["swamp.diagnostic.area"],
          "output_search",
        );
        assertEquals(phase("candidate_scan")["swamp.diagnostic.candidates"], 2);
        assertEquals(phase("candidate_scan")["swamp.diagnostic.files_read"], 2);
        assertEquals(
          phase("candidate_scan")["swamp.diagnostic.skipped_by_authorization"],
          3,
        );
        const [files, records] = diagnosticPhases(
          spans,
          "candidate_authorization",
        ).map((span) => span.attributes);
        assertEquals(files["swamp.diagnostic.keys"], 2);
        assertEquals(files["swamp.diagnostic.readable_keys"], 1);
        assertEquals(records["swamp.diagnostic.keys"], 2);
        assertEquals(records["swamp.diagnostic.readable_keys"], 2);
        assertEquals(phase("authorization")["swamp.diagnostic.items"], 2);
        assertEquals(phase("authorization")["swamp.diagnostic.readable"], 2);
        assertEquals(phase("response")["swamp.diagnostic.results"], 2);
      });
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
});

function usageSummaryCtx(
  dir: string,
  definitionRepo: YamlDefinitionRepository,
  outputRepo: YamlOutputRepository,
  workflowRepo: YamlWorkflowRepository,
  grants: Grant[],
) {
  return {
    ...createPolicyEditCtx(dir, definitionRepo, grants),
    repoContext: {
      definitionRepo,
      outputRepo,
      workflowRepo,
    } as unknown as ConnectionContext["repoContext"],
  };
}

function saveUsageOutput(
  outputRepo: YamlOutputRepository,
  definition: Definition,
  methodName: string,
  startedAt: string,
  status: "succeeded" | "failed" = "succeeded",
  provenance: Record<string, unknown> = { triggeredBy: "manual" },
) {
  return outputRepo.save(
    EDIT_TEST_TYPE,
    methodName,
    ModelOutput.create({
      definitionId: definition.id,
      methodName,
      status,
      startedAt: new Date(startedAt),
      provenance: {
        definitionHash: "h",
        modelVersion: "1",
        ...provenance,
      } as ModelOutput["provenance"],
    }),
  );
}

Deno.test("handleModelUsageSummary: counts only what the principal may read, and exports output_search phases", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const readable = await saveEditModel(definitionRepo, "readable");
    const hidden = await saveEditModel(definitionRepo, "hidden");
    await saveUsageOutput(
      outputRepo,
      readable,
      "execute",
      "2026-01-01T00:00:00Z",
    );
    await saveUsageOutput(
      outputRepo,
      readable,
      "execute",
      "2026-01-02T00:00:00Z",
      "failed",
    );
    await saveUsageOutput(
      outputRepo,
      hidden,
      "execute",
      "2026-01-03T00:00:00Z",
    );
    await saveUsageOutput(outputRepo, hidden, "check", "2026-01-04T00:00:00Z");

    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      outputRepo,
      new YamlWorkflowRepository(dir),
      [grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "readable" },
      })],
    );
    await withEditTestTypeRegistered(() =>
      withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelUsageSummary(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          EDITOR,
          {},
        );

        const [response] = frames(socket);
        assertEquals(response.type, "model.usage.summary");
        const { totals, models } = response.payload.data;
        assertEquals(totals, { executions: 2, failed: 1 });
        assertEquals(models.length, 1);
        assertEquals(models[0].modelName, "readable");
        assertEquals(models[0].definitionId, readable.id);
        assertEquals(models[0].executions, 2);
        assertEquals(models[0].failed, 1);
        assertEquals(models[0].methods, ["execute"]);
        assertEquals(models[0].lastStartedAt, "2026-01-02T00:00:00.000Z");

        const phase = (name: string) =>
          findSpan(spans, `swamp.diagnostic.${name}`).attributes;
        assertEquals(
          phase("candidate_scan")["swamp.diagnostic.area"],
          "output_search",
        );
        assertEquals(phase("candidate_scan")["swamp.diagnostic.candidates"], 2);
        assertEquals(phase("authorization")["swamp.diagnostic.items"], 2);
        assertEquals(phase("authorization")["swamp.diagnostic.groups"], 1);
        assertEquals(phase("authorization")["swamp.diagnostic.readable"], 2);
        assertEquals(phase("response")["swamp.diagnostic.results"], 1);
      })
    );
  });
});

Deno.test("handleModelUsageSummary: a warm read answers from the output summaries, with a window or without one", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(
      dir,
      undefined,
      undefined,
      undefined,
      // past the racy window, so the saved records get rows
      () => Date.now() + 60_000,
    );
    const model = await saveEditModel(definitionRepo, "readable");
    await saveUsageOutput(outputRepo, model, "execute", "2026-01-01T00:00:00Z");
    await saveUsageOutput(
      outputRepo,
      model,
      "execute",
      "2026-01-02T00:00:00Z",
      "failed",
    );

    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      outputRepo,
      new YamlWorkflowRepository(dir),
      [grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "readable" },
      })],
    );
    const read = async (payload: { since?: string }) => {
      const socket = createMockSocket();
      await handleModelUsageSummary(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        payload,
      );
      const [response] = frames(socket);
      assertEquals(response.type, "model.usage.summary");
      assertEquals(response.payload.data.totals, { executions: 2, failed: 1 });
    };

    await withEditTestTypeRegistered(async () => {
      for (const payload of [{}, { since: "2025-12-01T00:00:00Z" }]) {
        await read(payload);
        await withObservedSpans(async (spans) => {
          await read(payload);
          const scan =
            findSpan(spans, "swamp.diagnostic.candidate_scan").attributes;
          assertEquals(scan["swamp.diagnostic.files_read"], undefined);
          assertEquals(scan["swamp.diagnostic.summary_rows_used"], 2);
        });
      }
    });
  });
});

Deno.test("handleModelUsageSummary: reports zero readable when nothing is", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const hidden = await saveEditModel(definitionRepo, "hidden");
    await saveUsageOutput(
      outputRepo,
      hidden,
      "execute",
      "2026-01-01T00:00:00Z",
    );

    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      outputRepo,
      new YamlWorkflowRepository(dir),
      [grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "other" },
      })],
    );
    await withEditTestTypeRegistered(() =>
      withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelUsageSummary(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          EDITOR,
          {},
        );

        const { totals, models } = frames(socket)[0].payload.data;
        assertEquals(totals, { executions: 0, failed: 0 });
        assertEquals(models, []);
        assertEquals(
          findSpan(spans, "swamp.diagnostic.authorization")
            .attributes["swamp.diagnostic.readable"],
          0,
        );
      })
    );
  });
});

Deno.test("handleModelUsageSummary: outputs recorded under a type the definition no longer has keep a row", async () => {
  const oldType = ModelType.create("command/previous");
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "moved");
    await saveUsageOutput(outputRepo, model, "execute", "2026-01-02T00:00:00Z");
    await outputRepo.save(
      oldType,
      "execute",
      ModelOutput.create({
        definitionId: model.id,
        methodName: "execute",
        status: "failed",
        startedAt: new Date("2026-01-01T00:00:00Z"),
        provenance: {
          definitionHash: "h",
          modelVersion: "1",
          triggeredBy: "manual",
        },
      }),
    );

    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      outputRepo,
      new YamlWorkflowRepository(dir),
      [grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } })],
    );
    modelRegistry.register({
      type: oldType,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      await withEditTestTypeRegistered(async () => {
        const socket = createMockSocket();
        await handleModelUsageSummary(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          EDITOR,
          {},
        );

        const { totals, models } = frames(socket)[0].payload.data;
        assertEquals(totals, { executions: 2, failed: 1 });
        assertEquals(
          models.map((m: { modelName: string; executions: number }) => [
            m.modelName,
            m.executions,
          ]),
          [["moved", 1], ["moved", 1]],
        );
      });
    } finally {
      modelRegistry.invalidateType(oldType);
    }
  });
});

Deno.test("handleModelUsageSummary: a methods-scoped grant counts only that method", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "scoped");
    await saveUsageOutput(outputRepo, model, "allowed", "2026-01-01T00:00:00Z");
    await saveUsageOutput(
      outputRepo,
      model,
      "refused",
      "2026-01-02T00:00:00Z",
      "failed",
    );

    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      outputRepo,
      new YamlWorkflowRepository(dir),
      [grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "scoped" },
        methods: ["allowed"],
      })],
    );
    await withEditTestTypeRegistered(async () => {
      const socket = createMockSocket();
      await handleModelUsageSummary(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        {},
      );

      const { totals, models } = frames(socket)[0].payload.data;
      assertEquals(totals, { executions: 1, failed: 0 });
      assertEquals(models[0].methods, ["allowed"]);
      assertEquals(models[0].lastStartedAt, "2026-01-01T00:00:00.000Z");
      assertEquals(
        models[0].recent.map((o: { methodName: string }) => o.methodName),
        ["allowed"],
      );
    });
  });
});

Deno.test("handleModelUsageSummary: drops the workflow linkage of a recent output whose workflow the principal may not read", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const workflowRepo = new YamlWorkflowRepository(dir);
    const model = await saveEditModel(definitionRepo, "watched");
    const shown = linkedWorkflow("readable-wf");
    const hidden = linkedWorkflow("hidden-wf");
    await workflowRepo.save(shown);
    await workflowRepo.save(hidden);
    await saveUsageOutput(
      outputRepo,
      model,
      "execute",
      "2026-01-01T00:00:00Z",
      "succeeded",
      {
        triggeredBy: "workflow",
        workflowId: shown.id,
        workflowRunId: "run-readable",
        stepName: "step-a",
      },
    );
    await saveUsageOutput(
      outputRepo,
      model,
      "execute",
      "2026-01-02T00:00:00Z",
      "succeeded",
      {
        triggeredBy: "workflow",
        workflowId: hidden.id,
        workflowRunId: "run-hidden",
        stepName: "step-b",
      },
    );

    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      outputRepo,
      workflowRepo,
      [
        grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } }),
        grant({
          actions: ["read"],
          resource: { kind: "workflow", pattern: "readable-wf" },
        }),
      ],
    );
    await withEditTestTypeRegistered(async () => {
      const socket = createMockSocket();
      await handleModelUsageSummary(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        {},
      );

      const [newest, oldest] = frames(socket)[0].payload.data.models[0].recent;
      assertEquals(newest.triggeredBy, "workflow");
      assertEquals(newest.workflowId, undefined);
      assertEquals(newest.workflowName, undefined);
      assertEquals(newest.workflowRunId, undefined);
      assertEquals(newest.stepName, undefined);
      assertEquals(oldest.workflowId, shown.id);
      assertEquals(oldest.workflowName, "readable-wf");
      assertEquals(oldest.workflowRunId, "run-readable");
      assertEquals(oldest.stepName, "step-a");
    });
  });
});

Deno.test("handleModelUsageSummary: answers cancelled once the request is cancelled", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "busy");
    await saveUsageOutput(outputRepo, model, "execute", "2026-01-01T00:00:00Z");

    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      outputRepo,
      new YamlWorkflowRepository(dir),
      [grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } })],
    );
    await withEditTestTypeRegistered(async () => {
      const socket = createMockSocket();
      const controller = new AbortController();
      controller.abort();
      await handleModelUsageSummary(
        socket,
        ctx,
        "req-1",
        controller,
        EDITOR,
        {},
      );

      const [response] = frames(socket);
      assertEquals(response.type, "error");
      assertEquals(response.error.code, "cancelled");
    });
  });
});

Deno.test("handleModelUsageSummary: refuses a malformed bound", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      new YamlOutputRepository(dir),
      new YamlWorkflowRepository(dir),
      [grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } })],
    );
    const socket = createMockSocket();
    await handleModelUsageSummary(
      socket,
      ctx,
      "req-1",
      new AbortController(),
      EDITOR,
      { since: "whenever" },
    );

    const [response] = frames(socket);
    assertEquals(response.type, "error");
    assertEquals(response.error.code, "model_usage_summary_failed");
  });
});

Deno.test("handleModelUsageSummary: rejects a principal with no model read grant", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const ctx = usageSummaryCtx(
      dir,
      definitionRepo,
      new YamlOutputRepository(dir),
      new YamlWorkflowRepository(dir),
      [],
    );
    const socket = createMockSocket();
    await handleModelUsageSummary(
      socket,
      ctx,
      "req-1",
      new AbortController(),
      EDITOR,
      {},
    );

    assertEquals(frames(socket)[0].type, "error");
  });
});

Deno.test("handleModelOutputSearch: names workflows through the repository's per-request view", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const workflowRepo = new YamlWorkflowRepository(dir);
    const definition = await saveEditModel(definitionRepo, "watched");
    const workflow = linkedWorkflow("nightly");
    await workflowRepo.save(workflow);
    await outputRepo.save(
      EDIT_TEST_TYPE,
      "execute",
      ModelOutput.create({
        definitionId: definition.id,
        methodName: "execute",
        status: "succeeded",
        startedAt: new Date("2026-01-01T00:00:00Z"),
        provenance: {
          definitionHash: "h",
          modelVersion: "1",
          triggeredBy: "workflow",
          workflowId: workflow.id,
          workflowRunId: "run-1",
          stepName: "gate",
        },
      }),
    );
    let views = 0;
    let rawListings = 0;
    const counted = Object.assign(
      Object.create(workflowRepo) as YamlWorkflowRepository,
      {
        memoizedView: () => {
          views++;
          return workflowRepo;
        },
        findAll: () => {
          rawListings++;
          return workflowRepo.findAll();
        },
      },
    );
    const ctx = {
      ...createEditCtx(dir, definitionRepo),
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: counted,
      } as unknown as ConnectionContext["repoContext"],
    };

    const socket = createMockSocket();
    await handleModelOutputSearch(
      socket,
      ctx,
      "req-1",
      new AbortController(),
      null,
      { model: "watched" },
    );

    const [response] = frames(socket);
    assertEquals(response.payload.data.results[0].workflowName, "nightly");
    assertGreater(views, 0);
    assertEquals(rawListings, 0);
  });
});

Deno.test("handleModelOutputSearch: a model's search skips its outputs named outside since and until without reading them (swamp-club#4058)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const watched = await saveEditModel(definitionRepo, "watched");
    const other = await saveEditModel(definitionRepo, "other");
    const save = (definition: Definition, startedAt: string) =>
      outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: definition.id,
          methodName: "execute",
          status: "succeeded",
          startedAt: new Date(startedAt),
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            triggeredBy: "manual",
          },
        }),
      );
    await save(watched, "2026-01-01T00:00:00Z");
    await save(watched, "2026-01-02T00:00:00Z");
    await save(watched, "2026-01-03T00:00:00Z");
    await save(other, "2026-01-02T12:00:00Z");
    const ctx = {
      ...createEditCtx(dir, definitionRepo),
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };

    for (
      const [window, expected, read] of [
        [
          { since: "2026-01-02T00:00:00Z" },
          ["2026-01-03T00:00:00.000Z", "2026-01-02T00:00:00.000Z"],
          2,
        ],
        [
          { since: "2026-01-02T00:00:00Z", until: "2026-01-03T00:00:00Z" },
          ["2026-01-02T00:00:00.000Z"],
          1,
        ],
      ] as const
    ) {
      await withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelOutputSearch(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          null,
          { model: "watched", ...window },
        );

        const [response] = frames(socket);
        assertEquals(response.type, "model.output.search");
        assertEquals(
          response.payload.data.results.map((r: { startedAt: string }) =>
            r.startedAt
          ),
          [...expected],
        );
        const scan = findSpan(spans, "swamp.diagnostic.candidate_scan")
          .attributes;
        // Asserts candidates rather than files_read, which also counts the
        // definition lookup's reads.
        assertEquals(scan["swamp.diagnostic.candidates"], read);
        assertEquals(scan["swamp.diagnostic.skipped_by_name"], 4 - read);
      });
    }
  });
});

Deno.test("handleModelMethodHistorySearch: a search cancelled before its scan replies cancelled (swamp-club#4070)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const watched = await saveEditModel(definitionRepo, "watched");
    await outputRepo.save(
      EDIT_TEST_TYPE,
      "execute",
      ModelOutput.create({
        definitionId: watched.id,
        methodName: "execute",
        status: "succeeded",
        provenance: {
          definitionHash: "h",
          modelVersion: "1",
          triggeredBy: "manual",
        },
      }),
    );
    const ctx = {
      ...createEditCtx(dir, definitionRepo),
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    const socket = createMockSocket();
    const controller = new AbortController();
    controller.abort();

    await handleModelMethodHistorySearch(
      socket,
      ctx,
      "req-1",
      controller,
      null,
      {},
    );

    const [response] = frames(socket);
    assertEquals(response.type, "error");
    assertEquals(response.error.code, "cancelled");
  });
});

Deno.test("handleModelOutputSearch: a search cancelled during its scan stops reading and replies cancelled (swamp-club#4070)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    await disableOutputSummaries(dir);
    const watched = await saveEditModel(definitionRepo, "watched");
    for (let day = 1; day <= 20; day++) {
      await outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: watched.id,
          methodName: "execute",
          status: "succeeded",
          startedAt: new Date(Date.UTC(2026, 0, day)),
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            triggeredBy: "manual",
          },
        }),
      );
    }
    const ctx = {
      ...createEditCtx(dir, definitionRepo),
      repoContext: {
        definitionRepo,
        outputRepo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };

    // Output reads are held open until released, so the cancel lands while
    // the scan holds permits and has reads still to start.
    const outputsDir = join(dir, ".swamp", "outputs");
    const readTextFile = Deno.readTextFile;
    const gate = Promise.withResolvers<void>();
    let outputReads = 0;
    (Deno as { readTextFile: typeof Deno.readTextFile }).readTextFile = async (
      path,
      options,
    ) => {
      if (String(path).startsWith(outputsDir)) {
        outputReads++;
        await gate.promise;
      }
      return await readTextFile(path, options);
    };
    try {
      await withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        const controller = new AbortController();
        const search = handleModelOutputSearch(
          socket,
          ctx,
          "req-1",
          controller,
          null,
          { model: "watched" },
        );
        let readsAtAbort = 0;
        try {
          await waitFor(() => outputReads > 0, "the scan's first read");
        } finally {
          readsAtAbort = outputReads;
          controller.abort();
          gate.resolve();
          await search;
        }

        const [response] = frames(socket);
        assertEquals(response.type, "error");
        assertEquals(response.error.code, "cancelled");
        assertEquals(outputReads, readsAtAbort);
        assert(outputReads < 20, `${outputReads} reads`);
        const scan = findSpan(spans, "swamp.diagnostic.candidate_scan")
          .attributes;
        assertEquals(scan["swamp.outcome"], "cancelled");
        assertEquals(scan["swamp.diagnostic.cancel_observed"], true);
      });
    } finally {
      (Deno as { readTextFile: typeof Deno.readTextFile }).readTextFile =
        readTextFile;
    }
  });
});

Deno.test("handleModelOutputSearch: a restricted search leaves unread the outputs it may not read, and answers as filtering every output after reading it does (swamp-club#4142)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    await disableOutputSummaries(dir);
    const teamA = await saveEditModel(definitionRepo, "team-a-model", {
      team: "team-a",
    });
    const scoped = await saveEditModel(definitionRepo, "scoped-model");
    const hidden = await saveEditModel(definitionRepo, "hidden-model");
    const orphanId = crypto.randomUUID();
    const record = (definitionId: string, method: string, startedAt: string) =>
      ModelOutput.create({
        definitionId: createDefinitionId(definitionId),
        methodName: method,
        status: "succeeded",
        startedAt: new Date(startedAt),
        provenance: {
          definitionHash: "h",
          modelVersion: "1",
          triggeredBy: "manual",
        },
      });
    const save = (
      type: ModelType,
      definitionId: string,
      method: string,
      startedAt: string,
    ) => outputRepo.save(type, method, record(definitionId, method, startedAt));
    await save(EDIT_TEST_TYPE, teamA.id, "execute", "2026-01-01T00:00:00Z");
    await save(EDIT_TEST_TYPE, scoped.id, "execute", "2026-01-02T00:00:00Z");
    await save(EDIT_TEST_TYPE, scoped.id, "other", "2026-01-03T00:00:00Z");
    await save(EDIT_TEST_TYPE, hidden.id, "execute", "2026-01-04T00:00:00Z");
    await save(EDIT_TEST_TYPE, hidden.id, "execute", "2026-01-05T00:00:00Z");
    await save(EDIT_TEST_TYPE, orphanId, "execute", "2026-01-06T00:00:00Z");
    await save(
      SERVER_TOKEN_MODEL_TYPE,
      crypto.randomUUID(),
      "redeem",
      "2026-01-07T00:00:00Z",
    );
    const writeUnnamed = async (
      definitionId: string,
      startedAt: string,
      name: string,
    ) => {
      const output = record(definitionId, "execute", startedAt);
      const path = join(
        dirname(outputRepo.getPath(EDIT_TEST_TYPE, "execute", output)),
        name,
      );
      await Deno.writeTextFile(
        path,
        stringifyYaml(JSON.parse(JSON.stringify(output.toData()))),
      );
    };
    await writeUnnamed(teamA.id, "2026-01-08T00:00:00Z", "renamed-a.yaml");
    await writeUnnamed(hidden.id, "2026-01-09T00:00:00Z", "renamed-h.yaml");

    const base = createPolicyEditCtx(dir, definitionRepo, [
      grant({ actions: ["read"], condition: 'tags.team == "team-a"' }),
      grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "scoped-model" },
        methods: ["execute"],
      }),
      grant({
        actions: ["read"],
        resource: { kind: "model", pattern: orphanId },
      }),
    ]);
    const admin = createPolicyEditCtx(dir, definitionRepo, [
      grant({ actions: ["admin"], resource: { kind: "access", pattern: "*" } }),
    ]);
    const ctxWith = (repo: unknown, policy = base): ConnectionContext => ({
      ...policy,
      repoContext: {
        definitionRepo,
        outputRepo: repo,
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    });
    const readsEverything = {
      findAllGlobalSince: (cutoff: Date, signal?: AbortSignal) =>
        outputRepo.findAllGlobalSince(cutoff, signal),
    };
    const search = async (ctx: ConnectionContext) => {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        { since: "2025-12-01T00:00:00Z" },
      );
      const [response] = frames(socket);
      assertEquals(response.type, "model.output.search");
      return (response.payload.data.results as { id: string }[])
        .map((r) => r.id);
    };

    // The global scan enumerates registered types; the server-token type
    // registers itself when its module loads.
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      const expected = await search(ctxWith(readsEverything));
      assertEquals(expected.length, 4);
      await withObservedSpans(async (spans) => {
        assertEquals(await search(ctxWith(outputRepo)), expected);
        const phase = (name: string) =>
          findSpan(spans, `swamp.diagnostic.${name}`).attributes;
        assertEquals(phase("candidate_scan")["swamp.diagnostic.files_read"], 5);
        assertEquals(
          phase("candidate_scan")["swamp.diagnostic.skipped_by_authorization"],
          4,
        );
        assertEquals(
          phase("candidate_authorization")["swamp.diagnostic.keys"],
          6,
        );
        assertEquals(
          phase("candidate_authorization")["swamp.diagnostic.readable_keys"],
          3,
        );
        assertEquals(phase("authorization")["swamp.diagnostic.items"], 5);
        assertEquals(phase("authorization")["swamp.diagnostic.readable"], 4);
      });
      const adminExpected = await search(ctxWith(readsEverything, admin));
      assertEquals(adminExpected.length, 9);
      assertEquals(await search(ctxWith(outputRepo, admin)), adminExpected);
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
});

Deno.test("handleModelOutputSearch: with authorization off, every output is read and none is asked about (swamp-club#4142)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "any-model");
    for (const startedAt of ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"]) {
      await outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        ModelOutput.create({
          definitionId: model.id,
          methodName: "execute",
          status: "succeeded",
          startedAt: new Date(startedAt),
          provenance: {
            definitionHash: "h",
            modelVersion: "1",
            triggeredBy: "manual",
          },
        }),
      );
    }
    const selections: unknown[] = [];
    const ctx: ConnectionContext = {
      ...createEditCtx(dir, definitionRepo),
      repoContext: {
        definitionRepo,
        outputRepo: {
          findAllGlobalSince: (
            cutoff: Date,
            signal?: AbortSignal,
            selectReadable?: unknown,
          ) => {
            selections.push(selectReadable);
            return outputRepo.findAllGlobalSince(cutoff, signal);
          },
        },
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      await withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelOutputSearch(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          null,
          { since: "2025-12-01T00:00:00Z" },
        );
        const [response] = frames(socket);
        assertEquals(response.payload.data.results.length, 2);
        assertEquals(selections, [undefined]);
        assertEquals(
          spans.some((span) =>
            span.name === "swamp.diagnostic.candidate_authorization"
          ),
          false,
        );
      });
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
});

Deno.test("handleModelOutputSearch: a grant revoked while the search reads leaves its outputs out of the result (swamp-club#4142)", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "revoked-model");
    await outputRepo.save(
      EDIT_TEST_TYPE,
      "execute",
      ModelOutput.create({
        definitionId: model.id,
        methodName: "execute",
        status: "succeeded",
        startedAt: new Date("2026-01-01T00:00:00Z"),
        provenance: {
          definitionHash: "h",
          modelVersion: "1",
          triggeredBy: "manual",
        },
      }),
    );
    const decisionService = (grants: Grant[]) =>
      new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
      );
    const loader = {
      decisionService: decisionService([grant({ actions: ["read"] })]),
    };
    let chose: readonly boolean[] = [];
    const ctx: ConnectionContext = {
      ...createPolicyEditCtx(dir, definitionRepo, []),
      policySnapshotLoader: loader as unknown as PolicySnapshotLoader,
      repoContext: {
        definitionRepo,
        outputRepo: {
          findAllGlobalSince: async (
            cutoff: Date,
            signal?: AbortSignal,
            selectReadable?: SelectReadableOutputs,
          ) => {
            const found = await outputRepo.findAllGlobalSince(
              cutoff,
              signal,
              async (keys) => (chose = await selectReadable!(keys)),
            );
            loader.decisionService = decisionService([]);
            return found;
          },
        },
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    modelRegistry.register({
      type: EDIT_TEST_TYPE,
      version: "2026.01.01.1",
      methods: {},
    });
    try {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        { since: "2025-12-01T00:00:00Z" },
      );
      const [response] = frames(socket);
      assertEquals(chose, [true]);
      assertEquals(response.payload.data.results, []);
    } finally {
      modelRegistry.invalidateType(EDIT_TEST_TYPE);
    }
  });
});

Deno.test("handleModelUsageSummary: a grant revoked while the summary reads leaves its outputs out of the counts", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "revoked-model");
    await saveUsageOutput(outputRepo, model, "execute", "2026-01-01T00:00:00Z");
    const decisionService = (grants: Grant[]) =>
      new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
      );
    const loader = {
      decisionService: decisionService([grant({ actions: ["read"] })]),
    };
    let chose: readonly boolean[] = [];
    const ctx: ConnectionContext = {
      ...createPolicyEditCtx(dir, definitionRepo, []),
      policySnapshotLoader: loader as unknown as PolicySnapshotLoader,
      repoContext: {
        definitionRepo,
        outputRepo: {
          findAllGlobalSince: async (
            cutoff: Date,
            signal?: AbortSignal,
            selectReadable?: SelectReadableOutputs,
          ) => {
            const found = await outputRepo.findAllGlobalSince(
              cutoff,
              signal,
              async (keys) => (chose = await selectReadable!(keys)),
            );
            loader.decisionService = decisionService([]);
            return found;
          },
        },
        workflowRepo: new YamlWorkflowRepository(dir),
      } as unknown as ConnectionContext["repoContext"],
    };
    await withEditTestTypeRegistered(async () => {
      const socket = createMockSocket();
      await handleModelUsageSummary(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        { since: "2025-12-01T00:00:00Z" },
      );
      const [response] = frames(socket);
      assertEquals(chose, [true]);
      assertEquals(response.payload.data.totals, { executions: 0, failed: 0 });
      assertEquals(response.payload.data.models, []);
    });
  });
});

function saveMinutesIn(
  outputRepo: YamlOutputRepository,
  definition: Definition,
  minutes: number,
  method = "execute",
): Promise<void> {
  return outputRepo.save(
    EDIT_TEST_TYPE,
    method,
    limitedSearchOutput(definition.id, minutes, method),
  );
}

function limitedSearchOutput(
  definitionId: string,
  minutes: number,
  method = "execute",
): ModelOutput {
  return ModelOutput.create({
    definitionId: createDefinitionId(definitionId),
    methodName: method,
    status: "succeeded",
    startedAt: new Date(Date.UTC(2026, 0, 1, 0, minutes)),
    provenance: {
      definitionHash: "h",
      modelVersion: "1",
      triggeredBy: "manual",
    },
  });
}

async function withTestTypeScanned<T>(fn: () => Promise<T>): Promise<T> {
  modelRegistry.register({
    type: EDIT_TEST_TYPE,
    version: "2026.01.01.1",
    methods: {},
  });
  try {
    return await fn();
  } finally {
    modelRegistry.invalidateType(EDIT_TEST_TYPE);
  }
}

function limitedSearchCtx(
  base: ConnectionContext,
  dir: string,
  definitionRepo: YamlDefinitionRepository,
  outputRepo: unknown,
): ConnectionContext {
  return {
    ...base,
    repoContext: {
      definitionRepo,
      outputRepo,
      workflowRepo: new YamlWorkflowRepository(dir),
    } as unknown as ConnectionContext["repoContext"],
  };
}

Deno.test("handleModelOutputSearch: a restricted search with a limit reads near its limit, and an unreadable record whose name says nothing takes no result's place", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    await disableOutputSummaries(dir);
    const readable = await saveEditModel(definitionRepo, "readable");
    const hidden = await saveEditModel(definitionRepo, "hidden");
    for (let minutes = 1; minutes <= 40; minutes++) {
      await saveMinutesIn(outputRepo, readable, minutes * 2);
      await saveMinutesIn(outputRepo, hidden, minutes * 2 + 1);
    }
    const unnamed = limitedSearchOutput(hidden.id, 500);
    await Deno.writeTextFile(
      join(
        dirname(outputRepo.getPath(EDIT_TEST_TYPE, "execute", unnamed)),
        "renamed.yaml",
      ),
      stringifyYaml(JSON.parse(JSON.stringify(unnamed.toData()))),
    );
    const ctx = limitedSearchCtx(
      createPolicyEditCtx(dir, definitionRepo, [
        grant({
          actions: ["read"],
          resource: { kind: "model", pattern: "readable" },
        }),
      ]),
      dir,
      definitionRepo,
      outputRepo,
    );

    await withTestTypeScanned(() =>
      withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelOutputSearch(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          EDITOR,
          { limit: 3 },
        );

        const [response] = frames(socket);
        assertEquals(
          response.payload.data.results.map((r: { startedAt: string }) =>
            r.startedAt
          ),
          [80, 78, 76].map((minutes) =>
            new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString()
          ),
        );
        const scan = findSpan(spans, "swamp.diagnostic.candidate_scan")
          .attributes;
        assertEquals(scan["swamp.diagnostic.files_read"], 16);
        assertEquals(scan["swamp.diagnostic.candidates"], 16);
        assertEquals(
          findSpan(spans, "swamp.diagnostic.authorization").attributes[
            "swamp.diagnostic.items"
          ],
          3,
        );
      })
    );
  });
});

Deno.test("handleModelOutputSearch: with authorization off, a limit stops the reads and asks about nothing", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    await disableOutputSummaries(dir);
    const model = await saveEditModel(definitionRepo, "model");
    for (let minutes = 1; minutes <= 40; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    const ctx = limitedSearchCtx(
      createEditCtx(dir, definitionRepo),
      dir,
      definitionRepo,
      outputRepo,
    );

    await withTestTypeScanned(() =>
      withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelOutputSearch(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          null,
          { since: "2026-01-01T00:00:00Z", limit: 20 },
        );

        const [response] = frames(socket);
        assertEquals(response.payload.data.results.length, 20);
        assertEquals(
          response.payload.data.results[0].startedAt,
          new Date(Date.UTC(2026, 0, 1, 0, 40)).toISOString(),
        );
        const scan = findSpan(spans, "swamp.diagnostic.candidate_scan")
          .attributes;
        assertEquals(scan["swamp.diagnostic.files_read"], 20);
        assertEquals(scan["swamp.diagnostic.left_unread"], 20);
        assertEquals(diagnosticPhases(spans, "candidate_authorization"), []);
      })
    );
  });
});

Deno.test("handleModelOutputSearch: a model's limit counts only the methods the caller may read", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "scoped");
    await saveMinutesIn(outputRepo, model, 1);
    await saveMinutesIn(outputRepo, model, 2, "other");
    const ctx = limitedSearchCtx(
      createPolicyEditCtx(dir, definitionRepo, [
        grant({
          actions: ["read"],
          resource: { kind: "model", pattern: "scoped" },
          methods: ["execute"],
        }),
      ]),
      dir,
      definitionRepo,
      outputRepo,
    );

    const socket = createMockSocket();
    await handleModelOutputSearch(
      socket,
      ctx,
      "req-1",
      new AbortController(),
      EDITOR,
      { model: "scoped", limit: 1 },
    );

    const [response] = frames(socket);
    assertEquals(
      response.payload.data.results.map((r: { methodName: string }) =>
        r.methodName
      ),
      ["execute"],
    );
  });
});

Deno.test("handleModelOutputSearch: a grant revoked after a limited search chose its results leaves them out, however few remain", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "revoked-model");
    for (let minutes = 1; minutes <= 3; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    const decisionService = (grants: Grant[]) =>
      new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
      );
    const loader = {
      decisionService: decisionService([grant({ actions: ["read"] })]),
    };
    const ctx: ConnectionContext = {
      ...limitedSearchCtx(
        createPolicyEditCtx(dir, definitionRepo, []),
        dir,
        definitionRepo,
        {
          findGlobalNewestFirst: async (
            window: { since?: Date; until?: Date },
            signal?: AbortSignal,
            selectReadable?: SelectReadableOutputs,
          ) => {
            const read = await outputRepo.findGlobalNewestFirst(
              window,
              signal,
              selectReadable,
            );
            return {
              get unread() {
                return read.unread;
              },
              unreadStartedBefore: (instant: Date) =>
                read.unreadStartedBefore(instant),
              next: async (count: number) => {
                const batch = await read.next(count);
                loader.decisionService = decisionService([]);
                return batch;
              },
            };
          },
        },
      ),
      policySnapshotLoader: loader as unknown as PolicySnapshotLoader,
    };

    await withTestTypeScanned(async () => {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        { limit: 2 },
      );

      const [response] = frames(socket);
      assertEquals(response.type, "model.output.search");
      assertEquals(response.payload.data.results, []);
    });
  });
});

Deno.test("handleModelOutputSearch: a cancel landing in a later batch of a limited search replies cancelled and reads no further", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    for (let minutes = 1; minutes <= 6; minutes++) {
      const model = await saveEditModel(definitionRepo, `model-${minutes}`);
      await saveMinutesIn(outputRepo, model, minutes);
    }
    const controller = new AbortController();
    let batches = 0;
    const ctx = limitedSearchCtx(
      createEditCtx(dir, definitionRepo),
      dir,
      definitionRepo,
      {
        findGlobalNewestFirst: async (
          window: { since?: Date; until?: Date },
          signal?: AbortSignal,
        ) => {
          const read = await outputRepo.findGlobalNewestFirst(window, signal);
          return {
            get unread() {
              return read.unread;
            },
            unreadStartedBefore: (instant: Date) =>
              read.unreadStartedBefore(instant),
            next: async () => {
              const batch = await read.next(1);
              if (++batches === 2) controller.abort();
              return batch;
            },
          };
        },
      },
    );

    await withTestTypeScanned(async () => {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        controller,
        null,
        { limit: 4 },
      );

      const [response] = frames(socket);
      assertEquals(response.type, "error");
      assertEquals(response.error.code, "cancelled");
      assertEquals(batches, 2);
    });
  });
});

Deno.test("handleModelOutputSearch: 64 identical limited searches at once read each batch's files at most twice, and answer alike", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "model");
    for (let minutes = 1; minutes <= 40; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    const ctx = limitedSearchCtx(
      createEditCtx(dir, definitionRepo),
      dir,
      definitionRepo,
      outputRepo,
    );
    const outputsDir = join(dir, ".swamp", "outputs");
    const readTextFile = Deno.readTextFile;
    let outputReads = 0;
    (Deno as { readTextFile: typeof Deno.readTextFile }).readTextFile = (
      path,
      options,
    ) => {
      if (String(path).startsWith(outputsDir)) outputReads++;
      return readTextFile(path, options);
    };
    try {
      await withTestTypeScanned(async () => {
        const sockets = Array.from({ length: 64 }, () => createMockSocket());
        await Promise.all(sockets.map((socket, i) =>
          handleModelOutputSearch(
            socket,
            ctx,
            `req-${i}`,
            new AbortController(),
            null,
            { limit: 16 },
          )
        ));

        const answers = sockets.map((socket) =>
          JSON.stringify(frames(socket)[0].payload.data.results)
        );
        assertEquals(new Set(answers).size, 1);
        assertEquals(JSON.parse(answers[0]).length, 16);
        assert(outputReads <= 32, `${outputReads} reads`);
      });
    } finally {
      (Deno as { readTextFile: typeof Deno.readTextFile }).readTextFile =
        readTextFile;
    }
  });
});

Deno.test("handleModelOutputSearch: a model's limited search reads the same however many of its outputs are in the window, and returns the head of the full search", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    await disableOutputSummaries(dir);
    const model = await saveEditModel(definitionRepo, "model");
    const other = createDefinitionId(crypto.randomUUID());
    for (let minutes = 1; minutes <= 40; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
      await outputRepo.save(
        EDIT_TEST_TYPE,
        "execute",
        limitedSearchOutput(other, minutes),
      );
    }
    const ctx = limitedSearchCtx(
      createEditCtx(dir, definitionRepo),
      dir,
      definitionRepo,
      outputRepo,
    );
    const search = async (payload: { limit?: number }) => {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        null,
        { model: "model", since: "2026-01-01T00:00:00Z", ...payload },
      );
      return frames(socket)[0].payload.data.results;
    };
    const scanOf = (spans: Parameters<typeof findSpan>[0]) =>
      findSpan(spans, "swamp.diagnostic.candidate_scan").attributes;

    await withObservedSpans(async (spans) => {
      assertEquals((await search({ limit: 5 })).length, 5);
      const scan = scanOf(spans);
      assertEquals(scan["swamp.diagnostic.candidates"], 16);
      assertEquals(scan["swamp.diagnostic.files_read"], 17);
      assertEquals(scan["swamp.diagnostic.left_unread"], 24);
      assertEquals(scan["swamp.diagnostic.skipped_by_name"], 40);
      assertEquals(
        findSpan(spans, "swamp.diagnostic.authorization").attributes[
          "swamp.diagnostic.items"
        ],
        5,
      );
      assertEquals(diagnosticPhases(spans, "candidate_authorization"), []);
      assertEquals(diagnosticPhases(spans, "definition_names"), []);
    });

    for (let minutes = 41; minutes <= 80; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    await withObservedSpans(async (spans) => {
      const limited = await search({ limit: 5 });
      const scan = scanOf(spans);
      assertEquals(scan["swamp.diagnostic.candidates"], 16);
      assertEquals(scan["swamp.diagnostic.files_read"], 17);
      assertEquals(scan["swamp.diagnostic.left_unread"], 64);

      const full = await search({});
      assertEquals(full.length, 80);
      assertEquals(limited, full.slice(0, 5));
      assertEquals(limited[0].modelName, "model");
    });
  });
});

Deno.test("handleModelOutputSearch: a caller refused a whole model reads none of its outputs, whatever the limit", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "hidden");
    for (let minutes = 1; minutes <= 40; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    const ctx = limitedSearchCtx(
      createPolicyEditCtx(dir, definitionRepo, [
        grant({
          actions: ["read"],
          resource: { kind: "model", pattern: "readable" },
        }),
      ]),
      dir,
      definitionRepo,
      outputRepo,
    );

    await withObservedSpans(async (spans) => {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        { model: "hidden", limit: 5 },
      );

      assertEquals(frames(socket)[0].payload.data.results, []);
      const scan = findSpan(spans, "swamp.diagnostic.candidate_scan")
        .attributes;
      assertEquals(scan["swamp.diagnostic.candidates"], undefined);
      assertEquals(scan["swamp.diagnostic.skipped_by_authorization"], 40);
      assertEquals(scan["swamp.diagnostic.left_unread"], 0);
    });
  });
});

Deno.test("handleModelOutputSearch: a grant revoked after a model's limited search chose its results leaves them out, however few remain", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "revoked-model");
    for (let minutes = 1; minutes <= 3; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    const decisionService = (grants: Grant[]) =>
      new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
      );
    const loader = {
      decisionService: decisionService([grant({ actions: ["read"] })]),
    };
    const ctx: ConnectionContext = {
      ...limitedSearchCtx(
        createPolicyEditCtx(dir, definitionRepo, []),
        dir,
        definitionRepo,
        {
          findHistoryNewestFirst: async (
            type: ModelType,
            definitionId: DefinitionId,
            window: { since?: Date; until?: Date },
            signal?: AbortSignal,
            selectReadable?: SelectReadableOutputs,
          ) => {
            const read = await outputRepo.findHistoryNewestFirst(
              type,
              definitionId,
              window,
              signal,
              selectReadable,
            );
            return {
              get unread() {
                return read.unread;
              },
              unreadStartedBefore: (instant: Date) =>
                read.unreadStartedBefore(instant),
              next: async (count: number) => {
                const batch = await read.next(count);
                loader.decisionService = decisionService([]);
                return batch;
              },
            };
          },
        },
      ),
      policySnapshotLoader: loader as unknown as PolicySnapshotLoader,
    };

    const socket = createMockSocket();
    await handleModelOutputSearch(
      socket,
      ctx,
      "req-1",
      new AbortController(),
      EDITOR,
      { model: "revoked-model", limit: 2 },
    );

    const [response] = frames(socket);
    assertEquals(response.type, "model.output.search");
    assertEquals(response.payload.data.results, []);
  });
});

Deno.test("handleModelOutputSearch: a cancel landing in a later batch of a model's limited search replies cancelled and reads no further", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "model");
    for (let minutes = 1; minutes <= 6; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    const controller = new AbortController();
    let batches = 0;
    const ctx = limitedSearchCtx(
      createEditCtx(dir, definitionRepo),
      dir,
      definitionRepo,
      {
        findHistoryNewestFirst: async (
          type: ModelType,
          definitionId: DefinitionId,
          window: { since?: Date; until?: Date },
          signal?: AbortSignal,
        ) => {
          const read = await outputRepo.findHistoryNewestFirst(
            type,
            definitionId,
            window,
            signal,
          );
          return {
            get unread() {
              return read.unread;
            },
            unreadStartedBefore: (instant: Date) =>
              read.unreadStartedBefore(instant),
            next: async () => {
              const batch = await read.next(1);
              if (++batches === 2) controller.abort();
              return batch;
            },
          };
        },
      },
    );

    const socket = createMockSocket();
    await handleModelOutputSearch(
      socket,
      ctx,
      "req-1",
      controller,
      null,
      { model: "model", limit: 4 },
    );

    const [response] = frames(socket);
    assertEquals(response.type, "error");
    assertEquals(response.error.code, "cancelled");
    assertEquals(batches, 2);
  });
});

Deno.test("handleModelOutputSearch: 64 identical limited searches of a model at once read each batch's files at most twice, and answer alike", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "model");
    for (let minutes = 1; minutes <= 40; minutes++) {
      await saveMinutesIn(outputRepo, model, minutes);
    }
    // hold every search until all 64 have resolved the model, so they reach the
    // shared scans together whatever order the reads finish in
    const searches = 64;
    let resolved = 0;
    const allResolved = Promise.withResolvers<void>();
    const ctx = limitedSearchCtx(
      createEditCtx(dir, definitionRepo),
      dir,
      definitionRepo,
      {
        findHistoryNewestFirst: async (
          ...args: Parameters<typeof outputRepo.findHistoryNewestFirst>
        ) => {
          if (++resolved === searches) allResolved.resolve();
          await allResolved.promise;
          return await outputRepo.findHistoryNewestFirst(...args);
        },
      },
    );
    const outputsDir = join(dir, ".swamp", "outputs");
    const readTextFile = Deno.readTextFile;
    let outputReads = 0;
    (Deno as { readTextFile: typeof Deno.readTextFile }).readTextFile = (
      path,
      options,
    ) => {
      if (String(path).startsWith(outputsDir)) outputReads++;
      return readTextFile(path, options);
    };
    try {
      const sockets = Array.from(
        { length: searches },
        () => createMockSocket(),
      );
      await Promise.all(sockets.map((socket, i) =>
        handleModelOutputSearch(
          socket,
          ctx,
          `req-${i}`,
          new AbortController(),
          null,
          { model: "model", limit: 16 },
        )
      ));

      const answers = sockets.map((socket) =>
        JSON.stringify(frames(socket)[0].payload.data.results)
      );
      assertEquals(new Set(answers).size, 1);
      assertEquals(JSON.parse(answers[0]).length, 16);
      assert(outputReads <= 32, `${outputReads} reads`);
    } finally {
      (Deno as { readTextFile: typeof Deno.readTextFile }).readTextFile =
        readTextFile;
    }
  });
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

async function linkedExtensionWorkflows(dir: string, names: string[]) {
  const extensionDir = join(dir, "extension-workflows");
  await Deno.mkdir(extensionDir, { recursive: true });
  const workflows = names.map(linkedWorkflow);
  for (const workflow of workflows) {
    await Deno.writeTextFile(
      join(extensionDir, `${workflow.name}.yaml`),
      stringifyYaml(JSON.parse(JSON.stringify(workflow.toData()))),
    );
  }
  const extension = new CountingExtensionWorkflows(extensionDir);
  return {
    extension,
    workflows,
    workflowRepo: new CompositeWorkflowRepository(
      new YamlWorkflowRepository(dir),
      extension,
    ),
  };
}

const LINKED_EXTENSION_WORKFLOWS = [
  "readable-wf",
  "hidden-0",
  "hidden-1",
  "hidden-2",
  "hidden-3",
];

async function saveExtensionLinkedOutputs(
  outputRepo: YamlOutputRepository,
  model: Definition,
  workflows: Workflow[],
): Promise<void> {
  const links = [
    ...workflows.map((w) => w.id as string),
    crypto.randomUUID(),
  ];
  for (const [i, workflowId] of links.entries()) {
    await saveUsageOutput(
      outputRepo,
      model,
      "execute",
      `2026-01-0${i + 1}T00:00:00Z`,
      "succeeded",
      {
        triggeredBy: "workflow",
        workflowId,
        workflowRunId: `run-${i}`,
        stepName: "gate",
      },
    );
  }
}

function extensionLinkCtx(
  dir: string,
  definitionRepo: YamlDefinitionRepository,
  outputRepo: YamlOutputRepository,
  workflowRepo: CompositeWorkflowRepository,
) {
  return {
    ...createPolicyEditCtx(dir, definitionRepo, [
      grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } }),
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "readable-wf" },
      }),
    ]),
    repoContext: {
      definitionRepo,
      outputRepo,
      workflowRepo,
    } as unknown as ConnectionContext["repoContext"],
  };
}

Deno.test("handleModelUsageSummary: names and redacts links to many extension workflows from one walk of them", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "watched");
    const { extension, workflows, workflowRepo } =
      await linkedExtensionWorkflows(dir, LINKED_EXTENSION_WORKFLOWS);
    await saveExtensionLinkedOutputs(outputRepo, model, workflows);
    const ctx = extensionLinkCtx(dir, definitionRepo, outputRepo, workflowRepo);

    await withEditTestTypeRegistered(() =>
      withObservedSpans(async (spans) => {
        const socket = createMockSocket();
        await handleModelUsageSummary(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          EDITOR,
          { recentLimit: 10 },
        );

        const recent = frames(socket)[0].payload.data.models[0].recent as {
          workflowId?: string;
          workflowName?: string;
        }[];
        assertEquals(recent.length, 6);
        const linked = recent.filter((row) => row.workflowId !== undefined);
        assertEquals(linked.map((row) => row.workflowName), ["readable-wf"]);
        assertEquals(extension.walks, 1);
        assertEquals(
          findSpan(spans, "swamp.diagnostic.response").attributes[
            "swamp.diagnostic.extension_workflow_walks"
          ],
          0,
        );
      })
    );
  });
});

Deno.test("handleModelOutputSearch: names and redacts links to many extension workflows from one walk of them", async () => {
  await withTempDir(async (dir) => {
    const definitionRepo = new YamlDefinitionRepository(dir);
    const outputRepo = new YamlOutputRepository(dir);
    const model = await saveEditModel(definitionRepo, "watched");
    const { extension, workflows, workflowRepo } =
      await linkedExtensionWorkflows(dir, LINKED_EXTENSION_WORKFLOWS);
    await saveExtensionLinkedOutputs(outputRepo, model, workflows);
    const ctx = extensionLinkCtx(dir, definitionRepo, outputRepo, workflowRepo);

    await withObservedSpans(async (spans) => {
      const socket = createMockSocket();
      await handleModelOutputSearch(
        socket,
        ctx,
        "req-1",
        new AbortController(),
        EDITOR,
        { model: "watched" },
      );

      const results = frames(socket)[0].payload.data.results as {
        workflowId?: string;
        workflowName?: string;
      }[];
      assertEquals(results.length, 6);
      const linked = results.filter((row) => row.workflowId !== undefined);
      assertEquals(linked.map((row) => row.workflowName), ["readable-wf"]);
      assertEquals(extension.walks, 1);
      const response = findSpan(spans, "swamp.diagnostic.response").attributes;
      assertEquals(response["swamp.diagnostic.extension_workflow_walks"], 0);
      assertEquals(
        response["swamp.diagnostic.workflows_decided"],
        LINKED_EXTENSION_WORKFLOWS.length,
      );
      assertEquals(
        response["swamp.diagnostic.reply_bytes"],
        new TextEncoder().encode(socket.sent[0] as string).byteLength,
      );
      for (const work of ["redact", "serialize", "send"]) {
        assertEquals(
          typeof response[`swamp.diagnostic.${work}_work_ms`],
          "number",
        );
      }
    });
  });
});

Deno.test("handleModelSearch: filters by its query after the resource filter, and carries description, tags and the workspace name", async () => {
  await withTempDir(async (dir) => {
    const repoDir = await Deno.realPath(dir);
    const configDir = join(repoDir, "config");
    await new WorkspaceRegistryFileRepository(configDir).update((r) =>
      r.register({
        name: "infra",
        path: repoDir,
        createdAt: "2026-12-01T00:00:00.000Z",
      })
    );
    const definitionRepo = new YamlDefinitionRepository(repoDir);
    const web = Definition.create({
      name: "readable-web",
      description: "Serves the storefront",
      globalArguments: {},
      tags: { env: "prod" },
    });
    await definitionRepo.save(EDIT_TEST_TYPE, web);
    await saveEditModel(definitionRepo, "readable-db", { env: "prod" });
    await saveEditModel(definitionRepo, "hidden-web", { env: "prod" });
    const ctx = usageSummaryCtx(
      repoDir,
      definitionRepo,
      new YamlOutputRepository(repoDir),
      new YamlWorkflowRepository(repoDir),
      [grant({
        actions: ["read"],
        resource: { kind: "model", pattern: "readable-*" },
      })],
    );

    const search = async (query: string) => {
      const socket = createMockSocket();
      await withMockedEnv(
        { SWAMP_CONFIG_DIR: configDir },
        () =>
          handleModelSearch(
            socket,
            ctx,
            "req-1",
            new AbortController(),
            EDITOR,
            { query },
          ),
      );
      const [response] = frames(socket);
      assertEquals(response.type, "model.search");
      return response.payload.data.results as Array<Record<string, unknown>>;
    };

    await withEditTestTypeRegistered(async () => {
      assertEquals(await search("web storefront"), [{
        id: web.id,
        name: "readable-web",
        type: EDIT_TEST_TYPE.normalized,
        description: "Serves the storefront",
        tags: { env: "prod" },
        workspace: "infra",
      }]);
      assertEquals(
        (await search("tag:env=prod workspace:infra")).map((r) => r.name)
          .sort(),
        ["readable-db", "readable-web"],
      );
      assertEquals(await search("workspace:other"), []);
    });
  });
});

Deno.test("handleModelSearch: warnings name no workspace from the host's registry beyond this repo's own", async () => {
  await withTempDir(async (dir) => {
    const repoDir = await Deno.realPath(dir);
    const configDir = join(repoDir, "config");
    await new WorkspaceRegistryFileRepository(configDir).update((r) => {
      r.register({
        name: "infra",
        path: repoDir,
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      r.register({
        name: "secret-project",
        path: join(repoDir, "elsewhere"),
        createdAt: "2026-12-01T00:00:00.000Z",
      });
    });
    const definitionRepo = new YamlDefinitionRepository(repoDir);
    const ctx = usageSummaryCtx(
      repoDir,
      definitionRepo,
      new YamlOutputRepository(repoDir),
      new YamlWorkflowRepository(repoDir),
      [grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } })],
    );
    const socket = createMockSocket();
    await withMockedEnv(
      { SWAMP_CONFIG_DIR: configDir },
      () =>
        handleModelSearch(
          socket,
          ctx,
          "req-1",
          new AbortController(),
          EDITOR,
          { query: "workspace:secret-projct" },
        ),
    );
    const [response] = frames(socket);
    assertEquals(response.payload.data.warnings, [{
      code: "workspace_not_searched",
      workspace: "secret-projct",
      scope: "current_repo",
      currentWorkspace: "infra",
    }]);
    assertEquals(JSON.stringify(response).includes("secret-project"), false);
  });
});

Deno.test("handleModelGet: withLifecycleGraph returns the applying lifecycle's graph, and without it none", async () => {
  const type = ModelType.create(
    `@test/graph-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type,
    version: "2026.12.17.1",
    methods: {},
    lifecycle: LifecycleDefinitionSchema.parse({
      states: ["open", "closed"],
      final: ["closed"],
      transitions: { close: { from: ["open"], to: "closed" } },
    }),
  });
  try {
    await withTempDir(async (dir) => {
      const definitionRepo = new YamlDefinitionRepository(dir);
      await definitionRepo.save(
        type,
        Definition.create({ name: "graphed", globalArguments: {} }),
      );
      const base = createEditCtx(dir, definitionRepo);
      const ctx: ConnectionContext = {
        ...base,
        repoContext: {
          ...base.repoContext,
          unifiedDataRepo: {
            getContent: () => Promise.resolve(null),
            getLatestVersionSync: () => null,
          },
        } as unknown as ConnectionContext["repoContext"],
      };
      const get = async (withLifecycleGraph?: boolean) => {
        const socket = createMockSocket();
        await handleModelGet(
          socket,
          ctx,
          "req",
          {
            modelIdOrName: "graphed",
            ...(withLifecycleGraph === undefined ? {} : { withLifecycleGraph }),
          },
          new AbortController(),
          EDITOR,
        );
        return frames(socket)[0] as {
          payload?: { data?: { lifecycle?: Record<string, unknown> } };
        };
      };
      const plain = (await get()).payload?.data?.lifecycle;
      assertEquals(plain?.state, "open");
      assertEquals("graph" in (plain ?? {}), false);
      assertEquals(
        "graph" in ((await get(false)).payload?.data?.lifecycle ?? {}),
        false,
      );
      const graph = (await get(true)).payload?.data?.lifecycle?.graph as
        | { states: string[]; transitions: unknown[] }
        | undefined;
      assertEquals(graph?.states, ["open", "closed"]);
      assertEquals(graph?.transitions, [
        { method: "close", from: ["open"], to: "closed" },
      ]);
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("handleModelLifecycleHistory: authorized as the behavior's data, so read on the model alone is refused", async () => {
  const type = ModelType.create(
    `@test/history-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type,
    version: "2026.12.17.1",
    methods: {},
    lifecycle: LifecycleDefinitionSchema.parse({
      states: ["open", "closed"],
      final: ["closed"],
      transitions: { close: { from: ["open"], to: "closed" } },
    }),
  });
  try {
    await withTempDir(async (dir) => {
      const definitionRepo = new YamlDefinitionRepository(dir);
      await definitionRepo.save(
        type,
        Definition.create({ name: "tracked", globalArguments: {} }),
      );
      const withRepo = (c: ConnectionContext): ConnectionContext => ({
        ...c,
        repoContext: {
          ...c.repoContext,
          unifiedDataRepo: {
            listVersions: () => Promise.resolve([]),
            getContent: () => Promise.resolve(null),
          },
        } as unknown as ConnectionContext["repoContext"],
      });
      const history = async (c: ConnectionContext) => {
        const socket = createMockSocket();
        await handleModelLifecycleHistory(
          socket,
          withRepo(c),
          "req",
          { modelIdOrName: "tracked", limit: 10 },
          new AbortController(),
          EDITOR,
        );
        return frames(socket)[0];
      };
      const modelOnly = createPolicyEditCtx(dir, definitionRepo, [
        grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } }),
      ]);
      const dataReader = createPolicyEditCtx(dir, definitionRepo, [
        grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
      ]);
      assertEquals((await history(modelOnly)).error?.code, "unauthorized");
      const answered = await history(dataReader);
      assertEquals(answered.type, "model.lifecycle.history");
      assertEquals(
        (answered as { payload?: { data?: { records?: unknown[] } } }).payload
          ?.data?.records,
        [],
      );
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
});
