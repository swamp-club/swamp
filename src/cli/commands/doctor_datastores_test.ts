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
  compareCatalogToDisk,
  findCatalogSurplus,
} from "../../libswamp/datastores/datastore_scans.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { Command } from "@cliffy/command";
import { join } from "@std/path";
import { ensureDirSync } from "@std/fs";
import { stringify as stringifyYaml } from "@std/yaml";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { SOLO_NAMESPACE } from "../../domain/data/namespace.ts";
import { Data } from "../../domain/data/data.ts";
import { DataQueryService } from "../../domain/data/data_query_service.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { DefaultDatastorePathResolver } from "../../infrastructure/persistence/default_datastore_path_resolver.ts";
import {
  catalogDbPath,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import {
  catalogCompletenessDataDir,
  clearCatalogSurplus,
  createV2IndexDamageRepairDeps,
  doctorDatastoresCommand,
  repairLostV3FormatMarker,
} from "./doctor_datastores.ts";
import type { CatalogRow } from "../../infrastructure/persistence/catalog_store.ts";
import { FileLock } from "../../infrastructure/persistence/file_lock.ts";
import { initializeV3Datastore } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { ensureSupportedDatastoreFormat } from "../../infrastructure/persistence/datastore_format_guard.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { UserError } from "../../domain/errors.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { walk } from "@std/fs";
import { createContext } from "../context.ts";
import { v2StoreFixture } from "../../infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import { FileSystemControlPlaneStore } from "../../infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { DATASTORE_FORMAT_MARKER_KEY } from "../../domain/datastore/datastore_format.ts";

function writeDataItem(
  repoDir: string,
  typeSegments: string[],
  modelId: string,
  dataName: string,
  index: number,
): void {
  const nameDir = join(
    repoDir,
    ".swamp",
    "data",
    ...typeSegments,
    modelId,
    dataName,
  );
  const versionDir = join(nameDir, "1");
  ensureDirSync(versionDir);
  Deno.writeTextFileSync(
    join(versionDir, "raw"),
    JSON.stringify({ hello: "world" }),
  );
  Deno.writeTextFileSync(
    join(versionDir, "metadata.yaml"),
    stringifyYaml({
      name: dataName,
      id: `00000000-0000-1000-8000-0000000002${String(index).padStart(2, "0")}`,
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "shows" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(join(nameDir, "latest"), "1");
}

function withFixture(
  fn: (repoDir: string, catalog: CatalogStore) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const repoDir = Deno.makeTempDirSync({ prefix: "swamp-doctor-catalog-" });
    const catalog = new CatalogStore(
      join(repoDir, ".swamp", "data", "_catalog.db"),
    );
    try {
      await fn(repoDir, catalog);
    } finally {
      catalog.close();
      try {
        Deno.removeSync(repoDir, { recursive: true });
      } catch {
        // Windows may still hold the SQLite handle; the temp dir is disposable.
      }
    }
  };
}

Deno.test(
  "compareCatalogToDisk: reports the shortfall for a model missing from the index",
  withFixture(async (repoDir, catalog) => {
    // a scoped type whose data names are bare integers, present on disk, absent
    // from the catalog
    for (const [i, name] of ["207333", "124364", "289324"].entries()) {
      writeDataItem(repoDir, ["@scope", "shows"], "model-001", name, i);
    }
    catalog.markPopulated();

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );

    const summary = await compareCatalogToDisk(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );

    assertEquals(summary.diskRecords, 3);
    assertEquals(summary.catalogRecords, 0);
    assertEquals(summary.shortfalls.length, 1);
    assertEquals(summary.shortfalls[0].typeNormalized, "@scope/shows");
    assertEquals(summary.shortfalls[0].diskRecords, 3);
    assertEquals(summary.shortfalls[0].catalogRecords, 0);
  }),
);

Deno.test(
  "compareCatalogToDisk: does not modify the catalog it is measuring",
  withFixture(async (repoDir, catalog) => {
    for (const [i, name] of ["207333", "124364"].entries()) {
      writeDataItem(repoDir, ["@scope", "shows"], "model-001", name, i);
    }
    catalog.markPopulated();

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );

    const rowsBefore = catalog.count();
    const populatedBefore = catalog.isPopulated();

    await compareCatalogToDisk(catalog, dataRepo, SOLO_NAMESPACE);

    // A diagnostic that triggers backfill repairs what it measures and then
    // reports health — the damaged state must survive being looked at.
    assertEquals(catalog.count(), rowsBefore);
    assertEquals(catalog.isPopulated(), populatedBefore);

    const second = await compareCatalogToDisk(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );
    assertEquals(second.shortfalls.length, 1);
  }),
);

Deno.test(
  "compareCatalogToDisk: a fully indexed catalog reports no shortfall",
  withFixture(async (repoDir, catalog) => {
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );

    for (const name of ["207333", "recommendations"]) {
      writeDataItem(repoDir, ["@scope", "shows"], "model-001", name, 0);
    }
    for (const record of await dataRepo.findAllGlobal()) {
      catalog.upsert({
        id: record.data.id,
        namespace: SOLO_NAMESPACE,
        type_normalized: record.modelType.normalized,
        model_id: record.modelId,
        model_name: "shows",
        data_name: record.data.name,
        version: 1,
        is_latest: 1,
        is_step_latest: 1,
        spec_name: "result",
        data_type: "resource",
        content_type: "application/json",
        lifetime: "infinite",
        garbage_collection: "10",
        lifecycle: "active",
        owner_type: "model-method",
        owner_ref: "test",
        streaming: 0,
        size: 0,
        created_at: "2026-01-01T00:00:00.000Z",
        tags: "{}",
        workflow_run_id: "",
        workflow_name: "",
        job_name: "",
        step_name: "",
        source: "",
      });
    }

    const summary = await compareCatalogToDisk(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );

    assertEquals(summary.diskRecords, 2);
    assertEquals(summary.catalogRecords, 2);
    assertEquals(summary.shortfalls.length, 0);
  }),
);

