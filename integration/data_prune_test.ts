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

/**
 * a model whose definition lives only in auto-definitions counts as live and is
 * never pruned: the predicate must match model get (findById covers both), not
 * model search
 */

import { Command } from "@cliffy/command";
import { configure } from "@logtape/logtape";
import { textFormatter } from "../src/infrastructure/logging/log_format.ts";
import { renderDataPruneLeftOut } from "../src/presentation/renderers/data_prune.ts";
import { dataPruneCommand } from "../src/cli/commands/data_prune.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { dirname, join, relative } from "@std/path";
import { ensureDir } from "@std/fs";
import { Data } from "../src/domain/data/data.ts";
import type { OwnerDefinition } from "../src/domain/data/data_metadata.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import {
  createDefinitionId,
  Definition,
} from "../src/domain/definitions/definition.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { DefinitionIdIndex } from "../src/infrastructure/persistence/definition_id_index.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import {
  DefaultDataLifecycleService,
  type IsModelLive,
} from "../src/domain/data/data_lifecycle_service.ts";
import {
  SWAMP_SUBDIRS,
  swampPath,
} from "../src/infrastructure/persistence/paths.ts";
import { createDataPruneDeps } from "../src/libswamp/data/prune.ts";
import {
  PhaseTally,
  withDiagnosticTally,
} from "../src/domain/diagnostics/diagnostic_phase.ts";
import { DefaultDatastorePathResolver } from "../src/infrastructure/persistence/default_datastore_path_resolver.ts";
import { namespaceFromResolver } from "../src/infrastructure/persistence/repository_factory.ts";
import { errorPaths, UserError } from "../src/domain/errors.ts";
import { sanitizeErrorForClient } from "../src/serve/handlers/shared.ts";
import { fakeUnreadableLookup } from "../src/infrastructure/persistence/unreadable_records_test_helpers.ts";
import type { DatastoreConfig } from "../src/domain/datastore/datastore_config.ts";

import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { ExtensionWorkflowRepository } from "../src/infrastructure/persistence/extension_workflow_repository.ts";
import type { ExtensionWorkflowSources } from "../src/libswamp/data/workflow_report_owners.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-data-prune-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function workflowSources(repoDir: string): ExtensionWorkflowSources {
  return {
    extensionWorkflowRepo: new ExtensionWorkflowRepository(
      join(repoDir, "extensions", "workflows"),
    ),
    lockfilePath: lockfileOf(repoDir),
  };
}

function lockfileOf(repoDir: string): string {
  return join(repoDir, "extensions", "models", "upstream_extensions.json");
}

function createOwner(ref: string): OwnerDefinition {
  return { ownerType: "model-method", ownerRef: ref };
}

// A stub workflow-run repo — orphan reclamation never consults it.
const stubWorkflowRunRepo = { findById: () => Promise.resolve(null) } as never;

interface Harness {
  service: DefaultDataLifecycleService;
  dataRepo: FileSystemUnifiedDataRepository;
  isModelLive: IsModelLive;
  modelsRepo: YamlDefinitionRepository;
  autoDefsRepo: YamlDefinitionRepository;
}

async function wire(repoDir: string): Promise<Harness> {
  await ensureDir(join(repoDir, ".swamp", "data"));
  await ensureDir(join(repoDir, "models"));

  const dataRepo = new FileSystemUnifiedDataRepository(
    repoDir,
    undefined,
    new CatalogStore(join(repoDir, "_catalog.db")),
  );
  const service = new DefaultDataLifecycleService(
    dataRepo,
    stubWorkflowRunRepo,
  );

  // Predicate wired exactly like createDataPruneDeps: per-item findById on a
  // repo that resolves BOTH models/ and .swamp/auto-definitions/.
  const definitionRepo = new YamlDefinitionRepository(repoDir);
  const isModelLive: IsModelLive = async (type, modelId) =>
    (await definitionRepo.findById(type, createDefinitionId(modelId))) !== null;

  const modelsRepo = new YamlDefinitionRepository(repoDir);
  const autoDefsRepo = new YamlDefinitionRepository(
    repoDir,
    undefined,
    swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions),
  );

  return { service, dataRepo, isModelLive, modelsRepo, autoDefsRepo };
}

async function writeData(
  dataRepo: FileSystemUnifiedDataRepository,
  type: ModelType,
  modelId: string,
  dataName: string,
  versions: number,
): Promise<void> {
  const data = Data.create({
    name: dataName,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "state", modelName: "test-model" },
    ownerDefinition: createOwner(`${type.toDirectoryPath()}:${modelId}`),
  });
  for (let i = 1; i <= versions; i++) {
    await dataRepo.save(
      type,
      modelId,
      data,
      new TextEncoder().encode(JSON.stringify({ v: i })),
    );
  }
}

Deno.test("Data Prune: reclaims orphaned data, spares live and auto-definition models", async () => {
  await withTempDir(async (repoDir) => {
    const { service, dataRepo, isModelLive, modelsRepo, autoDefsRepo } =
      await wire(repoDir);

    const type = ModelType.create("test/prune");

    const live = Definition.create({ name: "live-model" });
    await modelsRepo.save(type, live);
    await writeData(dataRepo, type, live.id, "state", 2);

    const auto = Definition.create({ name: "auto-model" });
    await autoDefsRepo.save(type, auto);
    await writeData(dataRepo, type, auto.id, "state", 2);

    const orphanId = createDefinitionId(crypto.randomUUID());
    await writeData(dataRepo, type, orphanId, "result", 3);

    const orphans = await service.findOrphanedData(isModelLive);
    assertEquals(orphans.length, 1);
    assertEquals(orphans[0].modelId, orphanId);
    assertEquals(orphans[0].versionCount, 3);

    const dry = await service.deleteOrphanedData({ isModelLive, dryRun: true });
    assertEquals(dry.modelsReclaimed, 1);
    assertEquals(dry.dryRun, true);
    assertEquals(
      (await dataRepo.listVersions(type, orphanId, "result")).length,
      3,
    );

    const result = await service.deleteOrphanedData({ isModelLive });
    assertEquals(result.modelsReclaimed, 1);
    assertEquals(result.dataEntriesReclaimed, 1);
    assertEquals(result.versionsDeleted, 3);
    assertEquals(result.bytesReclaimed > 0, true);

    assertEquals(await dataRepo.listVersions(type, orphanId, "result"), []);
    assertEquals(await dataRepo.findByName(type, orphanId, "result"), null);

    assertEquals(
      (await dataRepo.listVersions(type, live.id, "state")).length,
      2,
    );
    assertEquals(
      (await dataRepo.listVersions(type, auto.id, "state")).length,
      2,
    );
  });
});

