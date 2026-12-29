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

import "../src/domain/models/models.ts";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { Data } from "../src/domain/data/data.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { CustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { ENROLLMENT_TOKEN_MODEL_TYPE } from "../src/domain/models/worker/enrollment_token_model.ts";
import { WORKER_MODEL_TYPE } from "../src/domain/models/worker/worker_model.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { CatalogRow } from "../src/infrastructure/persistence/catalog_store.ts";
import { DefaultDatastorePathResolver } from "../src/infrastructure/persistence/default_datastore_path_resolver.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { libSwampContextForRepo } from "../src/cli/repo_context.ts";
import {
  createModelDeleteDeps,
  modelDelete,
} from "../src/libswamp/models/delete.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  workerPrune,
  type WorkerPruneDeps,
  type WorkerPruneEvent,
  type WorkerPruneResult,
} from "../src/libswamp/worker/prune.ts";
import { handleWorkerPrune } from "../src/serve/handlers/admin_handlers.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createWorkerPruneListing } from "../src/serve/worker_prune_listing.ts";

await initializeLogging({});

const GRACE_MS = 60 * 60 * 1000;
const STALE_AT = new Date(Date.now() - 48 * GRACE_MS).toISOString();
const FOREIGN_WORKERS =
  'modelType == "swamp/worker" && name == "state-main" && ns == "team-b"';

function workerState(
  name: string,
  status: string,
  at: string,
): Record<string, unknown> {
  return {
    name,
    instanceUuid: crypto.randomUUID(),
    tokenName: "tok",
    status,
    labels: {},
    platform: "linux",
    arch: "x86_64",
    swampVersion: "1.0.0",
    protocolVersion: 1,
    enrolledAt: at,
    lastSeenAt: at,
    ...(status === "disconnected" ? { disconnectedAt: at } : {}),
  };
}

function foreignWorkerRow(modelId: string): CatalogRow {
  return foreignRow(
    WORKER_MODEL_TYPE.normalized,
    modelId,
    "worker-w1",
    "state-main",
  );
}

function foreignRow(
  typeNormalized: string,
  modelId: string,
  modelName: string,
  dataName: string,
): CatalogRow {
  return {
    namespace: "team-b",
    type_normalized: typeNormalized,
    model_id: modelId,
    data_name: dataName,
    id: crypto.randomUUID(),
    version: 1,
    is_latest: 1,
    is_step_latest: 1,
    model_name: modelName,
    spec_name: "",
    data_type: "resource",
    content_type: "application/json",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: "model-method",
    streaming: 0,
    size: 1,
    created_at: STALE_AT,
    tags: "{}",
    owner_ref: "foreign",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
  };
}

interface Fixture {
  repoDir: string;
  resolver: DefaultDatastorePathResolver | undefined;
  ctx: RepositoryContext;
  /** every path marked dirty after setup */
  marks: string[];
  definitionIds: Map<string, string>;
}

interface FixtureOptions {
  /** local workers by name, each with its definition and state record */
  local: Array<{ name: string; status: "idle" | "disconnected" }>;
  /** the foreign team-b w1 row's model id; "local-w1" reuses local w1's id */
  foreignId?: string;
  solo?: boolean;
}