Deno.test(
  "compareCatalogToDisk: a catalog rebuilt over deleted and renamed-then-deleted resources reports no shortfall (swamp-club#3698)",
  withFixture(async (repoDir, catalog) => {
    // Written through another catalog, as another checkout or a catalog the
    // repair removed would have been; `catalog` starts empty.
    const writer = new CatalogStore(join(repoDir, "writer.db"));
    try {
      const repo = new FileSystemUnifiedDataRepository(
        repoDir,
        undefined,
        writer,
      );
      const type = ModelType.create("@scope/servers");
      const modelId = crypto.randomUUID();
      const tombstone = async (name: string) => {
        const latest = await repo.findByName(type, modelId, name);
        await repo.save(
          type,
          modelId,
          latest!.withDeletionMarker({ version: latest!.version + 1 }),
          new TextEncoder().encode("{}"),
        );
      };
      for (const name of ["kept", "deleted", "gamma"]) {
        await repo.save(
          type,
          modelId,
          Data.create({
            name,
            contentType: "application/json",
            lifetime: "infinite",
            garbageCollection: 10,
            tags: { type: "resource", modelName: "servers" },
            ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
          }),
          new TextEncoder().encode("{}"),
        );
      }
      await tombstone("deleted");
      await repo.rename(type, modelId, "gamma", "gamma2");
      await tombstone("gamma2");
    } finally {
      writer.close();
    }

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    await new DataQueryService(catalog, dataRepo).query("true");
    const summary = await compareCatalogToDisk(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );

    assertEquals(summary.diskRecords, 3);
    assertEquals(summary.catalogRecords, 3);
    assertEquals(summary.shortfalls, []);
  }),
);

function catalogRow(overrides: Partial<CatalogRow>): CatalogRow {
  return {
    id: crypto.randomUUID(),
    namespace: SOLO_NAMESPACE,
    type_normalized: "@scope/shows",
    model_id: "model-001",
    model_name: "shows",
    data_name: "gone",
    version: 1,
    is_latest: 1,
    is_step_latest: 1,
    spec_name: "result",
    data_type: "resource",
    content_type: "application/json",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: "model-method",
    owner_ref: "test",
    streaming: 0,
    size: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: "{}",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
    ...overrides,
  };
}

function saveData(
  repo: FileSystemUnifiedDataRepository,
  type: ModelType,
  modelId: string,
  name: string,
): Promise<unknown> {
  return repo.save(
    type,
    modelId,
    Data.create({
      name,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource", modelName: "events" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
    }),
    new TextEncoder().encode("{}"),
  );
}

Deno.test(
  "compareCatalogToDisk: reports the surplus a type moved by hand leaves behind, only when asked",
  withFixture(async (repoDir, catalog) => {
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const oldType = ModelType.create("@old/events");
    const modelId = crypto.randomUUID();
    for (const name of ["alpha", "beta", "gamma"]) {
      await saveData(dataRepo, oldType, modelId, name);
    }
    await dataRepo.rename(oldType, modelId, "gamma", "delta");
    const query = new DataQueryService(catalog, dataRepo);
    await query.query("true");

    const dataDir = join(repoDir, ".swamp", "data");
    ensureDirSync(join(dataDir, "@new"));
    Deno.renameSync(
      join(dataDir, "@old", "events"),
      join(dataDir, "@new", "events"),
    );
    catalog.invalidate();
    await query.query("true");

    const summary = await compareCatalogToDisk(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
      { surplus: true },
    );
    assertEquals(summary.shortfalls, []);
    // alpha, beta and delta by their rows, gamma by its rename forward
    assertEquals(summary.surplus, [
      { typeNormalized: "@old/events", dataNames: 4, catalogRecords: 3 },
    ]);

    const unasked = await compareCatalogToDisk(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );
    assertEquals(unasked.surplus, []);
  }),
);