Deno.test("Data Prune: no orphans when every model has a live definition", async () => {
  await withTempDir(async (repoDir) => {
    const { service, dataRepo, isModelLive, modelsRepo } = await wire(repoDir);
    const type = ModelType.create("test/prune");

    const live = Definition.create({ name: "live-only" });
    await modelsRepo.save(type, live);
    await writeData(dataRepo, type, live.id, "state", 2);

    const result = await service.deleteOrphanedData({ isModelLive });
    assertEquals(result.modelsReclaimed, 0);
    assertEquals(
      (await dataRepo.listVersions(type, live.id, "state")).length,
      2,
    );
  });
});

Deno.test("Data Prune: external datastore — auto-definition-backed model is NOT pruned (swamp-club#1396)", async () => {
  await withTempDir(async (repoDir) => {
    const datastoreDir = await Deno.makeTempDir({
      prefix: "swamp-prune-ds-",
    });
    try {
      const dsConfig: DatastoreConfig = {
        type: "filesystem",
        path: datastoreDir,
      };
      const resolver = new DefaultDatastorePathResolver(repoDir, dsConfig);

      await ensureDir(join(repoDir, "models"));
      await ensureDir(resolver.resolvePath(SWAMP_SUBDIRS.data));
      await ensureDir(resolver.resolvePath(SWAMP_SUBDIRS.autoDefinitions));

      const deps = createDataPruneDeps(
        repoDir,
        workflowSources(repoDir),
        resolver,
      );
      const type = ModelType.create("swamp/server-token");

      const autoDef = Definition.create({ name: "prodtoken" });
      const autoDefRepo = new YamlDefinitionRepository(
        repoDir,
        undefined,
        resolver.resolvePath(SWAMP_SUBDIRS.autoDefinitions),
      );
      await autoDefRepo.save(type, autoDef);

      const dataRepo = new FileSystemUnifiedDataRepository(
        repoDir,
        resolver.resolvePath(SWAMP_SUBDIRS.data),
        new CatalogStore(join(repoDir, "_catalog.db")),
      );
      await writeData(dataRepo, type, autoDef.id, "token-main", 1);

      const orphans = await deps.findOrphanedData();
      assertEquals(
        orphans.length,
        0,
        "auto-def model must not be flagged as orphaned",
      );

      const result = await deps.deleteOrphanedData({ dryRun: false });
      assertEquals(
        result.modelsReclaimed,
        0,
        "auto-def model data must not be deleted",
      );
      assertEquals(
        (await dataRepo.listVersions(type, autoDef.id, "token-main")).length,
        1,
        "token data must survive prune",
      );
    } finally {
      if (Deno.build.os === "windows") {
        await Deno.remove(datastoreDir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(datastoreDir, { recursive: true });
      }
    }
  });
});

Deno.test("Data Prune: namespaced datastore — auto-definition-backed model is NOT pruned (swamp-club#1396)", async () => {
  await withTempDir(async (repoDir) => {
    const datastoreDir = await Deno.makeTempDir({
      prefix: "swamp-prune-ns-",
    });
    try {
      const dsConfig: DatastoreConfig = {
        type: "filesystem",
        path: datastoreDir,
        namespace: "team-alpha",
      };
      const resolver = new DefaultDatastorePathResolver(repoDir, dsConfig);

      await ensureDir(join(repoDir, "models"));
      await ensureDir(resolver.resolvePath(SWAMP_SUBDIRS.data));
      await ensureDir(resolver.resolvePath(SWAMP_SUBDIRS.autoDefinitions));

      const deps = createDataPruneDeps(
        repoDir,
        workflowSources(repoDir),
        resolver,
      );
      const type = ModelType.create("swamp/grant");

      const autoDef = Definition.create({ name: "grant-config-abc123" });
      const autoDefRepo = new YamlDefinitionRepository(
        repoDir,
        undefined,
        resolver.resolvePath(SWAMP_SUBDIRS.autoDefinitions),
      );
      await autoDefRepo.save(type, autoDef);

      const dataRepo = new FileSystemUnifiedDataRepository(
        repoDir,
        resolver.resolvePath(SWAMP_SUBDIRS.data),
        new CatalogStore(join(repoDir, "_catalog.db")),
        undefined,
        undefined,
        namespaceFromResolver(resolver),
      );
      await writeData(dataRepo, type, autoDef.id, "grant-main", 1);

      const orphans = await deps.findOrphanedData();
      assertEquals(
        orphans.length,
        0,
        "namespaced auto-def model must not be flagged as orphaned",
      );

      const result = await deps.deleteOrphanedData({ dryRun: false });
      assertEquals(
        result.modelsReclaimed,
        0,
        "namespaced auto-def model data must not be deleted",
      );
      assertEquals(
        (await dataRepo.listVersions(type, autoDef.id, "grant-main")).length,
        1,
        "grant data must survive prune",
      );
    } finally {
      if (Deno.build.os === "windows") {
        await Deno.remove(datastoreDir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(datastoreDir, { recursive: true });
      }
    }
  });
});

Deno.test("Data Prune: workflow report data is NOT pruned when workflow definition exists (swamp-club#1749)", async () => {
  await withTempDir(async (repoDir) => {
    await ensureDir(join(repoDir, "models"));
    await ensureDir(join(repoDir, "workflows"));
    await ensureDir(join(repoDir, ".swamp", "data"));

    const workflow = Workflow.create({
      name: "nightly-summary",
      description: "test workflow",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.directExecution(
                "command/shell",
                "echo-test",
                "run",
              ),
            }),
          ],
        }),
      ],
    });
    const wfRepo = new YamlWorkflowRepository(repoDir);
    await wfRepo.save(workflow);

    const workflowType = ModelType.create("workflow");
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      new CatalogStore(join(repoDir, "_catalog.db")),
    );
    await writeData(
      dataRepo,
      workflowType,
      workflow.id,
      "report-swamp-workflow-summary",
      3,
    );

    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));
    const orphans = await deps.findOrphanedData();
    assertEquals(
      orphans.length,
      0,
      "workflow report data must NOT be flagged as orphaned when workflow definition exists",
    );

    const result = await deps.deleteOrphanedData({ dryRun: false });
    assertEquals(result.modelsReclaimed, 0);
    assertEquals(
      (await dataRepo.listVersions(
        workflowType,
        workflow.id,
        "report-swamp-workflow-summary",
      )).length,
      3,
      "workflow report versions must survive prune",
    );
  });
});

