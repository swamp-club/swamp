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

import { assertEquals } from "@std/assert";
import { ensureDir, exists, walk } from "@std/fs";
import { basename, dirname, join, relative, SEPARATOR } from "@std/path";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  datastoreNamespaceMigrate,
  INFRASTRUCTURE_FILES,
  type NamespaceMigrateDeps,
  type NamespaceMigrateEvent,
} from "../src/libswamp/datastores/namespace_migrate.ts";
import { collect } from "../src/libswamp/testing.ts";
import { DEFAULT_DATASTORE_SUBDIRS } from "../src/domain/datastore/datastore_config.ts";
import {
  dirContents,
  dirHasFiles,
  findFileCollisions,
  mergeDirInto,
  removeCatalogFiles,
} from "../src/infrastructure/persistence/directory_merge.ts";
import {
  listNamespaceManifests,
  removeNamespaceManifest,
  writeNamespaceManifest,
} from "../src/infrastructure/persistence/namespace_manifest.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import {
  catalogDbPath,
} from "../src/infrastructure/persistence/repository_factory.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-migrate-" });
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

async function countFiles(dir: string): Promise<number> {
  let count = 0;
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isFile) count++;
      if (entry.isDirectory) count += await countFiles(join(dir, entry.name));
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return 0;
    throw e;
  }
  return count;
}

async function dirExists(path: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return stat.isDirectory;
  } catch {
    return false;
  }
}

async function dirSize(
  path: string,
  ignore: (name: string) => boolean = () => false,
): Promise<{ fileCount: number; totalBytes: number }> {
  let fileCount = 0;
  let totalBytes = 0;
  try {
    for await (const entry of Deno.readDir(path)) {
      if (entry.isFile && !ignore(entry.name)) {
        fileCount++;
        const stat = await Deno.stat(join(path, entry.name));
        totalBytes += stat.size;
      }
      if (entry.isDirectory) {
        const sub = await dirSize(join(path, entry.name), ignore);
        fileCount += sub.fileCount;
        totalBytes += sub.totalBytes;
      }
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      return { fileCount: 0, totalBytes: 0 };
    }
    throw e;
  }
  return { fileCount, totalBytes };
}

function buildDeps(
  dsPath: string,
  namespace: string,
  catalogStore: CatalogStore,
  directories: readonly string[] = DEFAULT_DATASTORE_SUBDIRS,
  liveCatalogDir: string = join(dsPath, "data"),
  isCheckoutLocal = false,
): NamespaceMigrateDeps {
  return {
    isCheckoutLocal,
    dirHasFiles: async (path, ignore) =>
      await dirExists(path) && await dirHasFiles(path, ignore),
    getDatastorePath: () => dsPath,
    getNamespace: () => namespace,
    getDatastoreDirectories: () => directories,
    dirExists,
    dirHasDataFiles: async (path: string) => {
      if (!(await dirExists(path))) return false;
      for await (const entry of Deno.readDir(path)) {
        if (!INFRASTRUCTURE_FILES.has(entry.name)) return true;
      }
      return false;
    },
    dirContents: (path: string) => dirContents(path),
    dirSize,
    renameDir: (source: string, destination: string) =>
      Deno.rename(source, destination),
    findFileCollisions,
    compareFiles: async (a: string, b: string) => {
      try {
        const [aBytes, bBytes] = await Promise.all([
          Deno.readFile(a),
          Deno.readFile(b),
        ]);
        if (aBytes.length !== bBytes.length) return false;
        for (let i = 0; i < aBytes.length; i++) {
          if (aBytes[i] !== bBytes[i]) return false;
        }
        return true;
      } catch {
        return false;
      }
    },
    removeFile: (path: string) => Deno.remove(path),
    mergeDirInto,
    ensureDir: (path: string) => ensureDir(path),
    removeOrphanedCatalogFiles: (namespaceDataDir: string) =>
      removeCatalogFiles(namespaceDataDir, liveCatalogDir),
    invalidateCatalog: () => catalogStore.invalidate(),
    markDirtyBulk: () => Promise.resolve(),
    removeNamespaceManifest: (ns: string) =>
      removeNamespaceManifest(dsPath, ns),
    listLocalNamespaces: async () => {
      const manifests = await listNamespaceManifests(dsPath);
      return manifests.map((m) => m.namespace);
    },
    isExtensionDatastore: false,
  };
}