Deno.test(
  "findCatalogSurplus: keeps names with unreadable metadata, empty name directories, pending names and other namespaces' rows",
  withFixture(async (repoDir, catalog) => {
    const modelDir = join(
      repoDir,
      ".swamp",
      "data",
      "@scope",
      "shows",
      "model-001",
    );
    writeDataItem(repoDir, ["@scope", "shows"], "model-001", "live", 0);
    ensureDirSync(join(modelDir, "unreadable", "1"));
    Deno.writeTextFileSync(
      join(modelDir, "unreadable", "1", "metadata.yaml"),
      ":\n- [",
    );
    Deno.writeTextFileSync(join(modelDir, "unreadable", "latest"), "1");
    ensureDirSync(join(modelDir, "empty"));

    for (const data_name of ["live", "unreadable", "empty", "gone"]) {
      catalog.upsert(catalogRow({ data_name }));
    }
    catalog.upsert(catalogRow({ data_name: "gone", version: 2 }));
    catalog.upsert(
      catalogRow({
        data_name: "in-flight",
        is_pending: 1,
        pending_pid: 1,
        pending_host: "h",
      }),
    );
    catalog.upsert(catalogRow({ namespace: "other", data_name: "elsewhere" }));

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const { surplus, names } = await findCatalogSurplus(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );

    assertEquals(names.map((n) => n.data_name), ["gone"]);
    assertEquals(surplus, [
      { typeNormalized: "@scope/shows", dataNames: 1, catalogRecords: 2 },
    ]);
  }),
);

Deno.test(
  "findCatalogSurplus: a name under a model directory the walk skips, its metadata missing, is not surplus",
  withFixture(async (repoDir, catalog) => {
    writeDataItem(repoDir, ["@scope", "shows"], "model-001", "orphaned", 0);
    Deno.removeSync(
      join(
        repoDir,
        ".swamp",
        "data",
        "@scope",
        "shows",
        "model-001",
        "orphaned",
        "1",
        "metadata.yaml",
      ),
    );
    catalog.upsert(catalogRow({ data_name: "orphaned" }));
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );

    const { names } = await findCatalogSurplus(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );
    assertEquals(names, []);
  }),
);

Deno.test(
  "clearCatalogSurplus: removes only surplus names under the datastore lock and keeps foreign rows and the populated mark",
  withFixture(async (repoDir, catalog) => {
    writeDataItem(repoDir, ["@scope", "shows"], "model-001", "live", 0);
    catalog.upsert(catalogRow({ data_name: "live" }));
    catalog.upsert(catalogRow({ data_name: "gone", version: 1, is_latest: 0 }));
    catalog.upsert(catalogRow({ data_name: "gone", version: 2 }));
    catalog.upsert(catalogRow({ namespace: "other", data_name: "elsewhere" }));
    catalog.markPopulated();

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const datastorePath = join(repoDir, ".swamp");
    const removed = await clearCatalogSurplus(
      { catalogStore: catalog, dataRepo, namespace: SOLO_NAMESPACE },
      { type: "filesystem", path: datastorePath },
    );

    assertEquals(removed, [
      { typeNormalized: "@scope/shows", dataNames: 1, catalogRecords: 2 },
    ]);
    assertEquals(
      catalog.dataNameCounts(SOLO_NAMESPACE).map((n) => n.data_name),
      ["live"],
    );
    assertEquals(
      catalog.dataNameCounts("other").map((n) => n.data_name),
      ["elsewhere"],
    );
    assertEquals(catalog.isPopulated(), true);

    const after = new FileLock(datastorePath, { maxWaitMs: 1000 });
    await after.acquire();
    await after.release();
  }),
);

Deno.test(
  "clearCatalogSurplus: keeps a name that reached disk after the preview counted it",
  withFixture(async (repoDir, catalog) => {
    catalog.upsert(catalogRow({ data_name: "late" }));
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const preview = await findCatalogSurplus(catalog, dataRepo, SOLO_NAMESPACE);
    assertEquals(preview.names.map((n) => n.data_name), ["late"]);

    writeDataItem(repoDir, ["@scope", "shows"], "model-001", "late", 0);
    const removed = await clearCatalogSurplus(
      { catalogStore: catalog, dataRepo, namespace: SOLO_NAMESPACE },
      { type: "filesystem", path: join(repoDir, ".swamp") },
    );

    assertEquals(removed, []);
    assertEquals(
      catalog.dataNameCounts(SOLO_NAMESPACE).map((n) => n.data_name),
      ["late"],
    );
  }),
);