Deno.test("Data Prune: retyped model data is detected as orphaned (swamp-club#1737)", async () => {
  await withTempDir(async (repoDir) => {
    await ensureDir(join(repoDir, "models"));
    await ensureDir(join(repoDir, ".swamp", "data"));

    const oldType = ModelType.create("test/old-type");
    const modelsRepo = new YamlDefinitionRepository(repoDir);

    const def = Definition.create({ name: "story-analyzer" });
    await modelsRepo.save(oldType, def);

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      new CatalogStore(join(repoDir, "_catalog.db")),
    );
    await writeData(dataRepo, oldType, def.id, "analysis", 3);

    const defPath = join(
      repoDir,
      "models",
      "test",
      "old-type",
      `${def.name}.yaml`,
    );
    const yaml = await Deno.readTextFile(defPath);
    await Deno.writeTextFile(
      defPath,
      yaml.replace("type: test/old-type", "type: test/new-type"),
    );

    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));
    const orphans = await deps.findOrphanedData();
    assertEquals(
      orphans.length,
      1,
      "retyped model data must be detected as orphaned",
    );
    assertEquals(orphans[0].modelId, def.id);
    assertEquals(orphans[0].dataNames, ["analysis"]);
    assertEquals(orphans[0].versionCount, 3);

    const result = await deps.deleteOrphanedData({ dryRun: false });
    assertEquals(result.modelsReclaimed, 1);
    assertEquals(result.versionsDeleted, 3);
    assertEquals(await dataRepo.listVersions(oldType, def.id, "analysis"), []);
  });
});

Deno.test("Data Prune: retyped model with undefined type is treated as live (legacy safety)", async () => {
  await withTempDir(async (repoDir) => {
    await ensureDir(join(repoDir, "models"));
    await ensureDir(join(repoDir, ".swamp", "data"));

    const type = ModelType.create("test/legacy");
    const modelsRepo = new YamlDefinitionRepository(repoDir);

    const def = Definition.create({ name: "legacy-model" });
    await modelsRepo.save(type, def);

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      new CatalogStore(join(repoDir, "_catalog.db")),
    );
    await writeData(dataRepo, type, def.id, "state", 2);

    const defPath = join(
      repoDir,
      "models",
      "test",
      "legacy",
      `${def.name}.yaml`,
    );
    const yaml = await Deno.readTextFile(defPath);
    await Deno.writeTextFile(
      defPath,
      yaml.replace(/^type:.*$/m, ""),
    );

    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));
    const orphans = await deps.findOrphanedData();
    assertEquals(
      orphans.length,
      0,
      "definition with undefined type must be treated as live",
    );
  });
});

Deno.test("Data Prune: serve control-plane types are NOT pruned (swamp-club#1749)", async () => {
  await withTempDir(async (repoDir) => {
    await ensureDir(join(repoDir, "models"));
    await ensureDir(join(repoDir, ".swamp", "data"));

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      new CatalogStore(join(repoDir, "_catalog.db")),
    );

    const serverTokenType = ModelType.create("swamp/server-token");
    const grantType = ModelType.create("swamp/grant");
    const tokenId = crypto.randomUUID();
    const grantId = crypto.randomUUID();

    await writeData(dataRepo, serverTokenType, tokenId, "token-main", 2);
    await writeData(dataRepo, grantType, grantId, "grant-main", 1);

    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));
    const orphans = await deps.findOrphanedData();
    assertEquals(
      orphans.length,
      0,
      "serve control-plane data must NOT be flagged as orphaned from a client-side scan",
    );

    const result = await deps.deleteOrphanedData({ dryRun: false });
    assertEquals(result.modelsReclaimed, 0);
    assertEquals(
      (await dataRepo.listVersions(serverTokenType, tokenId, "token-main"))
        .length,
      2,
      "server-token data must survive prune",
    );
    assertEquals(
      (await dataRepo.listVersions(grantType, grantId, "grant-main")).length,
      1,
      "grant data must survive prune",
    );
  });
});

async function writeDefinitionFile(
  root: string,
  typeDir: string,
  fileName: string,
  content: string,
): Promise<void> {
  const dir = join(root, ...typeDir.split("/"));
  await ensureDir(dir);
  await Deno.writeTextFile(join(dir, fileName), content);
}

function definitionYaml(id: string, name: string, type?: string): string {
  return `${
    type === undefined ? "" : `type: ${JSON.stringify(type)}\n`
  }id: ${id}\nname: ${name}\nversion: 1\ntags: {}\nglobalArguments: {}\nmethods: {}\n`;
}