Deno.test("namespace migrate: full round-trip solo → namespaced → solo", async () => {
  await withTempDir(async (root) => {
    const repoDir = join(root, "repo");
    const dsPath = join(root, "ds");
    const namespace = "infra";

    await ensureDir(join(repoDir, ".swamp"));
    await ensureDir(dsPath);

    const testContent = '{"test": true}';
    for (const subdir of ["data", "outputs", "audit"]) {
      const dir = join(dsPath, subdir, "test-model", "v1");
      await ensureDir(dir);
      await Deno.writeTextFile(join(dir, "raw"), testContent);
    }

    await writeNamespaceManifest(dsPath, namespace, "repo-1");

    const soloFileCount = await countFiles(dsPath);
    assertEquals(soloFileCount, 4);

    const catalogPath = catalogDbPath(repoDir);
    const catalogStore = new CatalogStore(catalogPath);

    try {
      const ctx = createLibSwampContext({});

      const fwdDeps = buildDeps(dsPath, namespace, catalogStore);
      const fwdEvents = await collect<NamespaceMigrateEvent>(
        datastoreNamespaceMigrate(ctx, fwdDeps, {
          confirm: true,
          reverse: false,
        }),
      );

      const fwdPreview = fwdEvents.find((e) => e.kind === "preview");
      assertEquals(fwdPreview?.kind, "preview");
      if (fwdPreview?.kind === "preview") {
        assertEquals(fwdPreview.data.directories.length, 3);
        assertEquals(fwdPreview.data.totalFiles, 3);
      }

      const fwdCompleted = fwdEvents.find((e) => e.kind === "completed");
      assertEquals(fwdCompleted?.kind, "completed");
      if (fwdCompleted?.kind === "completed") {
        assertEquals(fwdCompleted.data.migratedDirectories.length, 3);
      }

      for (const subdir of ["data", "outputs", "audit"]) {
        assertEquals(
          await dirExists(join(dsPath, namespace, subdir)),
          true,
          `${subdir} should exist at namespaced path`,
        );
        assertEquals(
          await dirExists(join(dsPath, subdir)),
          false,
          `${subdir} should NOT exist at solo path`,
        );
        const content = await Deno.readTextFile(
          join(dsPath, namespace, subdir, "test-model", "v1", "raw"),
        );
        assertEquals(content, testContent);
      }

      const dryDeps = buildDeps(dsPath, namespace, catalogStore);
      const dryEvents = await collect<NamespaceMigrateEvent>(
        datastoreNamespaceMigrate(ctx, dryDeps, {
          confirm: false,
          reverse: true,
        }),
      );

      const dryPreview = dryEvents.find((e) => e.kind === "preview");
      assertEquals(dryPreview?.kind, "preview");
      if (dryPreview?.kind === "preview") {
        assertEquals(dryPreview.data.reverse, true);
        assertEquals(dryPreview.data.directories.length, 3);
      }

      for (const subdir of ["data", "outputs", "audit"]) {
        assertEquals(
          await dirExists(join(dsPath, namespace, subdir)),
          true,
          `${subdir} should still be at namespaced path after dry-run`,
        );
      }

      const revDeps = buildDeps(dsPath, namespace, catalogStore);
      const revEvents = await collect<NamespaceMigrateEvent>(
        datastoreNamespaceMigrate(ctx, revDeps, {
          confirm: true,
          reverse: true,
        }),
      );

      const revCompleted = revEvents.find((e) => e.kind === "completed");
      assertEquals(revCompleted?.kind, "completed");
      if (revCompleted?.kind === "completed") {
        assertEquals(revCompleted.data.migratedDirectories.length, 3);
        assertEquals(revCompleted.data.reverse, true);
      }

      for (const subdir of ["data", "outputs", "audit"]) {
        assertEquals(
          await dirExists(join(dsPath, subdir)),
          true,
          `${subdir} should be back at solo path`,
        );
        assertEquals(
          await dirExists(join(dsPath, namespace, subdir)),
          false,
          `${subdir} should NOT exist at namespaced path`,
        );
        const content = await Deno.readTextFile(
          join(dsPath, subdir, "test-model", "v1", "raw"),
        );
        assertEquals(content, testContent);
      }

      const manifestPath = join(dsPath, namespace, ".namespace.json");
      let manifestExists = false;
      try {
        await Deno.stat(manifestPath);
        manifestExists = true;
      } catch {
        manifestExists = false;
      }
      assertEquals(
        manifestExists,
        false,
        "Manifest should be removed after reverse migration",
      );
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("namespace migrate: conflict detection on reverse", async () => {
  await withTempDir(async (root) => {
    const dsPath = join(root, "ds");
    const repoDir = join(root, "repo");
    const namespace = "infra";

    await ensureDir(join(repoDir, ".swamp"));

    await ensureDir(join(dsPath, namespace, "data", "model-a"));
    await Deno.writeTextFile(
      join(dsPath, namespace, "data", "model-a", "raw"),
      "namespaced",
    );
    await ensureDir(join(dsPath, "data", "model-b"));
    await Deno.writeTextFile(
      join(dsPath, "data", "model-b", "raw"),
      "solo",
    );

    const catalogPath = catalogDbPath(repoDir);
    const catalogStore = new CatalogStore(catalogPath);

    try {
      const ctx = createLibSwampContext({});
      const deps = buildDeps(dsPath, namespace, catalogStore);
      const events = await collect<NamespaceMigrateEvent>(
        datastoreNamespaceMigrate(ctx, deps, {
          confirm: false,
          reverse: true,
        }),
      );

      assertEquals(events.length, 1);
      assertEquals(events[0].kind, "error");
      if (events[0].kind === "error") {
        assertEquals(events[0].error.code, "validation_failed");
      }
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("namespace migrate: skips subdirs that don't exist in source", async () => {
  await withTempDir(async (root) => {
    const dsPath = join(root, "ds");
    const repoDir = join(root, "repo");
    const namespace = "infra";

    await ensureDir(join(repoDir, ".swamp"));

    await ensureDir(join(dsPath, "data"));
    await Deno.writeTextFile(join(dsPath, "data", "test.json"), "{}");

    const catalogPath = catalogDbPath(repoDir);
    const catalogStore = new CatalogStore(catalogPath);

    try {
      const ctx = createLibSwampContext({});
      const deps = buildDeps(dsPath, namespace, catalogStore);
      const events = await collect<NamespaceMigrateEvent>(
        datastoreNamespaceMigrate(ctx, deps, {
          confirm: true,
          reverse: false,
        }),
      );

      const preview = events.find((e) => e.kind === "preview");
      if (preview?.kind === "preview") {
        assertEquals(preview.data.directories.length, 1);
        assertEquals(preview.data.directories[0].subdir, "data");
      }

      const completed = events.find((e) => e.kind === "completed");
      if (completed?.kind === "completed") {
        assertEquals(completed.data.migratedDirectories, ["data"]);
      }

      assertEquals(await dirExists(join(dsPath, namespace, "data")), true);
      assertEquals(await dirExists(join(dsPath, "data")), false);

      for (const subdir of DEFAULT_DATASTORE_SUBDIRS) {
        if (subdir === "data") continue;
        assertEquals(
          await dirExists(join(dsPath, subdir)),
          false,
        );
        assertEquals(
          await dirExists(join(dsPath, namespace, subdir)),
          false,
        );
      }
    } finally {
      catalogStore.close();
    }
  });
});

async function listTree(dir: string, prefix = ""): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory) {
      paths.push(`${rel}/`, ...await listTree(join(dir, entry.name), rel));
    } else {
      paths.push(rel);
    }
  }
  return paths.sort();
}

// a namespace named after a layout directory shares that directory with the
// solo layout; forward migrate must refuse it rather than leave the datastore
// half-migrated
for (
  const { namespace, directories } of [
    { namespace: "data", directories: DEFAULT_DATASTORE_SUBDIRS },
    { namespace: "scratch", directories: ["data", "outputs", "scratch"] },
  ]
) {
  for (const reverse of [false, true]) {
    Deno.test(`namespace migrate: leaves the datastore untouched for namespace "${namespace}" (reverse=${reverse})`, async () => {
      await withTempDir(async (root) => {
        const repoDir = join(root, "repo");
        const dsPath = join(root, "ds");
        await ensureDir(join(repoDir, ".swamp"));

        // A repo whose config was bound to the name outside `namespace set`:
        // solo data at the root, plus the namespace manifest.
        for (const subdir of ["config", "data", "outputs", "scratch"]) {
          const dir = join(dsPath, subdir, "test-model", "v1");
          await ensureDir(dir);
          await Deno.writeTextFile(join(dir, "raw"), `{"in":"${subdir}"}`);
        }
        await writeNamespaceManifest(dsPath, namespace, "repo-1");

        const before = await listTree(dsPath);

        const catalogStore = new CatalogStore(catalogDbPath(repoDir));
        try {
          const events = await collect<NamespaceMigrateEvent>(
            datastoreNamespaceMigrate(
              createLibSwampContext({}),
              buildDeps(dsPath, namespace, catalogStore, directories),
              { confirm: true, reverse },
            ),
          );

          assertEquals(events.map((e) => e.kind), ["error"]);
          if (events[0].kind === "error") {
            assertEquals(events[0].error.code, "validation_failed");
            assertEquals(events[0].succeededDirectories, []);
          }
        } finally {
          catalogStore.close();
        }

        assertEquals(await listTree(dsPath), before);
      });
    });
  }
}

const SIDECARS = ["_catalog.db-wal", "_catalog.db-shm"];

/**
 * a repo-local datastore: its root is the repo's own .swamp, so the live
 * catalog sits in the data directory migration moves; the open catalog keeps
 * its WAL sidecars on disk
 */
async function withRepoLocalDatastore(
  fn: (
    repo: {
      dsPath: string;
      liveCatalogDir: string;
      namespace: string;
      migrate: (
        input: { confirm: boolean; reverse: boolean },
      ) => Promise<NamespaceMigrateEvent[]>;
    },
  ) => Promise<void>,
  renameDir?: (source: string, destination: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (root) => {
    const repoDir = join(root, "repo");
    const dsPath = join(repoDir, ".swamp");
    const namespace = "infra";
    const liveCatalogDir = join(dsPath, "data");
    await ensureDir(liveCatalogDir);
    const catalogStore = new CatalogStore(catalogDbPath(repoDir));
    try {
      catalogStore.invalidate();
      assertEquals(join(liveCatalogDir, "_catalog.db"), catalogDbPath(repoDir));
      for (const name of ["_catalog.db", ...SIDECARS]) {
        assertEquals(
          await exists(join(liveCatalogDir, name)),
          true,
          `${name} must exist for the test to exercise the catalog paths`,
        );
      }
      const deps = {
        ...buildDeps(
          dsPath,
          namespace,
          catalogStore,
          DEFAULT_DATASTORE_SUBDIRS,
          liveCatalogDir,
        ),
        ...(renameDir ? { renameDir } : {}),
      };
      const ctx = createLibSwampContext({});
      await fn({
        dsPath,
        liveCatalogDir,
        namespace,
        migrate: (input) =>
          collect<NamespaceMigrateEvent>(
            datastoreNamespaceMigrate(ctx, deps, input),
          ),
      });
      for (const name of ["_catalog.db", ...SIDECARS]) {
        assertEquals(
          await exists(join(liveCatalogDir, name)),
          true,
          `the live ${name} must survive`,
        );
      }
    } finally {
      catalogStore.close();
    }
  });
}

async function seed(dir: string): Promise<void> {
  await ensureDir(join(dir, "test-model", "v1"));
  await Deno.writeTextFile(join(dir, "test-model", "v1", "raw"), "seeded");
}

async function seeded(dir: string): Promise<boolean> {
  return await exists(join(dir, "test-model", "v1", "raw"));
}

function migrated(events: NamespaceMigrateEvent[]): string[] {
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") {
    throw new Error(`expected completed, got ${JSON.stringify(events)}`);
  }
  return completed.data.migratedDirectories;
}

async function writeOrphanedCatalog(dir: string): Promise<void> {
  await ensureDir(dir);
  for (const name of INFRASTRUCTURE_FILES) {
    await Deno.writeTextFile(join(dir, name), "stale");
  }
}

async function catalogFileCount(dir: string): Promise<number> {
  return (await dirContents(dir)).catalogFiles;
}

Deno.test("namespace migrate: a second forward migration has nothing to move", async () => {
  await withRepoLocalDatastore(async ({ dsPath, namespace, migrate }) => {
    await seed(join(dsPath, "data"));
    await seed(join(dsPath, "outputs"));

    assertEquals(
      migrated(await migrate({ confirm: true, reverse: false })),
      ["data", "outputs"],
    );
    assertEquals(await seeded(join(dsPath, namespace, "data")), true);
    assertEquals(await seeded(join(dsPath, namespace, "outputs")), true);
    assertEquals(await seeded(join(dsPath, "data")), false);
    assertEquals(await catalogFileCount(join(dsPath, namespace, "data")), 0);

    for (const confirm of [false, true]) {
      const again = await migrate({ confirm, reverse: false });
      assertEquals(again.map((e) => e.kind), ["preview", "completed"]);
      if (again[0].kind === "preview") {
        assertEquals(again[0].data.directories, []);
      }
      assertEquals(migrated(again), []);
    }
    assertEquals(await seeded(join(dsPath, namespace, "data")), true);
  });
});

Deno.test("namespace migrate: a re-run completes a migration that stopped part-way", async () => {
  // The first run's rename of `outputs` fails. Refusing it here rather than
  // with a file in the way keeps the test portable: Windows renames a
  // directory over a file.
  let refuseOutputs = true;
  const renameDir = (source: string, destination: string) =>
    refuseOutputs && basename(destination) === "outputs"
      ? Promise.reject(new Error("rename refused"))
      : Deno.rename(source, destination);
  await withRepoLocalDatastore(async ({ dsPath, namespace, migrate }) => {
    await seed(join(dsPath, "data"));
    await seed(join(dsPath, "outputs"));

    const first = await migrate({ confirm: true, reverse: false });
    const failure = first.at(-1);
    if (failure?.kind !== "error") throw new Error("expected a failure");
    assertEquals(failure.succeededDirectories, ["data"]);
    assertEquals(failure.failedDirectory, "outputs");

    refuseOutputs = false;

    assertEquals(
      migrated(await migrate({ confirm: true, reverse: false })),
      ["outputs"],
    );
    assertEquals(await seeded(join(dsPath, namespace, "data")), true);
    assertEquals(await seeded(join(dsPath, namespace, "outputs")), true);
    assertEquals(await exists(join(dsPath, "outputs")), false);
  }, renameDir);
});

Deno.test("namespace migrate: reverses while the catalog and its sidecars are in place", async () => {
  await withRepoLocalDatastore(async ({ dsPath, namespace, migrate }) => {
    await seed(join(dsPath, "data"));
    await seed(join(dsPath, "outputs"));
    await writeNamespaceManifest(dsPath, namespace, "repo-1");
    await migrate({ confirm: true, reverse: false });

    assertEquals(
      migrated(await migrate({ confirm: true, reverse: true })),
      ["data", "outputs"],
    );
    assertEquals(await seeded(join(dsPath, "data")), true);
    assertEquals(await seeded(join(dsPath, "outputs")), true);
    assertEquals(await exists(join(dsPath, namespace, "data")), false);
    assertEquals(await exists(join(dsPath, namespace, "outputs")), false);
  });
});

Deno.test("namespace migrate: a forward re-run deletes a stale catalog copy from the namespace", async () => {
  await withRepoLocalDatastore(async ({ dsPath, namespace, migrate }) => {
    const namespaceData = join(dsPath, namespace, "data");
    await seed(namespaceData);
    await writeOrphanedCatalog(namespaceData);

    assertEquals(
      migrated(await migrate({ confirm: false, reverse: false })),
      [],
    );
    assertEquals(
      await catalogFileCount(namespaceData),
      INFRASTRUCTURE_FILES.size,
      "preview must not delete",
    );

    assertEquals(
      migrated(await migrate({ confirm: true, reverse: false })),
      [],
    );
    assertEquals(await catalogFileCount(namespaceData), 0);
    assertEquals(await seeded(namespaceData), true);
  });
});

Deno.test("namespace migrate: reverse deletes a stale catalog copy and empties the namespace data directory", async () => {
  await withRepoLocalDatastore(async ({ dsPath, namespace, migrate }) => {
    const namespaceData = join(dsPath, namespace, "data");
    await seed(namespaceData);
    await writeOrphanedCatalog(namespaceData);

    assertEquals(migrated(await migrate({ confirm: true, reverse: true })), [
      "data",
    ]);
    assertEquals(await seeded(join(dsPath, "data")), true);
    assertEquals(await exists(namespaceData), false);
  });
});

Deno.test("namespace migrate: reverse deletes a namespace data directory holding only a stale catalog", async () => {
  await withRepoLocalDatastore(async ({ dsPath, namespace, migrate }) => {
    const namespaceData = join(dsPath, namespace, "data");
    await writeOrphanedCatalog(namespaceData);

    assertEquals(migrated(await migrate({ confirm: true, reverse: true })), []);
    assertEquals(await exists(namespaceData), false);
  });
});

const LOG = "command/shell/execute/m-1.log";
const RECORD = "command/shell/execute/m-1.yaml";

async function writeUnder(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split("/"));
    await ensureDir(dirname(file));
    await Deno.writeTextFile(file, content);
  }
}

async function filesUnder(root: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of walk(root, { includeDirs: false })) {
    found.push(relative(root, entry.path).split(SEPARATOR).join("/"));
  }
  return found.filter((path) => !path.startsWith("data/")).sort();
}

/** a repository-local datastore: its base is the checkout's own .swamp */
async function withCheckoutLocal(
  files: Record<string, string>,
  fn: (
    base: string,
    migrate: (
      input: { reverse?: boolean; confirm?: boolean },
    ) => Promise<NamespaceMigrateEvent[]>,
  ) => Promise<void>,
): Promise<void> {
  await withTempDir(async (root) => {
    const repoDir = join(root, "repo");
    const base = join(repoDir, ".swamp");
    await writeUnder(base, files);
    const catalog = new CatalogStore(catalogDbPath(repoDir));
    try {
      const deps = buildDeps(base, "team", catalog, undefined, undefined, true);
      await fn(
        base,
        ({ reverse = false, confirm = true }) =>
          collect<NamespaceMigrateEvent>(
            datastoreNamespaceMigrate(createLibSwampContext(), deps, {
              confirm,
              reverse,
            }),
          ),
      );
    } finally {
      catalog.close();
    }
  });
}

Deno.test("namespace migrate: run logs stay in the checkout both ways, and a run between the two does not block the way back (swamp-club#6595)", async () => {
  await withCheckoutLocal({
    [`outputs/${RECORD}`]: "id: 1",
    [`outputs/${LOG}`]: "one",
    "workflow-runs/wf/run.log": "wf",
  }, async (base, migrate) => {
    const forward = await migrate({});
    assertEquals(forward.at(-1)?.kind, "completed", JSON.stringify(forward));
    assertEquals(await filesUnder(base), [
      `outputs/${LOG}`,
      `team/outputs/${RECORD}`,
      "workflow-runs/wf/run.log",
    ]);
    const preview = forward.find((e) => e.kind === "preview");
    assertEquals(preview?.data.totalFiles, 1);

    await writeUnder(base, {
      "outputs/command/shell/execute/m-2.log": "two",
      "team/outputs/command/shell/execute/m-2.yaml": "id: 2",
    });
    const back = await migrate({ reverse: true });
    assertEquals(back.at(-1)?.kind, "completed", JSON.stringify(back));
    assertEquals(await filesUnder(base), [
      `outputs/${LOG}`,
      `outputs/${RECORD}`,
      "outputs/command/shell/execute/m-2.log",
      "outputs/command/shell/execute/m-2.yaml",
      "workflow-runs/wf/run.log",
    ]);
  });
});

Deno.test("namespace migrate: a re-run puts back run logs an earlier version moved, a preview only counts them, and the checkout's own copy wins (swamp-club#6595)", async () => {
  await withCheckoutLocal({
    [`team/outputs/${RECORD}`]: "id: 1",
    [`team/outputs/${LOG}`]: "one",
    "team/outputs/command/shell/execute/m-2.log": "moved",
    "outputs/command/shell/execute/m-2.log": "own",
  }, async (base, migrate) => {
    const before = await filesUnder(base);
    const preview = (await migrate({ confirm: false }))[0];
    assertEquals(preview.kind === "preview" && preview.data.runLogsReturned, 2);
    assertEquals(await filesUnder(base), before);

    const last = (await migrate({})).at(-1);
    assertEquals(last?.kind === "completed" && last.data.runLogsReturned, 1);
    assertEquals(await filesUnder(base), [
      `outputs/${LOG}`,
      "outputs/command/shell/execute/m-2.log",
      `team/outputs/${RECORD}`,
      "team/outputs/command/shell/execute/m-2.log",
    ]);
    assertEquals(
      await Deno.readTextFile(
        join(base, "outputs/command/shell/execute/m-2.log"),
      ),
      "own",
    );
  });
});

Deno.test("namespace migrate: the way back still refuses real records at the root, run logs or not (swamp-club#6595)", async () => {
  await withCheckoutLocal({
    [`team/outputs/${RECORD}`]: "id: 1",
    [`outputs/${LOG}`]: "one",
    "outputs/command/shell/execute/other.yaml": "id: 9",
  }, async (base, migrate) => {
    const before = await filesUnder(base);
    const last = (await migrate({ reverse: true })).at(-1);
    assertEquals(last?.kind, "error");
    assertEquals(await filesUnder(base), before);
  });
});