Deno.test("catalogCompletenessDataDir: is the repo's .swamp/data for the default datastore", () => {
  const repoDir = join("/repo");
  const resolver = new DefaultDatastorePathResolver(repoDir, {
    type: "filesystem",
    path: join(repoDir, ".swamp"),
  });
  assertEquals(
    catalogCompletenessDataDir(resolver),
    join(repoDir, ".swamp", "data"),
  );
});

Deno.test("catalogCompletenessDataDir: is the external path's data dir", () => {
  const external = join("/mnt", "nas", "store");
  const resolver = new DefaultDatastorePathResolver(join("/repo"), {
    type: "filesystem",
    path: external,
  });
  assertEquals(catalogCompletenessDataDir(resolver), join(external, "data"));
});

Deno.test("catalogCompletenessDataDir: includes the namespace", () => {
  const external = join("/mnt", "nas", "store");
  const resolver = new DefaultDatastorePathResolver(join("/repo"), {
    type: "filesystem",
    path: external,
    namespace: "team-a",
  });
  assertEquals(
    catalogCompletenessDataDir(resolver),
    join(external, "team-a", "data"),
  );
});

Deno.test("catalogCompletenessDataDir: is the cache's data dir for an extension datastore", () => {
  const cachePath = join("/home", "u", ".swamp", "repos", "id");
  const resolver = new DefaultDatastorePathResolver(join("/repo"), {
    type: "@swamp/s3-datastore",
    config: {},
    datastorePath: "s3://bucket",
    cachePath,
  });
  assertEquals(catalogCompletenessDataDir(resolver), join(cachePath, "data"));
});

Deno.test(
  "compareCatalogToDisk: reports the shortfall for records on an external datastore",
  withFixture(async (repoDir, catalog) => {
    // The records live on the external path; the local .swamp/data holds
    // only the catalog, which claims to be fully built and holds nothing.
    const externalParent = join(repoDir, "nas");
    for (const [i, name] of ["one", "two"].entries()) {
      writeDataItem(externalParent, ["command", "shell"], "model-001", name, i);
    }
    catalog.markPopulated();
    const resolver = new DefaultDatastorePathResolver(repoDir, {
      type: "filesystem",
      path: join(externalParent, ".swamp"),
    });

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      catalogCompletenessDataDir(resolver),
      catalog,
    );
    const summary = await compareCatalogToDisk(
      catalog,
      dataRepo,
      SOLO_NAMESPACE,
    );

    assertEquals(summary.diskRecords, 2);
    assertEquals(summary.catalogRecords, 0);
    assertEquals(summary.shortfalls.length, 1);
  }),
);

async function captureLogs(fn: () => Promise<unknown>): Promise<string> {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return lines.join("\n");
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for await (const entry of Deno.readDir(dir)) {
    files[entry.name] = entry.isFile
      ? Array.from(await Deno.readFile(join(dir, entry.name))).join(",")
      : "dir";
  }
  return files;
}