function openDataRepo(repoDir: string): FileSystemUnifiedDataRepository {
  return new FileSystemUnifiedDataRepository(
    repoDir,
    undefined,
    new CatalogStore(join(repoDir, "_catalog.db")),
  );
}

Deno.test("Data Prune: a retyped definition left in its old directory keeps data under the type it declares", async () => {
  await withTempDir(async (repoDir) => {
    const autoRoot = swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions);
    const oldType = ModelType.create("test/old-type");
    const newType = ModelType.create("test/new-type");
    const id = crypto.randomUUID();
    // spelled unlike its normalized form, so the match must normalize
    await writeDefinitionFile(
      autoRoot,
      oldType.toDirectoryPath(),
      "retyped.yaml",
      definitionYaml(id, "retyped", "Test.New-Type"),
    );
    const dataRepo = openDataRepo(repoDir);
    await writeData(dataRepo, oldType, id, "before", 1);
    await writeData(dataRepo, newType, id, "after", 2);

    const orphans = await createDataPruneDeps(repoDir, workflowSources(repoDir))
      .findOrphanedData();

    assertEquals(
      orphans.map((o) => [o.type.toDirectoryPath(), o.modelId]),
      [[oldType.toDirectoryPath(), id]],
    );
  });
});

Deno.test("Data Prune: an invalid declared type aborts the prune and deletes nothing", async () => {
  await withTempDir(async (repoDir) => {
    const autoRoot = swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions);
    const type = ModelType.create("test/prune");
    const id = crypto.randomUUID();
    await writeDefinitionFile(
      autoRoot,
      type.toDirectoryPath(),
      "bad-type.yaml",
      definitionYaml(id, "bad-type", "/"),
    );
    const dataRepo = openDataRepo(repoDir);
    await writeData(dataRepo, type, id, "state", 2);
    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));

    await assertRejects(
      () => deps.deleteOrphanedData({ dryRun: false }),
      Error,
      "normalization resulted in empty string",
    );
    assertEquals((await dataRepo.listVersions(type, id, "state")).length, 2);
  });
});

Deno.test("Data Prune: an invalid declared type aborts the prune through an injected repository, with or without serve's id index", async () => {
  for (const indexed of [true, false]) {
    await withTempDir(async (repoDir) => {
      const autoRoot = swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions);
      const type = ModelType.create("test/prune");
      const id = crypto.randomUUID();
      await writeDefinitionFile(
        autoRoot,
        type.toDirectoryPath(),
        "bad-type.yaml",
        definitionYaml(id, "bad-type", "/"),
      );
      const dataRepo = openDataRepo(repoDir);
      await writeData(dataRepo, type, id, "state", 2);
      const definitionRepo = new YamlDefinitionRepository(repoDir);
      if (indexed) {
        definitionRepo.useIdIndex(new DefinitionIdIndex(definitionRepo));
      }
      const deps = createDataPruneDeps(
        repoDir,
        workflowSources(repoDir),
        undefined,
        undefined,
        definitionRepo,
      );

      await assertRejects(
        () => deps.deleteOrphanedData({ dryRun: false }),
        Error,
        "normalization resulted in empty string",
      );
      assertEquals(
        (await dataRepo.listVersions(type, id, "state")).length,
        2,
        indexed ? "indexed" : "walked",
      );
    });
  }
});

const CONFLICTED =
  "<<<<<<< HEAD\nversion: 3\nsecret: hunter2\n=======\nversion: 2\n>>>>>>> other\n";

async function assertPruneRefuses(
  deps: ReturnType<typeof createDataPruneDeps>,
  named: string[],
): Promise<void> {
  for (
    const attempt of [
      () => deps.findOrphanedData(),
      () => deps.deleteOrphanedData({ dryRun: true }),
      () => deps.deleteOrphanedData({ dryRun: false }),
    ]
  ) {
    const error = await assertRejects(
      attempt,
      UserError,
      "Nothing was deleted",
    );
    assertEquals(error.code, "definitions_unreadable");
    for (const path of named) assertStringIncludes(error.message, path);
    for (const path of errorPaths(error)) {
      assertStringIncludes(error.message, path);
    }
    assertEquals(errorPaths(error).length, 1);
    assertEquals(error.message.includes("hunter2"), false);
    assertEquals(sanitizeErrorForClient(error), error.message);
  }
}

Deno.test("Data Prune: an unreadable definition file refuses the prune until it is restored", async () => {
  const type = ModelType.create("test/prune");
  const models = (repoDir: string) => join(repoDir, "models");
  const auto = (repoDir: string) =>
    swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions);
  for (const rootOf of [models, auto]) {
    for (const content of ["", "# nothing here\n", CONFLICTED]) {
      for (const idNamed of [false, true]) {
        await withTempDir(async (repoDir) => {
          const id = crypto.randomUUID();
          const root = rootOf(repoDir);
          const file = idNamed ? `${id}.yaml` : "sh1.yaml";
          const write = (text: string) =>
            writeDefinitionFile(root, type.toDirectoryPath(), file, text);
          await write(content);
          const dataRepo = openDataRepo(repoDir);
          await writeData(dataRepo, type, id, "state", 2);

          await assertPruneRefuses(
            createDataPruneDeps(repoDir, workflowSources(repoDir)),
            [
              relative(repoDir, join(root, "test", "prune", file)),
            ],
          );
          assertEquals(
            (await dataRepo.listVersions(type, id, "state")).length,
            2,
          );

          await write(definitionYaml(id, "sh1"));
          const orphanId = crypto.randomUUID();
          await writeData(dataRepo, type, orphanId, "state", 1);
          const pruned = await createDataPruneDeps(
            repoDir,
            workflowSources(repoDir),
          )
            .deleteOrphanedData({ dryRun: false });
          assertEquals(
            pruned.reclaimedModels.map((m) => m.modelId),
            [orphanId],
          );
        });
      }
    }
  }
});

