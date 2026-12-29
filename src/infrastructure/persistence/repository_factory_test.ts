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

import { DatabaseSync } from "node:sqlite";
import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  catalogDbPath,
  createCatalogStore,
  createRepositoryContext,
  createUnifiedDataRepository,
  namespaceFromResolver,
  writeCatalogExport,
} from "./repository_factory.ts";
import {
  type CatalogRow,
  CatalogStore,
  ITERATE_PAGE_SIZE,
} from "./catalog_store.ts";
import {
  createNamespace,
  SOLO_NAMESPACE,
} from "../../domain/data/namespace.ts";
import { DefaultDatastorePathResolver } from "./default_datastore_path_resolver.ts";
import type { DatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { assertPathEquals } from "./path_test_helpers.ts";
import { fullWriteSync } from "./ordered_sync.ts";

function tempRepoDir(): { path: string } & Disposable {
  const path = Deno.makeTempDirSync({ prefix: "swamp-factory-test-" });
  return {
    path,
    [Symbol.dispose]() {
      try {
        Deno.removeSync(path, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

Deno.test("createRepositoryContext: resolves config namespace into the repository", () => {
  using temp = tempRepoDir();
  const dir = temp.path;
  const ctx = createRepositoryContext({
    repoDir: dir,
    enableIndexing: false,
    namespace: "infra",
  });
  assertEquals(ctx.unifiedDataRepo.namespace, "infra");
  ctx.catalogStore.close();
});

Deno.test("createRepositoryContext: defaults to SOLO_NAMESPACE when no namespace is configured", () => {
  using temp = tempRepoDir();
  const dir = temp.path;
  const ctx = createRepositoryContext({
    repoDir: dir,
    enableIndexing: false,
  });
  assertEquals(ctx.unifiedDataRepo.namespace, SOLO_NAMESPACE);
  ctx.catalogStore.close();
});

Deno.test("createRepositoryContext: rejects a malformed namespace slug", () => {
  using temp = tempRepoDir();
  const dir = temp.path;
  assertThrows(
    () =>
      createRepositoryContext({
        repoDir: dir,
        enableIndexing: false,
        namespace: "Not Valid",
      }),
    Error,
    "Namespace must match",
  );
});

Deno.test("createUnifiedDataRepository: passes the namespace through to the repository", () => {
  using temp = tempRepoDir();
  const dir = temp.path;
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  const repo = createUnifiedDataRepository(
    dir,
    catalog,
    undefined,
    undefined,
    createNamespace("security"),
  );
  assertEquals(repo.namespace, "security");
  catalog.close();
});

Deno.test("createUnifiedDataRepository: defaults to SOLO_NAMESPACE", () => {
  using temp = tempRepoDir();
  const dir = temp.path;
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  const repo = createUnifiedDataRepository(dir, catalog);
  assertEquals(repo.namespace, SOLO_NAMESPACE);
  catalog.close();
});

Deno.test("catalogDbPath: repo-local for a default (no datastore) repo", () => {
  assertPathEquals(catalogDbPath("/repo"), "/repo/.swamp/data/_catalog.db");
});

Deno.test("catalogDbPath: repo-local even with an external filesystem datastore", () => {
  const config: DatastoreConfig = { type: "filesystem", path: "/shared/ds" };
  const resolver = new DefaultDatastorePathResolver("/repo", config);
  // Catalog stays under .swamp/data — NOT in the (shared) datastore dir.
  assertPathEquals(
    catalogDbPath("/repo", resolver),
    "/repo/.swamp/data/_catalog.db",
  );
});

Deno.test("catalogDbPath: repo-local and identical with vs without a namespace", () => {
  const solo: DatastoreConfig = { type: "filesystem", path: "/shared/ds" };
  const namespaced: DatastoreConfig = {
    type: "filesystem",
    path: "/shared/ds",
    namespace: "infra",
  };
  const soloPath = catalogDbPath(
    "/repo",
    new DefaultDatastorePathResolver("/repo", solo),
  );
  const nsPath = catalogDbPath(
    "/repo",
    new DefaultDatastorePathResolver("/repo", namespaced),
  );
  assertPathEquals(soloPath, "/repo/.swamp/data/_catalog.db");
  assertPathEquals(nsPath, soloPath);
});

Deno.test("catalogDbPath: repo-local for a custom (S3) datastore", () => {
  const config: DatastoreConfig = {
    type: "s3",
    config: { bucket: "b" },
    datastorePath: "/home/user/.swamp/repos/abc",
    cachePath: "/home/user/.swamp/repos/abc",
    namespace: "platform",
  };
  const resolver = new DefaultDatastorePathResolver("/repo", config);
  assertPathEquals(
    catalogDbPath("/repo", resolver),
    "/repo/.swamp/data/_catalog.db",
  );
});

function seedNamespaces(dbPath: string, namespaces: string[]): void {
  const store = new CatalogStore(dbPath);
  for (const namespace of namespaces) store.upsert(makeRow({ namespace }));
  store.close();
}

function storedNamespaces(store: CatalogStore): string[] {
  try {
    return [...store.iterate()].map((row) => row.namespace).sort();
  } finally {
    store.close();
  }
}

Deno.test("createCatalogStore: drops the rows of an earlier namespace on format 2", () => {
  using temp = tempRepoDir();
  const resolver = new DefaultDatastorePathResolver(temp.path, {
    type: "filesystem",
    path: join(temp.path, "store"),
    namespace: "team",
  });
  seedNamespaces(catalogDbPath(temp.path, resolver), ["", "team"]);
  assertEquals(
    storedNamespaces(createCatalogStore(temp.path, resolver)),
    ["team"],
  );
});

Deno.test("createCatalogStore: keeps every namespace of a v3 catalog", () => {
  using temp = tempRepoDir();
  const resolver = new DefaultDatastorePathResolver(temp.path, {
    type: "filesystem",
    path: join(temp.path, "store"),
    namespace: "team",
  }, { engine: "v3" });
  seedNamespaces(catalogDbPath(temp.path, resolver), ["", "infra", "team"]);
  assertEquals(
    storedNamespaces(createCatalogStore(temp.path, resolver)),
    ["", "infra", "team"],
  );
});

Deno.test("createCatalogStore: keeps every row when no resolver names the repository's namespace", () => {
  using temp = tempRepoDir();
  seedNamespaces(catalogDbPath(temp.path), ["", "team"]);
  assertEquals(storedNamespaces(createCatalogStore(temp.path)), ["", "team"]);
});

Deno.test({
  name:
    "createCatalogStore: a read-only catalog still opens with an earlier namespace's rows",
  // Windows has no file modes; root writes any file whatever its mode.
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: () => {
    using temp = tempRepoDir();
    const resolver = new DefaultDatastorePathResolver(temp.path, {
      type: "filesystem",
      path: join(temp.path, "store"),
      namespace: "team",
    });
    const dbPath = catalogDbPath(temp.path, resolver);
    seedNamespaces(dbPath, ["", "team"]);
    Deno.chmodSync(dbPath, 0o444);
    assertEquals(
      storedNamespaces(createCatalogStore(temp.path, resolver)),
      ["", "team"],
    );
  },
});

Deno.test("createCatalogStore: a catalog another process keeps locked still opens, and a later open drops the rows", () => {
  using temp = tempRepoDir();
  const resolver = new DefaultDatastorePathResolver(temp.path, {
    type: "filesystem",
    path: join(temp.path, "store"),
    namespace: "team",
  });
  const dbPath = catalogDbPath(temp.path, resolver);
  seedNamespaces(dbPath, ["", "team"]);
  const refuse = (sql: string) => {
    const db = new DatabaseSync(dbPath);
    db.exec(sql);
    db.close();
  };
  // stands in for a held write lock without waiting out BUSY_TIMEOUT_MS
  refuse(`CREATE TRIGGER locked BEFORE DELETE ON catalog
          BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
  assertEquals(
    storedNamespaces(createCatalogStore(temp.path, resolver)),
    ["", "team"],
  );
  refuse("DROP TRIGGER locked");
  assertEquals(
    storedNamespaces(createCatalogStore(temp.path, resolver)),
    ["team"],
  );
});

Deno.test("namespaceFromResolver: derives the configured namespace value", () => {
  const config: DatastoreConfig = {
    type: "filesystem",
    path: "/ds",
    namespace: "security",
  };
  const resolver = new DefaultDatastorePathResolver("/repo", config);
  assertEquals(namespaceFromResolver(resolver), createNamespace("security"));
});

Deno.test("namespaceFromResolver: SOLO_NAMESPACE for no resolver or empty namespace", () => {
  assertEquals(namespaceFromResolver(undefined), SOLO_NAMESPACE);
  const solo = new DefaultDatastorePathResolver("/repo", {
    type: "filesystem",
    path: "/ds",
  });
  assertEquals(namespaceFromResolver(solo), SOLO_NAMESPACE);
});

function makeRow(overrides: Partial<CatalogRow> = {}): CatalogRow {
  return {
    namespace: "test-ns",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: "my-data",
    id: "data-uuid-001",
    version: 1,
    is_latest: 1,
    is_step_latest: 1,
    model_name: "test-model-name",
    spec_name: "result",
    data_type: "resource",
    content_type: "application/json",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: "model-method",
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
    streaming: 0,
    size: 256,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: '{"type":"resource","specName":"result"}',
    ...overrides,
  };
}

function setupCatalogExportFixture(
  { createCacheDir = true, createNamespaceDir = true }: {
    createCacheDir?: boolean;
    createNamespaceDir?: boolean;
  } = {},
): {
  store: CatalogStore;
  cachePath: string;
  cleanup: () => void;
} {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-export-test-" });
  const dbPath = join(dir, "_catalog.db");
  const cachePath = join(dir, "cache");
  if (createNamespaceDir) {
    Deno.mkdirSync(join(cachePath, "test-ns"), { recursive: true });
  } else if (createCacheDir) {
    Deno.mkdirSync(cachePath, { recursive: true });
  }
  const store = new CatalogStore(dbPath);
  return {
    store,
    cachePath,
    cleanup: () => {
      store.close();
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch { /* Windows EBUSY */ }
    },
  };
}

Deno.test("writeCatalogExport: empty namespace produces valid empty JSON array", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    const count = await writeCatalogExport(store, cachePath, "test-ns");
    assertEquals(count, 0);
    const content = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    const parsed = JSON.parse(content);
    assertEquals(parsed, []);
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: creates a missing namespace directory", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture({
    createNamespaceDir: false,
  });
  try {
    store.upsert(makeRow());
    const count = await writeCatalogExport(store, cachePath, "test-ns");
    assertEquals(count, 1);
    const content = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    const parsed = JSON.parse(content) as CatalogRow[];
    assertEquals(parsed.length, 1);
    assertEquals(parsed[0].model_id, "model-001");
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: empty catalog with no cache directory writes an empty array", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture({
    createCacheDir: false,
    createNamespaceDir: false,
  });
  try {
    const count = await writeCatalogExport(store, cachePath, "test-ns");
    assertEquals(count, 0);
    const content = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    assertEquals(JSON.parse(content), []);
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: single row produces valid JSON array", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    const row = makeRow();
    store.upsert(row);
    const count = await writeCatalogExport(store, cachePath, "test-ns");
    assertEquals(count, 1);
    const content = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    const parsed = JSON.parse(content) as CatalogRow[];
    assertEquals(parsed.length, 1);
    assertEquals(parsed[0].namespace, "test-ns");
    assertEquals(parsed[0].model_id, "model-001");
    assertEquals(parsed[0].data_name, "my-data");
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: multi-page namespace produces valid JSON", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    const totalRows = ITERATE_PAGE_SIZE + 50;
    for (let i = 0; i < totalRows; i++) {
      store.upsert(makeRow({
        data_name: `data-${i}`,
        version: 1,
        id: `uuid-${i}`,
      }));
    }
    const count = await writeCatalogExport(store, cachePath, "test-ns");
    assertEquals(count, totalRows);
    const content = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    const parsed = JSON.parse(content) as CatalogRow[];
    assertEquals(parsed.length, totalRows);
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: round-trip equivalence with direct iteration", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    for (let i = 0; i < 5; i++) {
      store.upsert(makeRow({
        data_name: `item-${i}`,
        version: 1,
        id: `uuid-${i}`,
        size: i * 100,
      }));
    }
    await writeCatalogExport(store, cachePath, "test-ns");
    const content = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    const exported = JSON.parse(content) as CatalogRow[];
    const direct = [...store.iterateNamespace("test-ns")];
    assertEquals(exported.length, direct.length);
    for (let i = 0; i < exported.length; i++) {
      assertEquals(exported[i], direct[i]);
    }
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: yields event loop between pages", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    const totalRows = ITERATE_PAGE_SIZE * 2 + 1;
    for (let i = 0; i < totalRows; i++) {
      store.upsert(makeRow({
        data_name: `data-${i}`,
        version: 1,
        id: `uuid-${i}`,
      }));
    }
    let callbackRanDuringExport = false;
    const exportPromise = writeCatalogExport(store, cachePath, "test-ns");
    setTimeout(() => {
      callbackRanDuringExport = true;
    }, 0);
    await exportPromise;
    assert(
      callbackRanDuringExport,
      "setTimeout(0) callback should run during multi-page export",
    );
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: no temp files left after successful write", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    store.upsert(makeRow());
    await writeCatalogExport(store, cachePath, "test-ns");
    const nsDir = join(cachePath, "test-ns");
    const files: string[] = [];
    for await (const entry of Deno.readDir(nsDir)) {
      files.push(entry.name);
    }
    const tmpFiles = files.filter((f) => f.endsWith(".tmp"));
    assertEquals(tmpFiles, [], "temp files should be cleaned up after export");
    assert(
      files.includes(".catalog-export.json"),
      "export file should exist",
    );
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: old export survives when write fails mid-iteration", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    store.upsert(makeRow());
    await writeCatalogExport(store, cachePath, "test-ns");
    const originalContent = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );

    const failingStore = {
      iterateNamespace(_ns: string) {
        return (function* () {
          yield makeRow({ data_name: "will-fail", id: "fail-uuid" });
          throw new Error("simulated mid-iteration failure");
        })();
      },
    } as unknown as CatalogStore;

    let threw = false;
    try {
      await writeCatalogExport(failingStore, cachePath, "test-ns");
    } catch {
      threw = true;
    }
    assert(threw, "writeCatalogExport should have thrown");

    const survivingContent = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    assertEquals(
      survivingContent,
      originalContent,
      "original export should be intact after failed write",
    );

    const nsDir = join(cachePath, "test-ns");
    for await (const entry of Deno.readDir(nsDir)) {
      assert(
        !entry.name.endsWith(".tmp"),
        `temp file ${entry.name} should have been cleaned up`,
      );
    }
  } finally {
    cleanup();
  }
});

Deno.test("writeCatalogExport: each row keeps its own size and tags", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  try {
    const totalRows = 300;
    for (let i = 0; i < totalRows; i++) {
      store.upsert(makeRow({
        data_name: `data-${i}`,
        version: 1,
        id: `uuid-${i}`,
        size: i * 10,
        tags: `{"type":"resource","specName":"result","index":"${i}"}`,
      }));
    }
    const count = await writeCatalogExport(store, cachePath, "test-ns");
    assertEquals(count, totalRows);

    const content = await Deno.readTextFile(
      join(cachePath, "test-ns", ".catalog-export.json"),
    );
    const parsed = JSON.parse(content) as CatalogRow[];
    assertEquals(parsed.length, totalRows);
    for (const row of parsed) {
      const i = Number(row.id.slice("uuid-".length));
      assertEquals(row.data_name, `data-${i}`);
      assertEquals(row.size, i * 10);
      assertEquals(JSON.parse(row.tags).index, `${i}`);
    }
    assertEquals(new Set(parsed.map((row) => row.id)).size, totalRows);
  } finally {
    cleanup();
  }
});

Deno.test("createRepositoryContext: loads a repo already bound to a reserved namespace", () => {
  using temp = tempRepoDir();
  const dir = temp.path;
  const ctx = createRepositoryContext({
    repoDir: dir,
    enableIndexing: false,
    namespace: "data",
  });
  assertEquals(ctx.unifiedDataRepo.namespace, "data");
  ctx.catalogStore.close();
});

Deno.test("createRepositoryContext: the default datastore's repository orders its durable writes on macOS", () => {
  using temp = tempRepoDir();
  const datastoreResolver = new DefaultDatastorePathResolver(temp.path, {
    type: "filesystem",
    path: join(temp.path, ".swamp"),
  });
  const ctx = createRepositoryContext({
    repoDir: temp.path,
    enableIndexing: false,
    datastoreResolver,
  });
  try {
    if (Deno.build.os === "darwin") {
      assertNotStrictEquals(ctx.unifiedDataRepo.writeSync, fullWriteSync);
    } else {
      assertStrictEquals(ctx.unifiedDataRepo.writeSync, fullWriteSync);
    }
  } finally {
    ctx.catalogStore.close();
  }
});

Deno.test("createRepositoryContext: a custom-path datastore's repository syncs in full", () => {
  using temp = tempRepoDir();
  const datastoreResolver = new DefaultDatastorePathResolver(temp.path, {
    type: "filesystem",
    path: join(temp.path, "elsewhere"),
  });
  const ctx = createRepositoryContext({
    repoDir: temp.path,
    enableIndexing: false,
    datastoreResolver,
  });
  try {
    assertStrictEquals(ctx.unifiedDataRepo.writeSync, fullWriteSync);
  } finally {
    ctx.catalogStore.close();
  }
});

Deno.test("createRepositoryContext: a repository given its own catalog store syncs in full", () => {
  using temp = tempRepoDir();
  const catalogStore = new CatalogStore(join(temp.path, "other.db"));
  try {
    const ctx = createRepositoryContext({
      repoDir: temp.path,
      enableIndexing: false,
      catalogStore,
    });
    assertStrictEquals(ctx.unifiedDataRepo.writeSync, fullWriteSync);
  } finally {
    catalogStore.close();
  }
});

Deno.test("writeCatalogExport: writes landing between pages neither drop a row nor leave the older copy of a replaced one", async () => {
  const { store, cachePath, cleanup } = setupCatalogExportFixture();
  let importDir: string | undefined;
  let imported: CatalogStore | undefined;
  try {
    importDir = Deno.makeTempDirSync({ prefix: "swamp-export-import-" });
    imported = new CatalogStore(join(importDir, "_catalog.db"));
    const count = ITERATE_PAGE_SIZE + 10;
    for (let i = 0; i < count; i++) {
      store.upsert(makeRow({ data_name: `item-${i}`, id: `id-${i}` }));
    }
    // the export yields between pages, so in-process writes can land there
    const iterateNamespace = store.iterateNamespace.bind(store);
    store.iterateNamespace = function* (namespace) {
      let read = 0;
      for (const row of iterateNamespace(namespace)) {
        yield row;
        if (++read !== ITERATE_PAGE_SIZE) continue;
        store.remove("test-ns", "test-model", "model-001", "item-3");
        store.upsert(makeRow({ data_name: "item-1", id: "id-1", size: 9 }));
      }
    };

    await writeCatalogExport(store, cachePath, "test-ns");
    const exported = JSON.parse(
      await Deno.readTextFile(
        join(cachePath, "test-ns", ".catalog-export.json"),
      ),
    ) as CatalogRow[];

    const names = new Set(exported.map((row) => row.data_name));
    for (let i = 0; i < count; i++) {
      assert(names.has(`item-${i}`), `item-${i} was exported`);
    }
    imported.bulkUpsertForeign("test-ns", exported);
    const item1 = [...imported.iterateNamespace("test-ns")].filter((row) =>
      row.data_name === "item-1"
    );
    assertEquals(item1.map((row) => row.size), [9]);
  } finally {
    imported?.close();
    cleanup();
    if (importDir !== undefined) {
      try {
        Deno.removeSync(importDir, { recursive: true });
      } catch { /* Windows EBUSY */ }
    }
  }
});