async function withV3Repo(
  format: 2 | 3 | undefined,
  fn: (repoDir: string, datastorePath: string) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-doctor-marker-" });
  try {
    const datastorePath = join(repoDir, "ds");
    await initializeV3Datastore(datastorePath, "test");
    await new RepoMarkerRepository().write(RepoPath.create(repoDir), {
      swampVersion: "0.0.0",
      initializedAt: new Date().toISOString(),
      repoId: crypto.randomUUID(),
      datastore: {
        type: "filesystem",
        path: datastorePath,
        ...(format !== undefined ? { format } : {}),
      },
    });
    await withMockedEnv(
      { SWAMP_DATASTORE: undefined },
      () => fn(repoDir, datastorePath),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

Deno.test("repairLostV3FormatMarker: previews a lost marker opening nothing, then restores it with -y (swamp-club#3617)", async () => {
  await withV3Repo(3, async (repoDir, datastorePath) => {
    const markerPath = join(datastorePath, "datastore-format.json");
    for (const lost of [undefined, "", "\0\0\0\0"]) {
      await Deno.remove(markerPath).catch(() => {});
      if (lost !== undefined) await Deno.writeTextFile(markerPath, lost);
      const refusal = await assertRejects(() =>
        ensureSupportedDatastoreFormat(repoDir, {
          type: "filesystem",
          path: datastorePath,
          format: 3,
        })
      );
      const before = await snapshot(datastorePath);
      let status: string | undefined;
      const preview = await captureLogs(async () => {
        status = await repairLostV3FormatMarker(
          repoDir,
          refusal,
          "json",
          false,
        );
      });
      assertEquals(status, "preview");
      assertEquals(JSON.parse(preview), {
        status: "format_marker_preview",
        datastorePath,
        markerPath,
        marker: lost === undefined ? "absent" : "blank",
      });
      assertEquals(await snapshot(datastorePath), before);

      const restored = await captureLogs(async () => {
        status = await repairLostV3FormatMarker(
          repoDir,
          refusal,
          "json",
          true,
        );
      });
      assertEquals(status, "pass");
      assertEquals(JSON.parse(restored).status, "format_marker_restored");
      assertEquals(
        await ensureSupportedDatastoreFormat(repoDir, {
          type: "filesystem",
          path: datastorePath,
          format: 3,
        }),
        "v3",
      );
    }
  });
});

Deno.test("repairLostV3FormatMarker: leaves every other refusal to be rethrown unchanged (swamp-club#3617)", async () => {
  await withV3Repo(undefined, async (repoDir, datastorePath) => {
    await Deno.remove(join(datastorePath, "datastore-format.json"));
    const refusal = await assertRejects(() =>
      ensureSupportedDatastoreFormat(repoDir, {
        type: "filesystem",
        path: datastorePath,
      })
    );
    assertEquals(
      await repairLostV3FormatMarker(repoDir, refusal, "json", true),
      undefined,
    );
    assertEquals(
      (await snapshot(datastorePath))["datastore-format.json"],
      undefined,
    );
  });
  await withV3Repo(3, async (repoDir) => {
    for (
      const error of [
        new UserError("mismatch", "datastore_format_mismatch"),
        new UserError("other", "validation_failed"),
        new Error("boom"),
      ]
    ) {
      assertEquals(
        await repairLostV3FormatMarker(repoDir, error, "json", true),
        undefined,
      );
    }
  });
});

Deno.test("doctor datastores: --salvage is refused without --repair, and against a server, before anything runs (swamp-club#5885)", async () => {
  await initializeLogging({});
  const doctor = (...args: string[]) =>
    new Command()
      .throwErrors()
      .command("datastores", doctorDatastoresCommand)
      .parse(["datastores", ...args]);
  await assertRejects(
    () => doctor("--salvage"),
    UserError,
    "The --salvage flag requires --repair.",
  );
  await assertRejects(
    () =>
      doctor(
        "--repair",
        "--salvage",
        "--server",
        "http://127.0.0.1:1",
      ),
    UserError,
    "not through a server",
  );
});

Deno.test("doctor datastores --repair: a v3 datastore whose marker was lost is refused, previewed under --repair, and restored with -y, in log and json modes (swamp-club#3617)", async () => {
  await initializeLogging({});
  for (const json of [false, true]) {
    await withV3Repo(3, async (repoDir, datastorePath) => {
      const markerPath = join(datastorePath, "datastore-format.json");
      await Deno.remove(markerPath);
      const doctor = (...args: string[]) =>
        captureLogs(() =>
          new Command()
            .globalOption("--json", "JSON output")
            .command("datastores", doctorDatastoresCommand)
            .parse([
              "datastores",
              "--repo-dir",
              repoDir,
              ...args,
              ...(json ? ["--json"] : []),
            ])
        );

      await assertRejects(() => doctor(), UserError);

      const before = await snapshot(datastorePath);
      const preview = await doctor("--repair");
      assertEquals(await snapshot(datastorePath), before);
      if (json) {
        assertEquals(JSON.parse(preview), {
          status: "format_marker_preview",
          datastorePath,
          markerPath,
          marker: "absent",
        });
      } else {
        assertStringIncludes(preview, "Lost datastore format marker:");
        assertStringIncludes(preview, `${markerPath} is missing`);
      }

      const restored = await doctor("--repair", "-y");
      if (json) {
        assertEquals(JSON.parse(restored).status, "format_marker_restored");
      } else {
        assertStringIncludes(restored, "Datastore format marker restored:");
        assertStringIncludes(
          restored,
          "Run `swamp doctor datastores` to check the datastore.",
        );
      }
      assertEquals(
        await ensureSupportedDatastoreFormat(repoDir, {
          type: "filesystem",
          path: datastorePath,
          format: 3,
        }),
        "v3",
      );
    });
  }
});

async function withV2Repo(
  namespace: string | undefined,
  fn: (repoDir: string, datastorePath: string) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-doctor-repair-" });
  try {
    const datastorePath = join(repoDir, "ds");
    await Deno.mkdir(datastorePath);
    await new RepoMarkerRepository().write(RepoPath.create(repoDir), {
      swampVersion: "0.0.0",
      initializedAt: new Date().toISOString(),
      repoId: crypto.randomUUID(),
      datastore: {
        type: "filesystem",
        path: datastorePath,
        ...(namespace !== undefined ? { namespace } : {}),
      },
    });
    await withMockedEnv(
      { SWAMP_DATASTORE: undefined },
      () => fn(repoDir, datastorePath),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

function repair(repoDir: string, ...args: string[]): Promise<string> {
  return captureLogs(() =>
    new Command()
      .globalOption("--json", "JSON output")
      .command("datastores", doctorDatastoresCommand)
      .parse(["datastores", "--repo-dir", repoDir, "--repair", ...args])
  );
}

Deno.test("doctor datastores --repair --json: prints every stage's result as one JSON document, before and after -y (swamp-club#4011)", async () => {
  await initializeLogging({});
  await withV2Repo(undefined, async (repoDir) => {
    const expected = {
      unmigrated: null,
      v2IndexDamage: { status: "v2_index_damage_not_needed" },
      unreadableVersions: { status: "unreadable_versions_not_needed" },
      catalog: { status: "catalog_not_needed" },
      duplicateLatest: { status: "duplicate_latest_not_needed" },
      unpushed: null,
      contamination: null,
    };
    assertEquals(JSON.parse(await repair(repoDir, "--json")), expected);
    assertEquals(JSON.parse(await repair(repoDir, "-y", "--json")), expected);
  });
});

Deno.test("doctor datastores --repair --json: a namespaced datastore's unmigrated stage lands in the same document (swamp-club#4011)", async () => {
  await initializeLogging({});
  await withV2Repo("team", async (repoDir) => {
    assertEquals(JSON.parse(await repair(repoDir, "-y", "--json")), {
      unmigrated: { status: "unmigrated_not_needed" },
      v2IndexDamage: { status: "v2_index_damage_not_needed" },
      unreadableVersions: { status: "unreadable_versions_not_needed" },
      catalog: { status: "catalog_not_needed" },
      duplicateLatest: { status: "duplicate_latest_not_needed" },
      unpushed: null,
      contamination: null,
    });
  });
});

Deno.test("doctor datastores --repair: log mode prints each stage's line and no JSON (swamp-club#4011)", async () => {
  await initializeLogging({});
  await withV2Repo("team", async (repoDir) => {
    const out = await repair(repoDir, "-y");
    assertStringIncludes(out, "No root-level unmigrated data found.");
    assertStringIncludes(out, "Catalog index matches data on disk.");
    assertStringIncludes(out, "No duplicate is_latest flags found.");
    assertEquals(out.includes("{"), false);
  });
});

Deno.test("doctor datastores --repair -y: closes every catalog connection before it returns, so a later stage can remove the file on Windows", async () => {
  await initializeLogging({});
  await withV2Repo(undefined, async (repoDir) => {
    await repair(repoDir, "-y");
    const dbPath = catalogDbPath(repoDir);
    const exists = (path: string) =>
      Deno.stat(path).then(() => true, (error) => {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      });
    assertEquals(await exists(dbPath), true);
    // Only an unclosed connection leaves a WAL sidecar; POSIX hides it otherwise.
    assertEquals(await exists(`${dbPath}-wal`), false);
    assertEquals(await exists(`${dbPath}-shm`), false);
  });
});

Deno.test("doctor datastores --repair --json: a stage that fails still leaves the finished stages as one document (swamp-club#4011)", async () => {
  await initializeLogging({});
  await withV2Repo("team", async (repoDir, datastorePath) => {
    const resolver = new DefaultDatastorePathResolver(repoDir, {
      type: "filesystem",
      path: datastorePath,
      namespace: "team",
    });
    // a directory where SQLite expects the catalog's rollback journal makes the
    // first stage that opens the catalog (the unreadable-version stage) throw
    // after the unmigrated stage has reported
    const journal = `${catalogDbPath(repoDir, resolver)}-journal`;
    await Deno.mkdir(join(journal, "held"), { recursive: true });

    const originalLog = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => {
      lines.push(args.map((a) => String(a)).join(" "));
    };
    let thrown: unknown;
    try {
      await new Command()
        .globalOption("--json", "JSON output")
        .command("datastores", doctorDatastoresCommand)
        .parse([
          "datastores",
          "--repo-dir",
          repoDir,
          "--repair",
          "-y",
          "--json",
        ]);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    assertEquals(thrown instanceof Error, true);
    const out = lines.join("\n");
    assertEquals(JSON.parse(out), {
      unmigrated: { status: "unmigrated_not_needed" },
      v2IndexDamage: { status: "v2_index_damage_not_needed" },
      unreadableVersions: null,
      catalog: null,
      duplicateLatest: null,
      unpushed: null,
      contamination: null,
    });
  });
});

async function writeUnreadableLatest(
  repoDir: string,
  datastorePath: string,
  namespace?: string,
): Promise<{ modelId: string; nameDir: string }> {
  const resolver = new DefaultDatastorePathResolver(repoDir, {
    type: "filesystem",
    path: datastorePath,
    ...(namespace !== undefined ? { namespace } : {}),
  });
  const catalog = new CatalogStore(catalogDbPath(repoDir, resolver));
  const modelId = crypto.randomUUID();
  const type = ModelType.create("@test/spec");
  try {
    const repo = new FileSystemUnifiedDataRepository(
      repoDir,
      resolver.resolvePath("data"),
      catalog,
      undefined,
      undefined,
      namespaceFromResolver(resolver),
    );
    for (let i = 1; i <= 3; i++) {
      await repo.save(
        type,
        modelId,
        Data.create({
          name: "state",
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource", modelName: "spec" },
          ownerDefinition: { ownerType: "manual", ownerRef: "test" },
        }),
        new TextEncoder().encode(JSON.stringify({ stageId: `s${i}` })),
      );
    }
    const nameDir = join(repo.getPath(type, modelId, "state", 3), "..");
    await Deno.writeFile(join(nameDir, "3", "raw"), new Uint8Array());
    await Deno.writeFile(join(nameDir, "3", "metadata.yaml"), new Uint8Array());
    return { modelId, nameDir };
  } finally {
    catalog.close();
  }
}

function doctorJson(repoDir: string): Promise<string> {
  return captureLogs(() =>
    new Command()
      .globalOption("--json", "JSON output")
      .command("datastores", doctorDatastoresCommand)
      .parse(["datastores", "--repo-dir", repoDir, "--json"])
  );
}

Deno.test("doctor datastores: a format 2 filesystem datastore runs the unreadable_versions check (swamp-club#3955)", async () => {
  await initializeLogging({});
  await withV2Repo(undefined, async (repoDir) => {
    const report = JSON.parse(await doctorJson(repoDir));
    const check = report.healthFindings.find((
      f: { check: string },
    ) => f.check === "unreadable_versions");
    assertEquals(check?.passed, true);
    assertEquals(report.unreadableVersionsFinding, null);
  });
});

Deno.test("doctor datastores --repair -y: rolls an unreadable latest version back before the catalog repair runs (swamp-club#3955)", async () => {
  await initializeLogging({});
  await withV2Repo(undefined, async (repoDir, datastorePath) => {
    const { nameDir } = await writeUnreadableLatest(repoDir, datastorePath);

    const preview = await repair(repoDir, "--json");
    const planned = JSON.parse(preview).unreadableVersions;
    assertEquals(planned.status, "unreadable_versions_preview");
    assertEquals(planned.records[0].removeVersions, [3]);
    assertEquals(planned.records[0].becomesLatest, 2);
    assertEquals(await Deno.readTextFile(join(nameDir, "latest")), "3");

    const out = await repair(repoDir, "-y");
    assertStringIncludes(out, "Unreadable data versions rolled back:");
    assert(
      out.indexOf("Scanning for unreadable data versions") <
        out.indexOf("Comparing the catalog index"),
      out,
    );
    assertEquals(await Deno.readTextFile(join(nameDir, "latest")), "2");
    let gone = false;
    try {
      await Deno.stat(join(nameDir, "3"));
    } catch (error) {
      gone = error instanceof Deno.errors.NotFound;
    }
    assertEquals(gone, true);

    const report = JSON.parse(await doctorJson(repoDir));
    assertEquals(report.overallStatus, "pass");
  });
});

Deno.test("doctor datastores --repair -y --salvage: a name whose every version lost its metadata is salvaged whole before the later stage removes it, namespaced or not (swamp-club#6228)", async () => {
  await initializeLogging({});
  for (const namespace of [undefined, "team"]) {
    await withV2Repo(namespace, async (repoDir, datastorePath) => {
      const { nameDir } = await writeUnreadableLatest(
        repoDir,
        datastorePath,
        namespace,
      );
      await Deno.writeTextFile(join(nameDir, "3", "raw"), "third");
      const raws = new Map<string, string>();
      for (const version of ["1", "2", "3"]) {
        await Deno.remove(join(nameDir, version, "metadata.yaml"));
        raws.set(
          version,
          await Deno.readTextFile(join(nameDir, version, "raw")),
        );
      }
      const salvageRoot = swampPath(repoDir, "salvaged-v2-data");

      const losing = JSON.parse(await repair(repoDir, "--json"));
      assertEquals(losing.unreadableVersions.records[0].unsalvagedVersions, [
        3,
        2,
        1,
      ]);
      const preview = JSON.parse(
        await repair(repoDir, "--salvage", "--json"),
      );
      assertEquals(preview.v2IndexDamage.unrepairable.length, 1);
      assertEquals(
        preview.unreadableVersions.records[0].salvageVersions,
        [3, 2, 1],
      );
      assertEquals(
        await Deno.stat(salvageRoot).then(() => true, () => false),
        false,
      );

      const done = JSON.parse(
        await repair(repoDir, "-y", "--salvage", "--json"),
      );
      const { salvaged, versionsRemoved } = done.unreadableVersions.result;
      assertEquals(versionsRemoved, 3);
      assertEquals(salvaged.length, 3);
      // doctor reports resolved paths; macOS's temp folder is behind a symlink
      const realRoot = await Deno.realPath(salvageRoot);
      for (const { version, destination } of salvaged) {
        assert(destination.startsWith(realRoot), destination);
        assertEquals(
          await Deno.readTextFile(join(destination, "raw")),
          raws.get(String(version)),
        );
        const manifest = JSON.parse(
          await Deno.readTextFile(join(destination, "manifest.json")),
        );
        assertEquals(manifest.datastore, {
          type: "filesystem",
          ...(namespace !== undefined ? { namespace } : {}),
        });
      }
    });
  }
});

async function withLaggingV2Store(
  fn: (repoDir: string, datastoreRoot: string, latest: string) => Promise<void>,
): Promise<void> {
  await using store = await v2StoreFixture(
    [100, 200, 300].map((bytes) => ({
      kind: "save" as const,
      model: 0,
      name: 0,
      bytes,
      keep: 10,
    })),
  );
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "0.0.0",
    initializedAt: new Date().toISOString(),
    repoId: crypto.randomUUID(),
  });
  let latest: string | undefined;
  for await (
    const entry of walk(join(store.datastoreRoot, "data"), {
      match: [/latest$/],
    })
  ) {
    if (entry.isFile) latest = entry.path;
  }
  await Deno.writeTextFile(latest!, "2");
  await withMockedEnv(
    { SWAMP_DATASTORE: undefined },
    () => fn(store.repoDir, store.datastoreRoot, latest!),
  );
}

Deno.test("createV2IndexDamageRepairDeps: on a filesystem datastore the scan finds a lagging marker and the repair moves it under the model locks (swamp-club#5827)", async () => {
  await initializeLogging({});
  await withLaggingV2Store(async (repoDir, _root, latest) => {
    const deps = await createV2IndexDamageRepairDeps(
      repoDir,
      createContext({}),
    );
    assertEquals(deps.unsupported, undefined);
    const plan = await deps.scan();
    assertEquals(
      plan.repairs.map((r) => [r.latestFrom, r.becomesLatest]),
      [[2, 3]],
    );
    assertEquals(await deps.writeRefusal(), undefined);
    const moved = await deps.underModelLocks(
      plan.repairs,
      async (ops) => {
        const [repair] = (await ops.scan()).repairs;
        return await ops.repair(repair);
      },
    );
    assertEquals(moved, 3);
    assertEquals((await Deno.readTextFile(latest)).trim(), "3");
  });
});

Deno.test("createV2IndexDamageRepairDeps: a fresh serve heartbeat or a migrating format marker refuses the write (swamp-club#5827)", async () => {
  await initializeLogging({});
  await withLaggingV2Store(async (repoDir, datastoreRoot) => {
    const deps = await createV2IndexDamageRepairDeps(
      repoDir,
      createContext({}),
    );
    const checkout = new FileSystemControlPlaneStore(swampPath(repoDir));
    await checkout.put(
      "heartbeats/serve-1",
      new TextEncoder().encode(
        JSON.stringify({ heartbeatAt: new Date().toISOString() }),
      ),
    );
    assertStringIncludes(
      (await deps.writeRefusal()) ?? "",
      "heartbeats/serve-1",
    );
    await checkout.delete("heartbeats/serve-1");
    assertEquals(await deps.writeRefusal(), undefined);
    await new FileSystemControlPlaneStore(datastoreRoot).put(
      DATASTORE_FORMAT_MARKER_KEY,
      new TextEncoder().encode(
        JSON.stringify({
          format: 2,
          migrating: { startedAt: "2026-12-14T00:00:00Z", host: "h" },
        }),
      ),
    );
    assert((await deps.writeRefusal()) !== undefined);
  });
});