Deno.test("Data Prune: an unreadable definition file does not stop a prune with nothing to reclaim", async () => {
  await withTempDir(async (repoDir) => {
    const type = ModelType.create("test/prune");
    const live = crypto.randomUUID();
    const models = join(repoDir, "models");
    const dir = type.toDirectoryPath();
    await writeDefinitionFile(
      models,
      dir,
      "live.yaml",
      definitionYaml(live, "live"),
    );
    await writeDefinitionFile(models, dir, "empty.yaml", "");
    await writeData(openDataRepo(repoDir), type, live, "state", 1);

    assertEquals(
      await createDataPruneDeps(repoDir, workflowSources(repoDir))
        .findOrphanedData(),
      [],
    );
  });
});

Deno.test("Data Prune: an injected repository refuses for a definition the datastore could not materialise, with or without serve's id index", async () => {
  const id = crypto.randomUUID();
  for (
    const [indexed, file] of [
      [true, "lost.yaml"],
      [false, "lost.yaml"],
      [true, `${id}.yaml`],
      [false, `${id}.yaml`],
    ] as const
  ) {
    await withTempDir(async (repoDir) => {
      const type = ModelType.create("test/prune");
      const dataRepo = openDataRepo(repoDir);
      await writeData(dataRepo, type, id, "state", 2);
      const lost = join(
        swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions),
        "test",
        "prune",
        file,
      );
      const definitionRepo = new YamlDefinitionRepository(
        repoDir,
        undefined,
        undefined,
        undefined,
        undefined,
        fakeUnreadableLookup([lost]).lookup,
      );
      if (indexed) {
        definitionRepo.useIdIndex(new DefinitionIdIndex(definitionRepo));
      }

      await assertPruneRefuses(
        createDataPruneDeps(
          repoDir,
          workflowSources(repoDir),
          undefined,
          undefined,
          definitionRepo,
        ),
        [`${file} (missing or damaged in the datastore)`],
      );
      assertEquals((await dataRepo.listVersions(type, id, "state")).length, 2);
    });
  }
});

Deno.test("Data Prune: an unreadable workflow file holds back workflow reports only, a definition file behavior data only", async () => {
  await withTempDir(async (repoDir) => {
    const type = ModelType.create("test/prune");
    const workflowType = ModelType.create("workflow");
    const orphanId = crypto.randomUUID();
    const workflowId = crypto.randomUUID();
    const workflowFile = join(repoDir, "workflows", "workflow-w1.yaml");
    await ensureDir(join(repoDir, "workflows"));
    const dataRepo = openDataRepo(repoDir);

    await Deno.writeTextFile(workflowFile, "");
    await writeData(dataRepo, type, orphanId, "state", 1);
    assertEquals(
      (await createDataPruneDeps(repoDir, workflowSources(repoDir))
        .findOrphanedData()).map((o) => o.modelId),
      [orphanId],
    );

    await writeData(dataRepo, workflowType, workflowId, "report", 1);
    for (const content of ["", CONFLICTED]) {
      await Deno.writeTextFile(workflowFile, content);
      await assertPruneRefuses(
        createDataPruneDeps(repoDir, workflowSources(repoDir)),
        [
          join("workflows", "workflow-w1.yaml"),
        ],
      );
    }
    assertEquals(
      (await dataRepo.listVersions(type, orphanId, "state")).length,
      1,
    );

    await dataRepo.delete(type, orphanId, "state");
    await Deno.remove(workflowFile);
    await writeDefinitionFile(
      join(repoDir, "models"),
      "test/prune",
      "e.yaml",
      "",
    );
    assertEquals(
      (await createDataPruneDeps(repoDir, workflowSources(repoDir))
        .findOrphanedData()).map((o) => o.modelId),
      [workflowId],
    );
  });
});

Deno.test("Data Prune: the workflow files are checked once per pass, however many reports are orphaned", async () => {
  await withTempDir(async (repoDir) => {
    const dataRepo = openDataRepo(repoDir);
    for (let i = 0; i < 3; i++) {
      await writeData(
        dataRepo,
        ModelType.create("workflow"),
        crypto.randomUUID(),
        "report",
        1,
      );
    }
    const scan = YamlWorkflowRepository.prototype.findUnreadableWorkflows;
    let scans = 0;
    YamlWorkflowRepository.prototype.findUnreadableWorkflows = function () {
      scans++;
      return scan.call(this);
    };
    try {
      const orphans = await createDataPruneDeps(
        repoDir,
        workflowSources(repoDir),
      ).findOrphanedData();
      assertEquals(orphans.length, 3);
      assertEquals(scans, 1);
    } finally {
      YamlWorkflowRepository.prototype.findUnreadableWorkflows = scan;
    }
  });
});

Deno.test("Data Prune: each pass looks definitions up from when it starts, reading each file once", async () => {
  await withTempDir(async (repoDir) => {
    const autoRoot = swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions);
    const type = ModelType.create("test/prune");
    const dataRepo = openDataRepo(repoDir);
    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));

    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    for (const [i, id] of ids.entries()) {
      await writeDefinitionFile(
        autoRoot,
        type.toDirectoryPath(),
        `auto-${i}.yaml`,
        definitionYaml(id, `auto-${i}`),
      );
      await writeData(dataRepo, type, id, "state", 1);
    }
    const lateId = crypto.randomUUID();
    await writeData(dataRepo, type, lateId, "state", 1);

    const tally = new PhaseTally(true);
    const first = await withDiagnosticTally(
      "output_search",
      tally,
      () => deps.findOrphanedData(),
    );
    assertEquals(first.map((o) => o.modelId), [lateId]);
    assertEquals(tally.attributes()["swamp.diagnostic.files_read"], ids.length);

    await writeDefinitionFile(
      autoRoot,
      type.toDirectoryPath(),
      "late.yaml",
      definitionYaml(lateId, "late"),
    );
    assertEquals(await deps.findOrphanedData(), []);
  });
});