async function withFixture(
  options: FixtureOptions,
  fn: (f: Fixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  let ctx: RepositoryContext | undefined;
  try {
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    const marks: string[] = [];
    let recording = false;
    const resolver = options.solo
      ? undefined
      : new DefaultDatastorePathResolver(
        repoDir,
        {
          type: "@test/remote",
          config: {},
          datastorePath: join(dir, "remote"),
          cachePath: join(dir, "cache"),
          namespace: "team-a",
        } satisfies CustomDatastoreConfig,
      );
    const repo = createRepositoryContext({
      repoDir,
      enableIndexing: false,
      datastoreResolver: resolver,
      ...(options.solo ? {} : { namespace: "team-a" }),
      markDirty: (absPath?: string) => {
        if (recording) marks.push(absPath ?? "*");
        return Promise.resolve();
      },
      fetchForeignContent: () =>
        Promise.resolve(
          new TextEncoder().encode(
            JSON.stringify(workerState("w1", "disconnected", STALE_AT)),
          ),
        ),
    });

    ctx = repo;

    const definitionIds = new Map<string, string>();
    await runInRootUnitOfWork(repo, { flush: undefined }, async () => {
      for (const worker of options.local) {
        const definition = Definition.create({
          name: `worker-${worker.name}`,
          type: WORKER_MODEL_TYPE.normalized,
          globalArguments: {},
        });
        await repo.autoDefinitionRepo.save(WORKER_MODEL_TYPE, definition);
        definitionIds.set(worker.name, definition.id);
        const at = worker.status === "idle"
          ? new Date().toISOString()
          : STALE_AT;
        const data = Data.create({
          name: "state-main",
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource", modelName: `worker-${worker.name}` },
          ownerDefinition: {
            ownerType: "model-method",
            ownerRef: definition.id,
          },
        });
        await repo.unifiedDataRepo.save(
          WORKER_MODEL_TYPE,
          definition.id,
          data,
          new TextEncoder().encode(
            JSON.stringify(workerState(worker.name, worker.status, at)),
          ),
        );
      }
    });
    await repo.dataQueryService.query(`name == "state-main"`);

    if (options.foreignId !== undefined) {
      const foreignId = options.foreignId === "local-w1"
        ? definitionIds.get("w1")!
        : options.foreignId;
      repo.catalogStore.bulkUpsertForeign("team-b", [
        foreignWorkerRow(foreignId),
      ]);
      assertEquals(
        (await repo.dataQueryService.query(FOREIGN_WORKERS)).length,
        1,
      );
    }

    recording = true;
    await fn({ repoDir, resolver, ctx: repo, marks, definitionIds });
  } finally {
    ctx?.catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

// the dep set swamp worker prune builds, with binding cleanup recorded
function cliPruneDeps(f: Fixture, prunedBindings: string[]): WorkerPruneDeps {
  const libCtx = libSwampContextForRepo(f.ctx);
  const deleteDeps = createModelDeleteDeps(
    f.repoDir,
    f.resolver,
    undefined,
    f.ctx.markDirty,
    f.ctx.definitionRepo,
  );
  return {
    ...createWorkerPruneListing(
      f.ctx.dataQueryService,
      f.ctx.unifiedDataRepo.namespace,
      libCtx,
    ),
    deleteWorker: (definitionId, definitionName) =>
      modelDelete(libCtx, deleteDeps, {
        modelIdOrName: definitionId,
        byId: true,
        expectedName: definitionName,
        force: true,
      }),
    findDefinitionId: async (definitionName) =>
      (await f.ctx.definitionRepo.findByName(WORKER_MODEL_TYPE, definitionName))
        ?.id ?? null,
    deleteOrphanRecord: (definitionId) =>
      f.ctx.unifiedDataRepo.delete(
        WORKER_MODEL_TYPE,
        definitionId,
        "state-main",
      ),
    pruneBindings: (tokenName, machineIds) => {
      prunedBindings.push(`${tokenName}:${machineIds.join(",")}`);
      return (async function* () {})();
    },
  };
}

async function runCli(
  f: Fixture,
  dryRun: boolean,
): Promise<
  { preview: string[]; result: WorkerPruneResult; bindings: string[] }
> {
  const bindings: string[] = [];
  // the command runs its prune inside a root unit, as runCommandInRootUnit does
  const events = await runInRootUnitOfWork(
    f.ctx,
    { flush: undefined },
    () =>
      collect<WorkerPruneEvent>(
        workerPrune(libSwampContextForRepo(f.ctx), cliPruneDeps(f, bindings), {
          gracePeriodMs: GRACE_MS,
          dryRun,
        }),
      ),
  );
  const previewing = events.find((e) => e.kind === "previewing");
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") {
    throw new Error(`prune did not complete: ${JSON.stringify(events)}`);
  }
  return {
    preview: previewing?.kind === "previewing"
      ? previewing.workers.map((w) => `${w.name}@${w.definitionId}`)
      : [],
    result: completed.result,
    bindings,
  };
}

async function runAdmin(
  f: Fixture,
  dryRun: boolean,
): Promise<Record<string, unknown>> {
  const sent: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => sent.push(data),
    close() {},
  } as unknown as WebSocket;
  const connection = {
    repoDir: f.repoDir,
    repoContext: f.ctx,
    datastoreConfig: f.resolver?.config() ?? { type: "filesystem" },
    datastoreResolver: f.resolver,
    authConfig: { mode: "none" },
  } as unknown as ConnectionContext;
  await handleWorkerPrune(
    socket,
    connection,
    "req-prune",
    { gracePeriodMs: GRACE_MS, dryRun },
    new AbortController(),
    null,
  );
  assertEquals(sent.length, 1);
  const reply = JSON.parse(sent[0]);
  assertEquals(reply.type, "worker.prune", sent[0]);
  return reply.payload.data;
}

async function assertLocalW1Intact(f: Fixture): Promise<void> {
  const id = f.definitionIds.get("w1")!;
  const definition = await f.ctx.definitionRepo.findByName(
    WORKER_MODEL_TYPE,
    "worker-w1",
  );
  assertEquals(definition?.id, id, "local w1 definition must survive");
  const states = await f.ctx.dataQueryService.query(
    `modelType == "swamp/worker" && name == "state-main" && modelId == "${id}" && ns == "team-a"`,
  );
  assertEquals(states.length, 1, "local w1 state must survive");
}

const CASES: Array<{ label: string; options: FixtureOptions }> = [
  {
    label: "a foreign worker named like a local one, under another id",
    options: {
      local: [{ name: "w1", status: "idle" }, { name: "w2", status: "idle" }],
      foreignId: crypto.randomUUID(),
    },
  },
  {
    label: "a foreign worker with no local definition of its name",
    options: {
      local: [{ name: "w2", status: "idle" }],
      foreignId: crypto.randomUUID(),
    },
  },
  {
    label: "a foreign worker under the local definition's own id",
    options: {
      local: [{ name: "w1", status: "idle" }, { name: "w2", status: "idle" }],
      foreignId: "local-w1",
    },
  },
];

for (const { label, options } of CASES) {
  Deno.test(`worker prune (CLI deps): ${label} is never previewed or deleted`, async () => {
    await withFixture(options, async (f) => {
      const dry = await runCli(f, true);
      assertEquals(dry.preview, [], "foreign worker listed as prunable");

      const real = await runCli(f, false);
      assertEquals(real.preview, []);
      assertEquals(real.result.workersDeleted, 0);
      assertEquals(real.result.workersFailed, 0);
      assertEquals(real.bindings, []);
      assertEquals(f.marks, [], "nothing may be staged for push");
      assertEquals(
        (await f.ctx.dataQueryService.query(FOREIGN_WORKERS)).length,
        1,
      );
      if (f.definitionIds.has("w1")) await assertLocalW1Intact(f);
    });
  });

  Deno.test(`worker prune (admin handler): ${label} is never previewed or deleted`, async () => {
    await withFixture(options, async (f) => {
      const dry = await runAdmin(f, true);
      assertEquals(dry.prunable, [], "foreign worker listed as prunable");

      const real = await runAdmin(f, false);
      assertEquals(real.workersDeleted, 0);
      assertEquals(real.workersFailed, 0);
      assertEquals(real.bindingsPruned, 0);
      assertEquals(f.marks, [], "nothing may be staged for push");
      assertEquals(
        (await f.ctx.dataQueryService.query(FOREIGN_WORKERS)).length,
        1,
      );
      if (f.definitionIds.has("w1")) await assertLocalW1Intact(f);
    });
  });
}

Deno.test("worker prune (CLI deps): a stale local worker beside a foreign row is still pruned", async () => {
  await withFixture({
    local: [{ name: "w1", status: "idle" }, {
      name: "w3",
      status: "disconnected",
    }],
    foreignId: crypto.randomUUID(),
  }, async (f) => {
    const w3 = f.definitionIds.get("w3")!;
    const real = await runCli(f, false);
    assertEquals(real.preview, [`w3@${w3}`]);
    assertEquals(real.result.workersDeleted, 1);
    assertEquals(
      await f.ctx.definitionRepo.findByName(WORKER_MODEL_TYPE, "worker-w3"),
      null,
    );
    await assertLocalW1Intact(f);
    assertEquals(
      (await f.ctx.dataQueryService.query(FOREIGN_WORKERS)).length,
      1,
    );
  });
});

Deno.test("worker prune (admin handler): a stale local worker beside a foreign row is still pruned", async () => {
  await withFixture({
    local: [{ name: "w1", status: "idle" }, {
      name: "w3",
      status: "disconnected",
    }],
    foreignId: crypto.randomUUID(),
  }, async (f) => {
    const w3 = f.definitionIds.get("w3")!;
    const dry = await runAdmin(f, true);
    assertEquals(
      (dry.prunable as Array<{ name: string; definitionId: string }>).map((w) =>
        `${w.name}@${w.definitionId}`
      ),
      [`w3@${w3}`],
    );
    const real = await runAdmin(f, false);
    assertEquals(real.workersDeleted, 1);
    assertEquals(
      await f.ctx.definitionRepo.findByName(WORKER_MODEL_TYPE, "worker-w3"),
      null,
    );
    await assertLocalW1Intact(f);
  });
});

Deno.test("worker prune (CLI deps): a stale worker in a solo repo is still pruned", async () => {
  await withFixture({
    local: [{ name: "w3", status: "disconnected" }],
    solo: true,
  }, async (f) => {
    const w3 = f.definitionIds.get("w3")!;
    const real = await runCli(f, false);
    assertEquals(real.preview, [`w3@${w3}`]);
    assertEquals(real.result.workersDeleted, 1);
    assertEquals(
      await f.ctx.definitionRepo.findByName(WORKER_MODEL_TYPE, "worker-w3"),
      null,
    );
  });
});

function tokenState(machineIds: string[]): Record<string, unknown> {
  return {
    name: "tok",
    state: "enrolled",
    createdAt: STALE_AT,
    expiresAt: new Date(Date.now() + 48 * GRACE_MS).toISOString(),
    vaultName: "v",
    secretKey: "k",
    bindings: machineIds.map((machineId) => ({
      machineId,
      enrolledAt: STALE_AT,
    })),
  };
}

Deno.test("createWorkerPruneListing: a pulled foreign token of a local token's name never stands in for it", async () => {
  const dir = await Deno.makeTempDir();
  const ctx = createRepositoryContext({
    repoDir: dir,
    enableIndexing: false,
    namespace: "team-a",
    markDirty: () => Promise.resolve(),
    fetchForeignContent: () =>
      Promise.resolve(
        new TextEncoder().encode(JSON.stringify(tokenState(["m-foreign"]))),
      ),
  });
  try {
    const localId = crypto.randomUUID();
    await runInRootUnitOfWork(ctx, { flush: undefined }, async () => {
      const data = Data.create({
        name: "token-main",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: "tok" },
        ownerDefinition: { ownerType: "model-method", ownerRef: localId },
      });
      await ctx.unifiedDataRepo.save(
        ENROLLMENT_TOKEN_MODEL_TYPE,
        localId,
        data,
        new TextEncoder().encode(JSON.stringify(tokenState(["m-local"]))),
      );
    });
    await ctx.dataQueryService.query(`name == "token-main"`);
    ctx.catalogStore.bulkUpsertForeign("team-b", [
      foreignRow(
        ENROLLMENT_TOKEN_MODEL_TYPE.normalized,
        crypto.randomUUID(),
        "tok",
        "token-main",
      ),
    ]);
    const unscoped = await ctx.dataQueryService.query(
      `modelType == "${ENROLLMENT_TOKEN_MODEL_TYPE.normalized}" && name == "token-main"`,
    );
    assertEquals(unscoped.length, 2, "the foreign token is in the catalog");

    const tokens = await createWorkerPruneListing(
      ctx.dataQueryService,
      ctx.unifiedDataRepo.namespace,
      libSwampContextForRepo(ctx),
    ).listTokens();

    assertEquals(
      tokens.map((t) => [t.name, t.bindings.map((b) => b.machineId)]),
      [["tok", ["m-local"]]],
    );
  } finally {
    ctx.catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