Deno.test("Data Prune: an injected repository keeps data under the type a retyped definition declares, with or without serve's id index", async () => {
  for (const indexed of [true, false]) {
    await withTempDir(async (repoDir) => {
      const autoRoot = swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions);
      const oldType = ModelType.create("test/old-type");
      const newType = ModelType.create("test/new-type");
      const id = crypto.randomUUID();
      await writeDefinitionFile(
        autoRoot,
        oldType.toDirectoryPath(),
        "retyped.yaml",
        definitionYaml(id, "retyped", "Test.New-Type"),
      );
      const dataRepo = openDataRepo(repoDir);
      await writeData(dataRepo, oldType, id, "before", 1);
      await writeData(dataRepo, newType, id, "after", 2);
      const definitionRepo = new YamlDefinitionRepository(repoDir);
      if (indexed) {
        definitionRepo.useIdIndex(new DefinitionIdIndex(definitionRepo));
      }

      const orphans = await createDataPruneDeps(
        repoDir,
        workflowSources(repoDir),
        undefined,
        undefined,
        definitionRepo,
      ).findOrphanedData();

      assertEquals(
        orphans.map((o) => [o.type.toDirectoryPath(), o.modelId]),
        [[oldType.toDirectoryPath(), id]],
        indexed ? "indexed" : "walked",
      );
    });
  }
});

const WORKFLOW_TYPE = ModelType.create("workflow");

function workflowText(id: string, name: string): string {
  return `id: ${id}
name: ${name}
version: 1
jobs:
  - name: main
    steps:
      - name: s
        task:
          type: model_method
          modelIdOrName: sh1
          methodName: execute
`;
}

async function writeFileAt(path: string, text: string): Promise<void> {
  await ensureDir(dirname(path));
  await Deno.writeTextFile(path, text);
}

const PULLED = ".swamp/pulled-extensions/@acme/tools";

async function writeLockfile(repoDir: string, files: string[]): Promise<void> {
  await writeFileAt(
    lockfileOf(repoDir),
    JSON.stringify({
      "@acme/tools": {
        version: "2026.01.01.1",
        pulledAt: "2026-01-01T00:00:00Z",
        files,
      },
    }),
  );
}

async function writeSource(repoDir: string, path: string, only?: string) {
  await Deno.writeTextFile(
    join(repoDir, ".swamp-sources.yaml"),
    JSON.stringify({
      sources: [{ path, ...(only === undefined ? {} : { only: [only] }) }],
    }),
  );
}

Deno.test("Data Prune: keeps the reports of a workflow any extension file declares and reclaims those of one no file does", async () => {
  await withTempDir(async (root) => {
    const repoDir = join(root, "repo");
    const source = join(root, "source");
    await ensureDir(repoDir);
    // created first, so the pulled extension arrives after serve listed its own
    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));
    const own = join(repoDir, "extensions", "workflows");
    const ids = {
      user: crypto.randomUUID(),
      shadowed: crypto.randomUUID(),
      pulled: crypto.randomUUID(),
      source: crypto.randomUUID(),
    };
    await writeFileAt(join(own, "a.yaml"), workflowText(ids.user, "same"));
    await writeFileAt(join(own, "b.yml"), workflowText(ids.shadowed, "same"));
    await writeFileAt(join(own, "values.yaml"), "region: eu-west-1\n");
    await writeFileAt(
      join(repoDir, PULLED, "workflows", "deploy.yaml"),
      workflowText(ids.pulled, "deploy"),
    );
    await writeLockfile(repoDir, [
      `${PULLED}/workflows/deploy.yaml`,
      `${PULLED}/models/gone.ts`,
    ]);
    await writeFileAt(
      join(source, "extensions", "workflows", "s.yaml"),
      workflowText(ids.source, "from-source"),
    );
    await writeSource(repoDir, source);

    const goneId = crypto.randomUUID();
    const dataRepo = openDataRepo(repoDir);
    for (const id of [...Object.values(ids), goneId]) {
      await writeData(dataRepo, WORKFLOW_TYPE, id, "report", 2);
    }

    const tally = new PhaseTally(true);
    const found = await withDiagnosticTally(
      "output_search",
      tally,
      () => deps.findOrphanedData(),
    );
    assertEquals(found.map((o) => o.modelId), [goneId]);
    assertEquals(
      tally.attributes()["swamp.diagnostic.extension_workflow_walks"],
      1,
    );

    const pruned = await deps.deleteOrphanedData({ dryRun: false });
    assertEquals(pruned.reclaimedModels.map((m) => m.modelId), [goneId]);
    for (const [kind, id] of Object.entries(ids)) {
      assertEquals(
        (await dataRepo.listVersions(WORKFLOW_TYPE, id, "report")).length,
        2,
        kind,
      );
    }
  });
});

Deno.test("Data Prune: refuses while an extension's workflow file is unreadable or missing, and only when a report has no owner", async () => {
  const cases: {
    name: string;
    named: string;
    damage: (repoDir: string) => Promise<void>;
  }[] = [
    {
      name: "empty",
      named: `${join("extensions", "workflows", "w.yaml")} (empty)`,
      damage: (dir) =>
        writeFileAt(join(dir, "extensions", "workflows", "w.yaml"), ""),
    },
    {
      name: "broken",
      named: join("extensions", "workflows", "w.yaml"),
      damage: (dir) =>
        writeFileAt(join(dir, "extensions", "workflows", "w.yaml"), CONFLICTED),
    },
    {
      name: "pulled file missing",
      named: `${join(PULLED, "workflows", "w.yaml")} (missing on disk)`,
      damage: async (dir) => {
        await writeFileAt(join(dir, PULLED, "manifest.yaml"), "name: x\n");
        await writeLockfile(dir, [`${PULLED}/workflows/w.yaml`]);
      },
    },
    {
      name: "pulled extension absent",
      named: `${join(PULLED, "workflows", "w.yaml")} (missing on disk)`,
      damage: (dir) => writeLockfile(dir, [`${PULLED}/workflows/w.yaml`]),
    },
    {
      name: "source missing",
      named: "gone-source (missing on disk)",
      damage: (dir) => writeSource(dir, join(dirname(dir), "gone-source")),
    },
    {
      name: "source is a file",
      named: "source-file (cannot be parsed or read)",
      damage: async (dir) => {
        const path = join(dirname(dir), "source-file");
        await Deno.writeTextFile(path, "");
        await writeSource(dir, path);
      },
    },
    {
      name: "lockfile broken",
      named: "upstream_extensions.json",
      damage: (dir) => writeFileAt(lockfileOf(dir), "{"),
    },
  ];
  for (const { name, named, damage } of cases) {
    await withTempDir(async (root) => {
      const repoDir = join(root, "repo");
      await ensureDir(repoDir);
      await damage(repoDir);
      const dataRepo = openDataRepo(repoDir);
      const behaviorId = crypto.randomUUID();
      const type = ModelType.create("test/prune");
      await writeData(dataRepo, type, behaviorId, "state", 1);
      const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));
      assertEquals(
        (await deps.findOrphanedData()).map((o) => o.modelId),
        [behaviorId],
        name,
      );

      const id = crypto.randomUUID();
      await writeData(dataRepo, WORKFLOW_TYPE, id, "report", 2);
      await assertPruneRefuses(deps, [named]);
      assertEquals(
        (await dataRepo.listVersions(WORKFLOW_TYPE, id, "report")).length,
        2,
        name,
      );
    });
  }
});

Deno.test("Data Prune: a CI file in a source loaded whole does not stop the prune, a broken workflow beside it does", async () => {
  await withTempDir(async (root) => {
    const repoDir = join(root, "repo");
    const source = join(root, "flat");
    await ensureDir(repoDir);
    const keptId = crypto.randomUUID();
    const goneId = crypto.randomUUID();
    await writeFileAt(join(source, "w.yaml"), workflowText(keptId, "w"));
    await writeFileAt(
      join(source, ".github", "workflows", "ci.yml"),
      "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
    );
    await writeSource(repoDir, source);
    const dataRepo = openDataRepo(repoDir);
    for (const id of [keptId, goneId]) {
      await writeData(dataRepo, WORKFLOW_TYPE, id, "report", 1);
    }
    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));

    assertEquals(
      (await deps.findOrphanedData()).map((o) => o.modelId),
      [goneId],
    );

    await writeFileAt(join(source, "other.yaml"), CONFLICTED);
    await assertPruneRefuses(deps, [join("flat", "other.yaml")]);
  });
});

Deno.test("Data Prune: a missing source that supplies no workflows does not stop the prune", async () => {
  await withTempDir(async (root) => {
    const repoDir = join(root, "repo");
    await ensureDir(repoDir);
    await writeSource(repoDir, join(root, "gone-source"), "models");
    const id = crypto.randomUUID();
    await writeData(openDataRepo(repoDir), WORKFLOW_TYPE, id, "report", 1);

    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));

    assertEquals((await deps.findOrphanedData()).map((o) => o.modelId), [id]);
  });
});

Deno.test("Data Prune: extension files are not read when every report has an owner under workflows", async () => {
  await withTempDir(async (repoDir) => {
    const id = crypto.randomUUID();
    await writeFileAt(
      join(repoDir, "workflows", "workflow-w1.yaml"),
      workflowText(id, "w1"),
    );
    await writeData(openDataRepo(repoDir), WORKFLOW_TYPE, id, "report", 1);

    const tally = new PhaseTally(true);
    const orphans = await withDiagnosticTally(
      "output_search",
      tally,
      () =>
        createDataPruneDeps(repoDir, workflowSources(repoDir))
          .findOrphanedData(),
    );

    assertEquals(orphans, []);
    assertEquals(
      tally.attributes()["swamp.diagnostic.extension_workflow_walks"] ?? 0,
      0,
    );
  });
});

Deno.test("Data Prune: a damaged file under workflows refuses the prune, whether or not its name holds the id", async () => {
  const id = crypto.randomUUID();
  const damaged = [
    "id: [unclosed\nname: w1\n",
    CONFLICTED,
    `id: ${id}\nname: w1\nversion: 1\n`,
  ];
  for (const file of [`workflow-${id}.yaml`, "workflow-w1.yaml"]) {
    for (const content of damaged) {
      await withTempDir(async (repoDir) => {
        await writeFileAt(join(repoDir, "workflows", file), content);
        const dataRepo = openDataRepo(repoDir);
        await writeData(dataRepo, WORKFLOW_TYPE, id, "report", 2);
        const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));

        await assertPruneRefuses(deps, [join("workflows", file)]);
        assertEquals(
          (await dataRepo.listVersions(WORKFLOW_TYPE, id, "report")).length,
          2,
        );

        await writeFileAt(
          join(repoDir, "extensions", "workflows", "w.yaml"),
          workflowText(id, "w1"),
        );
        assertEquals(await deps.findOrphanedData(), []);
      });
    }
  }
});

Deno.test("Data Prune: a failed workflow lookup is raised when no file reads as damaged, never taken for an orphan", async () => {
  await withTempDir(async (repoDir) => {
    const id = crypto.randomUUID();
    const dataRepo = openDataRepo(repoDir);
    await writeData(dataRepo, WORKFLOW_TYPE, id, "report", 2);
    const findById = YamlWorkflowRepository.prototype.findById;
    YamlWorkflowRepository.prototype.findById = () =>
      Promise.reject(new Error("repaired meanwhile"));
    try {
      await assertRejects(
        () =>
          createDataPruneDeps(repoDir, workflowSources(repoDir))
            .deleteOrphanedData({ dryRun: false }),
        Error,
        "repaired meanwhile",
      );
    } finally {
      YamlWorkflowRepository.prototype.findById = findById;
    }
    assertEquals(
      (await dataRepo.listVersions(WORKFLOW_TYPE, id, "report")).length,
      2,
    );
  });
});

Deno.test("Data Prune: an extension's workflow file that lost its jobs section refuses the prune only for the id it declares", async () => {
  const places: {
    name: string;
    file: (root: string) => string;
    prepare?: (root: string) => Promise<void>;
  }[] = [
    {
      name: "own",
      file: (root) => join(root, "repo", "extensions", "workflows", "w.yaml"),
    },
    {
      name: "pulled",
      file: (root) => join(root, "repo", PULLED, "workflows", "w.yaml"),
      prepare: (root) =>
        writeLockfile(join(root, "repo"), [`${PULLED}/workflows/w.yaml`]),
    },
    {
      name: "source",
      file: (root) => join(root, "source", "extensions", "workflows", "w.yaml"),
      prepare: (root) => writeSource(join(root, "repo"), join(root, "source")),
    },
  ];
  for (const { name, file, prepare } of places) {
    await withTempDir(async (root) => {
      const repoDir = join(root, "repo");
      await ensureDir(repoDir);
      await prepare?.(root);
      const id = crypto.randomUUID();
      const otherId = crypto.randomUUID();
      const text = workflowText(id, "w");
      await writeFileAt(file(root), text.slice(0, text.indexOf("jobs:")));
      const dataRepo = openDataRepo(repoDir);
      await writeData(dataRepo, WORKFLOW_TYPE, otherId, "report", 1);
      const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));
      assertEquals(
        (await deps.findOrphanedData()).map((o) => o.modelId),
        [otherId],
        name,
      );

      await writeData(dataRepo, WORKFLOW_TYPE, id, "report", 2);
      await assertPruneRefuses(deps, [
        `${join("workflows", "w.yaml")} (has no jobs section)`,
      ]);
      assertEquals(
        (await dataRepo.listVersions(WORKFLOW_TYPE, id, "report")).length,
        2,
        name,
      );

      await writeFileAt(file(root), text);
      const pruned = await deps.deleteOrphanedData({ dryRun: false });
      assertEquals(pruned.reclaimedModels.map((m) => m.modelId), [otherId]);
    });
  }
});

Deno.test("Data Prune: in a source loaded whole, a file without jobs in a dot-folder keeps the reports of the id it declares", async () => {
  await withTempDir(async (root) => {
    const repoDir = join(root, "repo");
    const source = join(root, "flat");
    await ensureDir(repoDir);
    const id = crypto.randomUUID();
    await writeFileAt(join(source, ".cache", "w.yaml"), `id: ${id}\nname: w\n`);
    await writeFileAt(
      join(source, "top.yaml"),
      workflowText(crypto.randomUUID(), "top"),
    );
    await writeSource(repoDir, source);
    await writeData(openDataRepo(repoDir), WORKFLOW_TYPE, id, "report", 1);

    const deps = createDataPruneDeps(repoDir, workflowSources(repoDir));

    assertEquals(await deps.findOrphanedData(), []);
  });
});

Deno.test("data prune: a server that does not say what it left out is warned about, one that does is not (swamp-club#6615)", async () => {
  const pruneAgainst = async (reply: Record<string, unknown>) => {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { type, id } = JSON.parse(event.data as string);
          const payload = {
            data: {
              modelsReclaimed: 1,
              dataEntriesReclaimed: 1,
              versionsDeleted: 1,
              bytesReclaimed: 1,
              dryRun: false,
              reclaimedModels: [],
              walPagesTotal: 0,
              walPagesCheckpointed: 0,
              ...reply,
            },
          };
          socket.send(JSON.stringify({ type, id, payload }));
        };
        return response;
      },
    );
    const logs: string[] = [];
    await configure({
      sinks: { capture: ({ message }) => logs.push(message.join("")) },
      loggers: [
        { category: [], lowestLevel: "warning", sinks: ["capture"] },
        { category: ["logtape", "meta"], lowestLevel: "fatal", sinks: [] },
      ],
      reset: true,
    });
    const originalLog = console.log;
    console.log = () => {};
    try {
      await new Command()
        .globalOption("--json", "JSON output")
        .command("prune", dataPruneCommand)
        .parse([
          "prune",
          "--json",
          "--server",
          `ws://127.0.0.1:${server.addr.port}`,
          "--token",
          "test.token",
        ]);
    } finally {
      console.log = originalLog;
      await initializeLogging({ _reset: true });
      await server.shutdown();
    }
    return logs.join("\n").includes("does not tell whose data it prunes");
  };
  assertEquals(await pruneAgainst({}), true);
  assertEquals(await pruneAgainst({ leftOut: [] }), false);
});

Deno.test("data prune: each thing it leaves out is one line saying whose it is, without quoted prose (swamp-club#6615)", async () => {
  const logs: string[] = [];
  const format = textFormatter();
  await configure({
    sinks: { capture: (record) => logs.push(format(record).trimEnd()) },
    loggers: [
      { category: [], lowestLevel: "info", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "fatal", sinks: [] },
    ],
    reset: true,
  });
  const item = {
    type: ModelType.create("test/left"),
    modelName: "job",
    dataNames: ["out"],
    versionCount: 2,
    bytesReclaimed: 1,
  };
  try {
    renderDataPruneLeftOut(
      [
        {
          ...item,
          modelId: "a",
          reason: "recorded_by_others",
          recordedBy: ["user:bob"],
        },
        {
          ...item,
          modelId: "b",
          reason: "refused_create",
          recordedBy: ["user:ann"],
        },
      ] as unknown as Parameters<typeof renderDataPruneLeftOut>[0],
    );
  } finally {
    await initializeLogging({ _reset: true });
  }
  assertEquals(logs.length, 3);
  assertStringIncludes(logs[0], "Left out 2 orphaned behavior(s)");
  assertStringIncludes(logs[1], 'versions, recorded by "user:bob"');
  assertStringIncludes(logs[2], "2 versions. Its behavior was refused");
});
