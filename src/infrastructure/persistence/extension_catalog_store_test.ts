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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "@std/path";
import { ensureDirSync } from "@std/fs";
import { canonicalizePath, canonicalizePathFor } from "./canonicalize_path.ts";
import { deriveExtensionIdentity } from "./derive_extension_identity.ts";
import {
  addColumnUnlessPresent,
  ExtensionCatalogStore,
  type ExtensionTypeRow,
  type LifecycleDeclarationRow,
  lifecycleDeclarationSets,
} from "./extension_catalog_store.ts";
import { MAX_SOURCE_MODULES } from "../../domain/extensions/bundle_freshness.ts";

/**
 * dbPath is <tmpRepo>/.swamp/_extension_catalog.db so inferRepoRootFromDbPath
 * yields <tmpRepo> and seeded source_paths match the extension path layout
 * heuristic
 */
function makeTempDb(): Disposable & { path: string } {
  const repoRoot = Deno.makeTempDirSync({
    prefix: "swamp-ext-catalog-test-",
  });
  ensureDirSync(join(repoRoot, ".swamp"));
  return {
    path: join(repoRoot, ".swamp", "_extension_catalog.db"),
    [Symbol.dispose]() {
      try {
        Deno.removeSync(repoRoot, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

function makeRow(overrides: Partial<ExtensionTypeRow> = {}): ExtensionTypeRow {
  return {
    type_normalized: "@myorg/echo",
    kind: "model",
    bundle_path: "/repo/.swamp/bundles/echo.js",
    source_path: "/repo/extensions/models/echo.ts",
    version: "2026.01.15.1",
    description: "Echo model for testing",
    extends_type: "",
    source_mtime: "2026-01-15T10:00:00.000Z",
    ...overrides,
  };
}

Deno.test("ExtensionCatalogStore: creates schema on construction", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("ExtensionCatalogStore: openOnFirstUse writes nothing until the catalog is used (swamp-club#3139)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath, { openOnFirstUse: true });
  assertEquals([...Deno.readDirSync(dirname(dbPath))], []);

  assertEquals(store.count(), 0);
  assert(Deno.statSync(dbPath).isFile);
  store.upsert(makeRow());
  assertEquals(store.count(), 1);
  store.close();
});

Deno.test("ExtensionCatalogStore: closing an unused openOnFirstUse catalog writes nothing (swamp-club#3139)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath, { openOnFirstUse: true });
  store.close();
  assertEquals([...Deno.readDirSync(dirname(dbPath))], []);

  // A closed catalog is not reopened by a late caller.
  assertThrows(() => store.count(), Error, "extension catalog is closed");
  assertEquals([...Deno.readDirSync(dirname(dbPath))], []);
});

Deno.test("ExtensionCatalogStore: upsert and findByType round-trip", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const row = makeRow();
  store.upsert(row);

  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.type_normalized, "@myorg/echo");
  assertEquals(found?.kind, "model");
  assertEquals(found?.bundle_path, "/repo/.swamp/bundles/echo.js");
  assertEquals(found?.version, "2026.01.15.1");
  assertEquals(found?.source_mtime, "2026-01-15T10:00:00.000Z");
  store.close();
});

Deno.test("ExtensionCatalogStore: upsert overwrites existing row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ version: "2026.01.15.1" }));
  store.upsert(makeRow({ version: "2026.01.16.1" }));

  assertEquals(store.count(), 1);
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.version, "2026.01.16.1");
  store.close();
});

Deno.test("ExtensionCatalogStore: removeBySourcePath deletes row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow());
  assertEquals(store.count(), 1);

  store.removeBySourcePath("/repo/extensions/models/echo.ts");
  assertEquals(store.count(), 0);
  assertEquals(store.findByType("@myorg/echo", "model"), undefined);
  store.close();
});

Deno.test("ExtensionCatalogStore: removeBySourcePath nonexistent is a no-op", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  store.removeBySourcePath("/nonexistent");
  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("ExtensionCatalogStore: findByKind returns only matching kind", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@org/model-a",
    kind: "model",
    source_path: "/repo/models/a.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@org/model-b",
    kind: "model",
    source_path: "/repo/models/b.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@org/my-vault",
    kind: "vault",
    source_path: "/repo/vaults/v.ts",
  }));

  const models = store.findByKind("model");
  assertEquals(models.length, 2);
  assertEquals(models[0].type_normalized, "@org/model-a");
  assertEquals(models[1].type_normalized, "@org/model-b");

  const vaults = store.findByKind("vault");
  assertEquals(vaults.length, 1);
  assertEquals(vaults[0].type_normalized, "@org/my-vault");

  store.close();
});

Deno.test("ExtensionCatalogStore: findExtensionsForType returns targeting extensions", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/instance",
    kind: "model",
    source_path: "/repo/models/instance.ts",
  }));

  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/instance",
    kind: "extension",
    extends_type: "@swamp/aws/ec2/instance",
    source_path: "/repo/models/instance_terminate.ts",
  }));

  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/vpc",
    kind: "extension",
    extends_type: "@swamp/aws/ec2/vpc",
    source_path: "/repo/models/vpc_audit.ts",
  }));

  const exts = store.findExtensionsForType("@swamp/aws/ec2/instance");
  assertEquals(exts.length, 1);
  assertEquals(exts[0].source_path, "/repo/models/instance_terminate.ts");

  const noExts = store.findExtensionsForType("@swamp/aws/s3/bucket");
  assertEquals(noExts.length, 0);
  store.close();
});

Deno.test("ExtensionCatalogStore: count filters by kind", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@org/a",
    kind: "model",
    source_path: "/repo/a.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@org/b",
    kind: "model",
    source_path: "/repo/b.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@org/c",
    kind: "vault",
    source_path: "/repo/c.ts",
  }));

  assertEquals(store.count(), 3);
  assertEquals(store.count("model"), 2);
  assertEquals(store.count("vault"), 1);
  store.close();
});

Deno.test("ExtensionCatalogStore: isPopulated and markPopulated per kind", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  assertEquals(store.isPopulated("model"), false);
  assertEquals(store.isPopulated("vault"), false);

  store.markPopulated("model");
  assertEquals(store.isPopulated("model"), true);
  assertEquals(store.isPopulated("vault"), false);

  store.markPopulated("vault");
  assertEquals(store.isPopulated("vault"), true);
  store.close();
});

Deno.test("ExtensionCatalogStore: invalidate clears populated flag for one kind", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.markPopulated("model");
  store.markPopulated("vault");
  assertEquals(store.isPopulated("model"), true);
  assertEquals(store.isPopulated("vault"), true);

  store.invalidate("model");
  assertEquals(store.isPopulated("model"), false);
  assertEquals(store.isPopulated("vault"), true);
  store.close();
});

Deno.test("ExtensionCatalogStore: reopen preserves data", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  const store1 = new ExtensionCatalogStore(dbPath);
  store1.upsert(makeRow());
  store1.markPopulated("model");
  store1.close();

  const store2 = new ExtensionCatalogStore(dbPath);
  assertEquals(store2.count(), 1);
  assertEquals(store2.isPopulated("model"), true);
  const found = store2.findByType("@myorg/echo", "model");
  assertEquals(found?.version, "2026.01.15.1");
  store2.close();
});

Deno.test("ExtensionCatalogStore: removeBySourcePrefix removes matching entries", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/instance",
    source_path:
      "/repo/.swamp/pulled-extensions/models/@swamp/aws/ec2/instance.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/vpc",
    source_path: "/repo/.swamp/pulled-extensions/models/@swamp/aws/ec2/vpc.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@myorg/echo",
    source_path: "/repo/extensions/models/echo.ts",
  }));

  assertEquals(store.count(), 3);

  const removed = store.removeBySourcePrefix(
    "/repo/.swamp/pulled-extensions/models/@swamp/aws/ec2/",
  );
  assertEquals(removed, 2);
  assertEquals(store.count(), 1);
  assertEquals(
    store.findByType("@myorg/echo", "model")?.source_path,
    "/repo/extensions/models/echo.ts",
  );
  store.close();
});

Deno.test("findBySourcePathPrefix: returns matching rows ordered by source_path", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/vpc",
    source_path: "/repo/.swamp/pulled-extensions/@swamp/aws/ec2/models/vpc.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/instance",
    source_path:
      "/repo/.swamp/pulled-extensions/@swamp/aws/ec2/models/instance.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@myorg/echo",
    source_path: "/repo/extensions/models/echo.ts",
  }));

  const rows = store.findBySourcePathPrefix(
    "/repo/.swamp/pulled-extensions/@swamp/aws/ec2/",
  );
  assertEquals(rows.length, 2);
  assertEquals(rows[0].type_normalized, "@swamp/aws/ec2/instance");
  assertEquals(rows[1].type_normalized, "@swamp/aws/ec2/vpc");

  const noMatch = store.findBySourcePathPrefix(
    "/repo/.swamp/pulled-extensions/@swamp/aws/s3/",
  );
  assertEquals(noMatch.length, 0);

  store.close();
});

Deno.test("findBySourcePathPrefix and removeBySourcePrefix: treat _ and % in the prefix literally", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  const root = "/repo/.swamp/pulled-extensions/@acme";
  store.upsert(makeRow({
    type_normalized: "@acme/aws-ec2/instance",
    source_path: `${root}/aws-ec2/models/instance.ts`,
  }));
  store.upsert(makeRow({
    type_normalized: "@acme/aws1ec2/vpc",
    source_path: `${root}/aws1ec2/models/vpc.ts`,
  }));
  store.upsert(makeRow({
    type_normalized: "@acme/aws_ec2/subnet",
    source_path: `${root}/aws_ec2/models/subnet.ts`,
  }));
  store.upsert(makeRow({
    type_normalized: "@acme/pct/thing",
    source_path: `${root}/pct-sibling/models/thing.ts`,
  }));

  assertEquals(
    store.findBySourcePathPrefix(`${root}/aws_ec2/`).map((r) =>
      r.type_normalized
    ),
    ["@acme/aws_ec2/subnet"],
    "_ must not match the - or 1 in a sibling extension's name",
  );
  assertEquals(store.findBySourcePathPrefix(`${root}/pct%/`), []);

  assertEquals(store.removeBySourcePrefix(`${root}/aws_ec2/`), 1);
  assertEquals(
    store.findAll().map((r) => r.type_normalized).sort(),
    ["@acme/aws-ec2/instance", "@acme/aws1ec2/vpc", "@acme/pct/thing"],
    "removing one extension must not delete a sibling's rows",
  );

  store.close();
});

Deno.test("findBySourcePathPrefix: works when extension_name is empty", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/instance",
    source_path:
      "/repo/.swamp/pulled-extensions/@swamp/aws/ec2/models/instance.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@swamp/aws/ec2/vpc",
    source_path: "/repo/.swamp/pulled-extensions/@swamp/aws/ec2/models/vpc.ts",
  }));

  const byExtension = store.findByExtension(
    "@swamp/aws/ec2",
    "2026.01.15.1",
  );
  assertEquals(
    byExtension.length,
    0,
    "findByExtension should return 0 when extension_name is empty",
  );

  const byPrefix = store.findBySourcePathPrefix(
    "/repo/.swamp/pulled-extensions/@swamp/aws/ec2/",
  );
  assertEquals(
    byPrefix.length,
    2,
    "findBySourcePathPrefix should find rows regardless of extension_name",
  );

  store.close();
});

Deno.test("ExtensionCatalogStore: same type different kinds are separate entries", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@org/thing",
    kind: "model",
    version: "1.0.0",
    source_path: "/repo/models/thing.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@org/thing",
    kind: "vault",
    version: "2.0.0",
    source_path: "/repo/vaults/thing.ts",
  }));

  assertEquals(store.count(), 2);
  assertEquals(
    store.findByType("@org/thing", "model")?.version,
    "1.0.0",
  );
  assertEquals(
    store.findByType("@org/thing", "vault")?.version,
    "2.0.0",
  );
  store.close();
});

Deno.test("ExtensionCatalogStore: concurrent opens do not throw database is locked", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  const store1 = new ExtensionCatalogStore(dbPath);
  const store2 = new ExtensionCatalogStore(dbPath);

  store1.upsert(makeRow({
    type_normalized: "@org/from-store1",
    source_path: "/repo/s1.ts",
  }));
  store2.upsert(makeRow({
    type_normalized: "@org/from-store2",
    source_path: "/repo/s2.ts",
  }));

  assertEquals(
    store1.findByType("@org/from-store2", "model")?.type_normalized,
    "@org/from-store2",
  );
  assertEquals(
    store2.findByType("@org/from-store1", "model")?.type_normalized,
    "@org/from-store1",
  );

  store1.close();
  store2.close();
});

Deno.test("ExtensionCatalogStore: multiple extensions targeting same base type coexist", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({
    type_normalized: "@myorg/server",
    kind: "model",
    source_path: "/repo/models/server.ts",
  }));

  store.upsert(makeRow({
    type_normalized: "@myorg/server",
    kind: "extension",
    extends_type: "@myorg/server",
    source_path: "/repo/models/server_terminate.ts",
  }));
  store.upsert(makeRow({
    type_normalized: "@myorg/server",
    kind: "extension",
    extends_type: "@myorg/server",
    source_path: "/repo/models/server_backup.ts",
  }));

  const exts = store.findExtensionsForType("@myorg/server");
  assertEquals(exts.length, 2);
  const paths = exts.map((e) => e.source_path).sort();
  assertEquals(paths, [
    "/repo/models/server_backup.ts",
    "/repo/models/server_terminate.ts",
  ]);

  assertEquals(store.count(), 3);
  store.close();
});

Deno.test("ExtensionCatalogStore: getLayoutVersion returns undefined when not set", () => {
  using tempDb = makeTempDb();
  const store = new ExtensionCatalogStore(tempDb.path);
  assertEquals(store.getLayoutVersion(), undefined);
  store.close();
});

Deno.test("ExtensionCatalogStore: setLayoutVersion and getLayoutVersion round-trip", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  store.setLayoutVersion("namespaced-v1");
  assertEquals(store.getLayoutVersion(), "namespaced-v1");
  store.close();

  const store2 = new ExtensionCatalogStore(dbPath);
  assertEquals(store2.getLayoutVersion(), "namespaced-v1");
  store2.close();
});

Deno.test("ExtensionCatalogStore: setLayoutVersion overwrites previous value", () => {
  using tempDb = makeTempDb();
  const store = new ExtensionCatalogStore(tempDb.path);
  store.setLayoutVersion("v1");
  store.setLayoutVersion("v2");
  assertEquals(store.getLayoutVersion(), "v2");
  store.close();
});

Deno.test("ExtensionCatalogStore: upsert and findByType round-trip source_fingerprint", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ source_fingerprint: "abc123deadbeef" }));
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.source_fingerprint, "abc123deadbeef");
  store.close();
});

Deno.test("ExtensionCatalogStore: source_fingerprint defaults to empty string when omitted from upsert", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow());
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.source_fingerprint, "");
  store.close();
});

Deno.test("ExtensionCatalogStore: migrates pre-#125 schema by adding source_fingerprint column", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));

  // source path under <repoRoot>/.swamp/pulled-extensions/... so the backfill
  // yields an extension_name and the row survives; a path outside the layout
  // would be dropped
  const repoRoot = dirname(dirname(dbPath));
  const sourcePath = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@legacy",
    "pre-125",
    "models",
    "row.ts",
  );
  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path     TEXT NOT NULL PRIMARY KEY,
      type_normalized TEXT NOT NULL,
      kind            TEXT NOT NULL DEFAULT 'model',
      bundle_path     TEXT NOT NULL,
      version         TEXT NOT NULL DEFAULT '',
      description     TEXT NOT NULL DEFAULT '',
      extends_type    TEXT NOT NULL DEFAULT '',
      source_mtime    TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path, version,
      description, extends_type, source_mtime
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sourcePath,
    "@legacy/row",
    "model",
    "/old/bundle.js",
    "2026.01.01.1",
    "",
    "",
    "2026-01-01T00:00:00.000Z",
  );
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);

  // Legacy row survives with empty source_fingerprint — forces a
  // rebundle on the next findStaleFiles pass.
  const legacy = store.findByType("@legacy/row", "model");
  assertEquals(legacy?.source_fingerprint, "");

  store.close();
  const store2 = new ExtensionCatalogStore(dbPath);
  const again = store2.findByType("@legacy/row", "model");
  assertEquals(again?.source_fingerprint, "");
  store2.close();
});

// legacy rows have an empty source_fingerprint; they must survive migration so
// the next findStaleFiles pass rebundles them once, rather than being silently
// backfilled

for (
  const kind of ["report", "datastore", "vault"] as const
) {
  Deno.test(
    `ExtensionCatalogStore: migrates pre-#128 ${kind} row by adding empty source_fingerprint (#128)`,
    () => {
      using tempDb = makeTempDb();
      const dbPath = tempDb.path;
      ensureDirSync(dirname(dbPath));

      // source path under <repoRoot>/.swamp/pulled-extensions/... so the
      // backfill produces an extension_name and the row survives
      const repoRoot = dirname(dirname(dbPath));
      const sourcePath = join(
        repoRoot,
        ".swamp",
        "pulled-extensions",
        "@legacy",
        `${kind}-row`,
        `${kind}s`,
        `${kind}.ts`,
      );

      const seed = new DatabaseSync(dbPath);
      seed.exec(`
        CREATE TABLE bundle_types (
          source_path     TEXT NOT NULL PRIMARY KEY,
          type_normalized TEXT NOT NULL,
          kind            TEXT NOT NULL DEFAULT 'model',
          bundle_path     TEXT NOT NULL,
          version         TEXT NOT NULL DEFAULT '',
          description     TEXT NOT NULL DEFAULT '',
          extends_type    TEXT NOT NULL DEFAULT '',
          source_mtime    TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
      seed.prepare(
        `INSERT INTO bundle_types (
          source_path, type_normalized, kind, bundle_path, version,
          description, extends_type, source_mtime
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sourcePath,
        `@legacy/${kind}-row`,
        kind,
        `/old/${kind}.js`,
        "",
        "",
        "",
        "2026-01-01T00:00:00.000Z",
      );
      seed.close();

      const store = new ExtensionCatalogStore(dbPath);

      const legacy = store.findByType(`@legacy/${kind}-row`, kind);
      assertEquals(legacy?.source_fingerprint, "");
      assertEquals(legacy?.kind, kind);

      store.close();
      const store2 = new ExtensionCatalogStore(dbPath);
      const again = store2.findByType(`@legacy/${kind}-row`, kind);
      assertEquals(again?.source_fingerprint, "");
      store2.close();
    },
  );
}

// opening must backfill extends_type from type_normalized for Indexed extension
// rows, once; empty values made findExtensionsForType miss them and drop their
// methods

/**
 * seeds the full current schema plus the other migration markers, so opening
 * runs only the extends_type backfill
 */
function seedCatalogAwaitingExtendsBackfill(
  dbPath: string,
  rows: Array<{
    sourcePath: string;
    typeNormalized: string;
    kind: string;
    extendsType: string;
    state: string;
  }>,
): void {
  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT '',
      state              TEXT NOT NULL DEFAULT 'Indexed',
      extension_name     TEXT NOT NULL DEFAULT '',
      extension_version  TEXT NOT NULL DEFAULT '',
      last_error         TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const meta = seed.prepare(
    "INSERT INTO bundle_meta (key, value) VALUES (?, 'true')",
  );
  meta.run("migration_applied:per-extension-aggregate-v3");
  const insert = seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path, version,
      description, extends_type, source_mtime, source_fingerprint, state,
      extension_name, extension_version, last_error
    ) VALUES (?, ?, ?, ?, '', '', ?, '', 'fp', ?, '@scope/ext', '1.0.0', '')`,
  );
  for (const r of rows) {
    insert.run(
      r.sourcePath,
      r.typeNormalized,
      r.kind,
      "/bundle.js",
      r.extendsType,
      r.state,
    );
  }
  seed.close();
}

Deno.test("ExtensionCatalogStore: backfills empty extends_type on Indexed extension rows (swamp-club#903)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const sourcePath = join(
    dirname(dirname(dbPath)),
    ".swamp",
    "pulled-extensions",
    "@scope",
    "ext",
    "models",
    "probe.ts",
  );
  seedCatalogAwaitingExtendsBackfill(dbPath, [{
    sourcePath,
    typeNormalized: "@keeb/docker/compose",
    kind: "extension",
    extendsType: "",
    state: "Indexed",
  }]);

  const store = new ExtensionCatalogStore(dbPath);
  const matches = store.findExtensionsForType("@keeb/docker/compose");
  assertEquals(matches.length, 1);
  assertEquals(matches[0].extends_type, "@keeb/docker/compose");
  store.close();
});

Deno.test("ExtensionCatalogStore: extends_type backfill leaves primary and non-Indexed rows untouched (swamp-club#903)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const base = join(dirname(dirname(dbPath)), ".swamp", "pulled-extensions");
  seedCatalogAwaitingExtendsBackfill(dbPath, [
    {
      sourcePath: join(base, "@scope", "base", "models", "thing.ts"),
      typeNormalized: "@scope/base/thing",
      kind: "model",
      extendsType: "",
      state: "Indexed",
    },
    // ValidationFailed extension — typeless, must stay empty so it keeps
    // falling out of findExtensionsForType.
    {
      sourcePath: join(base, "@scope", "broken", "models", "bad.ts"),
      typeNormalized: "",
      kind: "extension",
      extendsType: "",
      state: "ValidationFailed",
    },
  ]);

  const store = new ExtensionCatalogStore(dbPath);
  assertEquals(
    store.findByType("@scope/base/thing", "model")?.extends_type,
    "",
  );
  assertEquals(store.findExtensionsForType("@scope/base/thing").length, 0);
  store.close();
});

Deno.test("ExtensionCatalogStore: extends_type backfill runs at most once (swamp-club#903)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const sourcePath = join(
    dirname(dirname(dbPath)),
    ".swamp",
    "pulled-extensions",
    "@scope",
    "ext",
    "models",
    "probe.ts",
  );
  seedCatalogAwaitingExtendsBackfill(dbPath, [{
    sourcePath,
    typeNormalized: "@keeb/docker/compose",
    kind: "extension",
    extendsType: "",
    state: "Indexed",
  }]);

  const store = new ExtensionCatalogStore(dbPath);
  assertEquals(
    store.findExtensionsForType("@keeb/docker/compose").length,
    1,
  );
  store.close();

  // with the marker set the backfill does not run again, so an injected broken
  // row stays empty; this proves the once-only contract
  const inject = new DatabaseSync(dbPath);
  inject.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path, extends_type, state
    ) VALUES (?, ?, 'extension', '/b.js', '', 'Indexed')`,
  ).run(sourcePath + "2", "@keeb/docker/engine");
  inject.close();

  const store2 = new ExtensionCatalogStore(dbPath);
  assertEquals(store2.findExtensionsForType("@keeb/docker/engine").length, 0);
  store2.close();
});

Deno.test("ExtensionCatalogStore: upsert and findByType round-trip state", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ state: "ValidationFailed" }));
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.state, "ValidationFailed");
  store.close();
});

Deno.test("ExtensionCatalogStore: state defaults to 'Indexed' when omitted from upsert", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow());
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.state, "Indexed");
  store.close();
});

Deno.test("ExtensionCatalogStore: upsert without state preserves existing non-default state", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ state: "ValidationFailed" }));
  store.upsert(makeRow());
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.state, "ValidationFailed");
  store.close();
});

Deno.test("ExtensionCatalogStore: upsert with explicit state overwrites existing state", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ state: "ValidationFailed" }));
  store.upsert(makeRow({ state: "Indexed" }));
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.state, "Indexed");
  store.close();
});

Deno.test("ExtensionCatalogStore: upsert without state preserves existing last_error", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ state: "BundleBuildFailed", last_error: "boom" }));
  store.upsert(makeRow());
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.state, "BundleBuildFailed");
  assertEquals(found?.last_error, "boom");
  store.close();
});

Deno.test("ExtensionCatalogStore: canonicalized source_path resolves via deriveExtensionIdentity", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const windowsPath = "C:\\Users\\runner\\repo\\extensions\\models\\echo.ts";
  const canonicalized = canonicalizePathFor(windowsPath, true);

  store.upsert(makeRow({ source_path: canonicalized }));
  const found = store.findBySourcePath(canonicalized);
  assertEquals(found !== undefined, true, "row must be retrievable");

  const identity = deriveExtensionIdentity(
    canonicalized,
    "c:/users/runner/repo",
  );
  assertEquals(
    identity !== null,
    true,
    "canonicalized path must resolve to a valid identity",
  );
  assertEquals(identity?.name, "@local/repo");
  store.close();
});

Deno.test("ExtensionCatalogStore: findBySourcePath canonicalizes input before lookup", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const canonical = canonicalizePathFor(
    "C:\\Users\\runner\\repo\\extensions\\models\\echo.ts",
    true,
  );
  store.upsert(makeRow({ source_path: canonical }));

  const foundViaCanonical = store.findBySourcePath(canonical);
  assertEquals(
    foundViaCanonical !== undefined,
    true,
    "lookup via canonical path must find the row",
  );

  const foundViaNative = store.findBySourcePath(
    canonicalizePathFor(
      "C:\\Users\\Runner\\Repo\\extensions\\models\\echo.ts",
      true,
    ),
  );
  assertEquals(
    foundViaNative !== undefined,
    true,
    "lookup via differently-cased Windows path must find the same row after canonicalization",
  );
  store.close();
});

Deno.test("ExtensionCatalogStore: removeBySourcePath deletes by exact stored path", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const canonical = canonicalizePathFor(
    "C:\\Users\\runner\\repo\\extensions\\models\\echo.ts",
    true,
  );
  store.upsert(makeRow({ source_path: canonical }));
  assertEquals(store.count(), 1);

  store.removeBySourcePath(canonical);
  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("ExtensionCatalogStore: upsert with explicit state overwrites both state and last_error", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ state: "BundleBuildFailed", last_error: "boom" }));
  store.upsert(makeRow({ state: "Indexed", last_error: "" }));
  const found = store.findByType("@myorg/echo", "model");
  assertEquals(found?.state, "Indexed");
  assertEquals(found?.last_error, "");
  store.close();
});

Deno.test("ExtensionCatalogStore: findByKind returns rows regardless of state", () => {
  // findStaleFiles relies on findByKind seeing ValidationFailed rows so their
  // stable broken fingerprint ends the rebundle loop; filter at registration
  // call sites, never in the store
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const repoRoot = dirname(dirname(dbPath));
  const healthyPath = join(repoRoot, "extensions", "models", "healthy.ts");
  const brokenPath = join(repoRoot, "extensions", "models", "broken.ts");

  store.upsert(makeRow({
    type_normalized: "@myorg/healthy",
    source_path: healthyPath,
    state: "Indexed",
  }));
  store.upsert(makeRow({
    type_normalized: "",
    source_path: brokenPath,
    state: "ValidationFailed",
  }));

  const rows = store.findByKind("model");
  assertEquals(rows.length, 2);
  const failed = rows.find((r) =>
    r.source_path === canonicalizePath(brokenPath)
  );
  const healthy = rows.find((r) =>
    r.source_path === canonicalizePath(healthyPath)
  );
  assertEquals(failed?.state, "ValidationFailed");
  assertEquals(healthy?.state, "Indexed");
  store.close();
});

Deno.test("ExtensionCatalogStore: migrates pre-#209 schema by adding validation_failed column", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));

  const repoRoot = dirname(dirname(dbPath));
  const sourcePath = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@legacy",
    "pre-209",
    "models",
    "row.ts",
  );
  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path, version,
      description, extends_type, source_mtime, source_fingerprint
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sourcePath,
    "@legacy/row",
    "model",
    "/old/bundle.js",
    "2026.01.01.1",
    "",
    "",
    "2026-01-01T00:00:00.000Z",
    "deadbeef",
  );
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);

  const legacy = store.findByType("@legacy/row", "model");
  assertEquals(legacy?.source_fingerprint, "deadbeef");
  assertEquals(legacy?.state, "Indexed");

  store.close();
  const store2 = new ExtensionCatalogStore(dbPath);
  const again = store2.findByType("@legacy/row", "model");
  assertEquals(again?.state, "Indexed");
  store2.close();
});

Deno.test("ExtensionCatalogStore: migrates post-#1286 schema by backfilling state from validation_failed", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));

  // source paths under <repoRoot>/.swamp/pulled-extensions/... so the backfill
  // produces an extension_name and the rows survive
  const repoRoot = dirname(dirname(dbPath));
  const healthyPath = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@legacy",
    "post-1286",
    "models",
    "healthy.ts",
  );
  const brokenPath = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@legacy",
    "post-1286",
    "models",
    "broken.ts",
  );

  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT '',
      validation_failed  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const insert = seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path, version,
      description, extends_type, source_mtime, source_fingerprint,
      validation_failed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    healthyPath,
    "@legacy/healthy",
    "model",
    "/old/healthy.js",
    "2026.01.01.1",
    "",
    "",
    "2026-01-01T00:00:00.000Z",
    "feedface",
    0,
  );
  insert.run(
    brokenPath,
    "",
    "model",
    "/old/broken.js",
    "",
    "",
    "",
    "2026-01-01T00:00:00.000Z",
    "cafebabe",
    1,
  );
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);
  const rows = store.findByKind("model");
  assertEquals(rows.length, 2);
  // compare the canonical form: migration canonicalized every source_path,
  // which on Windows means lowercase with forward slashes
  const healthy = rows.find((r) =>
    r.source_path === canonicalizePath(healthyPath)
  );
  const broken = rows.find((r) =>
    r.source_path === canonicalizePath(brokenPath)
  );
  assertEquals(healthy?.state, "Indexed");
  assertEquals(broken?.state, "ValidationFailed");
  store.close();
});

Deno.test("ExtensionCatalogStore: W1a migration backfills extension_name for pulled rows (extension_version intentionally empty per Option A)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));
  const repoRoot = dirname(dirname(dbPath));
  const sourcePath = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@scope",
    "foo",
    "models",
    "x.ts",
  );

  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT '',
      validation_failed  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path
    ) VALUES (?, ?, ?, ?)`,
  ).run(sourcePath, "@scope/foo/x", "model", "/bundle/x.js");
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);
  // reads identity columns via SQL because the catalog does not expose
  // extension_name/version; looks up the canonical source_path, which differs
  // from the seeded form on Windows
  const probe = (store as unknown as {
    db: DatabaseSync;
  }).db.prepare(
    "SELECT extension_name, extension_version FROM bundle_types WHERE source_path = ?",
  ).get(canonicalizePath(sourcePath)) as {
    extension_name: string;
    extension_version: string;
  };
  assertEquals(probe.extension_name, "@scope/foo");
  assertEquals(probe.extension_version, "");
  store.close();
});

Deno.test("ExtensionCatalogStore: W1a migration backfills @local/<repo> for rows under extensions/<kind>/ (version 0.0.0)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));
  const repoRoot = dirname(dirname(dbPath));
  const sourcePath = join(repoRoot, "extensions", "models", "echo.ts");

  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT '',
      validation_failed  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path
    ) VALUES (?, ?, ?, ?)`,
  ).run(sourcePath, "@org/echo", "model", "/bundle/echo.js");
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);
  const probe = (store as unknown as {
    db: DatabaseSync;
  }).db.prepare(
    "SELECT extension_name, extension_version FROM bundle_types WHERE source_path = ?",
  ).get(canonicalizePath(sourcePath)) as {
    extension_name: string;
    extension_version: string;
  };
  // basename(repoRoot) varies by run, so assert only the @local/ prefix and the
  // 0.0.0 version
  assertEquals(probe.extension_name.startsWith("@local/"), true);
  assertEquals(probe.extension_version, "0.0.0");
  store.close();
});

Deno.test("ExtensionCatalogStore: W1a migration drops rows whose path doesn't match the heuristic (and post-condition verify rebuild path)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));

  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT '',
      validation_failed  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO bundle_meta (key, value) VALUES ('populated:model', 'true');
  `);
  seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path
    ) VALUES (?, ?, ?, ?)`,
  ).run("/some/random/path/x.ts", "@unknown/x", "model", "/bundle/x.js");
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);
  // an unrecognized layout yields no extension_name and the row is dropped; the
  // post-condition passes, so the cold-start rebuild does not fire
  assertEquals(store.count(), 0);
  // populated:model survives — only the cold-start rebuild path
  // clears it, and the post-condition succeeded.
  assertEquals(store.isPopulated("model"), true);
  store.close();
});

Deno.test("ExtensionCatalogStore: W1a migration backfills mixed pulled + local + unmatched rows in a single pass", () => {
  // whole-pipeline test: pulled rows get an extension_name with empty version,
  // local rows get @local/<repo>/0.0.0, unmatched rows are dropped,
  // validation_failed rows become ValidationFailed
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));
  const repoRoot = dirname(dirname(dbPath));

  const pulledHealthy = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@scope",
    "alpha",
    "models",
    "ok.ts",
  );
  const pulledBroken = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@scope",
    "alpha",
    "models",
    "broken.ts",
  );
  const pulledOtherExt = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@scope",
    "beta",
    "vaults",
    "secret.ts",
  );
  const localPath = join(repoRoot, "extensions", "models", "echo.ts");
  const sourceMountedPath = "/external/srcdir/extensions/models/raw.ts";
  const unmatchedPath = "/some/legacy/path/orphan.ts";

  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT '',
      validation_failed  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const insert = seed.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path,
      validation_failed
    ) VALUES (?, ?, ?, ?, ?)`,
  );
  insert.run(pulledHealthy, "@scope/alpha/ok", "model", "/b/ok.js", 0);
  insert.run(pulledBroken, "", "model", "/b/broken.js", 1);
  insert.run(
    pulledOtherExt,
    "@scope/beta/secret",
    "vault",
    "/b/secret.js",
    0,
  );
  insert.run(localPath, "@org/echo", "model", "/b/echo.js", 0);
  insert.run(sourceMountedPath, "@org/raw", "model", "/b/raw.js", 0);
  insert.run(unmatchedPath, "@legacy/orphan", "model", "/b/orphan.js", 0);
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);
  const rows = (store as unknown as { db: DatabaseSync }).db.prepare(
    `SELECT source_path, extension_name, extension_version, state
       FROM bundle_types ORDER BY source_path`,
  ).all() as Array<{
    source_path: string;
    extension_name: string;
    extension_version: string;
    state: string;
  }>;

  // migration canonicalized every source_path; on Windows the seeded paths are
  // backslash form, so look up the canonical form to pass on both platforms
  const cPulledHealthy = canonicalizePath(pulledHealthy);
  const cPulledBroken = canonicalizePath(pulledBroken);
  const cPulledOtherExt = canonicalizePath(pulledOtherExt);
  const cLocalPath = canonicalizePath(localPath);
  const cSourceMountedPath = canonicalizePath(sourceMountedPath);
  const cUnmatchedPath = canonicalizePath(unmatchedPath);

  assertEquals(rows.length, 5);
  assertEquals(
    rows.find((r) => r.source_path === cUnmatchedPath),
    undefined,
    "unmatched-path row must be dropped by the DELETE step",
  );

  const byPath = new Map(rows.map((r) => [r.source_path, r]));

  assertEquals(byPath.get(cPulledHealthy)?.extension_name, "@scope/alpha");
  assertEquals(byPath.get(cPulledHealthy)?.extension_version, "");
  assertEquals(byPath.get(cPulledHealthy)?.state, "Indexed");

  assertEquals(byPath.get(cPulledBroken)?.extension_name, "@scope/alpha");
  assertEquals(byPath.get(cPulledBroken)?.extension_version, "");
  assertEquals(byPath.get(cPulledBroken)?.state, "ValidationFailed");

  assertEquals(byPath.get(cPulledOtherExt)?.extension_name, "@scope/beta");
  assertEquals(byPath.get(cPulledOtherExt)?.extension_version, "");
  assertEquals(byPath.get(cPulledOtherExt)?.state, "Indexed");

  const expectedLocalName = `@local/${
    canonicalizePath(repoRoot).split("/").filter((s) => s.length > 0).pop()
  }`;
  assertEquals(byPath.get(cLocalPath)?.extension_name, expectedLocalName);
  assertEquals(byPath.get(cLocalPath)?.extension_version, "0.0.0");
  assertEquals(byPath.get(cLocalPath)?.state, "Indexed");

  // source-mounted rows roll up into the same @local/<repo> aggregate as local
  // rows, wherever the source dir lives
  assertEquals(
    byPath.get(cSourceMountedPath)?.extension_name,
    expectedLocalName,
  );
  assertEquals(byPath.get(cSourceMountedPath)?.extension_version, "0.0.0");
  assertEquals(byPath.get(cSourceMountedPath)?.state, "Indexed");

  store.close();
});

// the cold-start rebuild is the only defense when the migration post-condition
// throws on a silent backfill bug, so its contract is tested directly through a
// private-method cast

Deno.test("ExtensionCatalogStore: runColdStartRebuild empties bundle_types, clears populated:* keys, marks migration applied", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  const repoRoot = dirname(dirname(dbPath));

  const sourcePath = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@scope",
    "foo",
    "models",
    "x.ts",
  );
  store.upsert({
    source_path: sourcePath,
    type_normalized: "@scope/foo/x",
    kind: "model",
    bundle_path: "/b/x.js",
    version: "1.0.0",
    description: "",
    extends_type: "",
    source_mtime: "",
  });
  store.markPopulated("model");
  store.markPopulated("vault");
  assertEquals(store.count(), 1);
  assertEquals(store.isPopulated("model"), true);
  assertEquals(store.isPopulated("vault"), true);

  (store as unknown as { runColdStartRebuild: () => void })
    .runColdStartRebuild();

  // after rebuild: bundle_types is empty, populated:* keys are cleared so
  // loaders re-discover from disk, and the migration marker is set so restarts
  // skip the data migration
  assertEquals(store.count(), 0);
  assertEquals(store.isPopulated("model"), false);
  assertEquals(store.isPopulated("vault"), false);
  const markerProbe = (store as unknown as { db: DatabaseSync }).db.prepare(
    `SELECT value FROM bundle_meta
         WHERE key = 'migration_applied:per-extension-aggregate-v3'`,
  ).get() as { value: string } | undefined;
  assertEquals(markerProbe?.value, "true");

  store.close();

  // reopening is a no-op: the marker is set, so the data phase is skipped and
  // the catalog stays empty
  const store2 = new ExtensionCatalogStore(dbPath);
  assertEquals(store2.count(), 0);
  assertEquals(store2.isPopulated("model"), false);
  store2.close();
});

// a lock error in the data-migration transaction must roll back and propagate
// so initializeWithRetry retries; only real migration failures rebuild, because
// a rebuild wipes the catalog

type MigrationInternals = {
  db: DatabaseSync;
  migrateSchema: () => void;
  isDataMigrationApplied: () => boolean;
  backfillExtensionIdentity: () => void;
};

function openStoreWithPendingMigration(dbPath: string): {
  store: ExtensionCatalogStore;
  internals: MigrationInternals;
} {
  const store = new ExtensionCatalogStore(dbPath);
  const repoRoot = dirname(dirname(dbPath));
  store.upsert(makeRow({
    source_path: join(
      repoRoot,
      ".swamp",
      "pulled-extensions",
      "@scope",
      "foo",
      "models",
      "x.ts",
    ),
    type_normalized: "@scope/foo/x",
  }));
  store.markPopulated("model");
  const internals = store as unknown as MigrationInternals;
  internals.db.prepare("DELETE FROM bundle_meta WHERE key = ?").run(
    "migration_applied:per-extension-aggregate-v3",
  );
  return { store, internals };
}

Deno.test("ExtensionCatalogStore: data migration rethrows a lock error without a cold-start rebuild", () => {
  using tempDb = makeTempDb();
  const { store, internals } = openStoreWithPendingMigration(tempDb.path);
  try {
    internals.backfillExtensionIdentity = () => {
      throw new Error("database is locked");
    };

    assertThrows(
      () => internals.migrateSchema(),
      Error,
      "database is locked",
    );

    // Rolled back, not rebuilt: the row and populated flag survive and
    // the marker stays unset so the retry runs the migration again.
    assertEquals(store.count(), 1);
    assertEquals(store.isPopulated("model"), true);
    assertEquals(internals.isDataMigrationApplied(), false);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: data migration falls back to cold-start rebuild on a non-lock error", () => {
  using tempDb = makeTempDb();
  const { store, internals } = openStoreWithPendingMigration(tempDb.path);
  try {
    internals.backfillExtensionIdentity = () => {
      throw new Error("backfill heuristic gap");
    };

    internals.migrateSchema();

    assertEquals(store.count(), 0);
    assertEquals(store.isPopulated("model"), false);
    assertEquals(internals.isDataMigrationApplied(), true);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: data migration skips work another process applied while it waited for the lock", () => {
  using tempDb = makeTempDb();
  const { store, internals } = openStoreWithPendingMigration(tempDb.path);
  try {
    // The outer fast-path check sees no marker; the re-check under the
    // write lock sees the marker another process committed meanwhile.
    let checks = 0;
    internals.isDataMigrationApplied = () => ++checks > 1;
    let backfills = 0;
    internals.backfillExtensionIdentity = () => {
      backfills++;
    };

    internals.migrateSchema();

    assertEquals(checks, 2);
    assertEquals(backfills, 0);
    assertEquals(store.count(), 1);
    // The early return ended the transaction: a new one can begin.
    store.runInTransaction(() => store.markPopulated("vault"));
    assertEquals(store.isPopulated("vault"), true);
  } finally {
    store.close();
  }
});

// canary: a rescan upsert must not reset migration-backfilled
// extension_name/version; ON CONFLICT DO UPDATE leaves identity columns out of
// SET, where INSERT OR REPLACE would clear them

Deno.test("ExtensionCatalogStore: upsert preserves migration-backfilled extension_name/extension_version on UPDATE (ADV-V3-1 canary)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const sourcePath = "/test/repo/extensions/models/echo.ts";
  (store as unknown as { db: DatabaseSync }).db.prepare(
    `INSERT INTO bundle_types (
      source_path, type_normalized, kind, bundle_path,
      extension_name, extension_version, state
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sourcePath,
    "@myorg/echo",
    "model",
    "/bundle/echo-v1.js",
    "@scope/echo",
    "1.2.3",
    "Indexed",
  );

  store.upsert(makeRow({
    source_path: sourcePath,
    type_normalized: "@myorg/echo",
    kind: "model",
    bundle_path: "/bundle/echo-v2.js",
    version: "2026.05.04.1",
  }));

  // Identity columns: UNCHANGED. This is the canary — under
  // INSERT OR REPLACE these would have been reset to ''.
  const probe = (store as unknown as { db: DatabaseSync }).db.prepare(
    `SELECT extension_name, extension_version, state, bundle_path, version
       FROM bundle_types WHERE source_path = ?`,
  ).get(sourcePath) as {
    extension_name: string;
    extension_version: string;
    state: string;
    bundle_path: string;
    version: string;
  };
  assertEquals(probe.extension_name, "@scope/echo");
  assertEquals(probe.extension_version, "1.2.3");
  assertEquals(probe.bundle_path, "/bundle/echo-v2.js");
  assertEquals(probe.version, "2026.05.04.1");
  // state is in the SET list and defaults to 'Indexed' when callers
  // omit it (which the loader's upsert always does — only
  // markCatalogValidationFailed sets state explicitly).
  assertEquals(probe.state, "Indexed");
  store.close();
});

Deno.test("ExtensionCatalogStore: W1b drop-validation_failed migration removes the column and preserves all rows + indexes", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE bundle_types (
      source_path        TEXT NOT NULL PRIMARY KEY,
      type_normalized    TEXT NOT NULL,
      kind               TEXT NOT NULL DEFAULT 'model',
      bundle_path        TEXT NOT NULL,
      version            TEXT NOT NULL DEFAULT '',
      description        TEXT NOT NULL DEFAULT '',
      extends_type       TEXT NOT NULL DEFAULT '',
      source_mtime       TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL DEFAULT '',
      validation_failed  INTEGER NOT NULL DEFAULT 0,
      state              TEXT NOT NULL DEFAULT 'Indexed',
      extension_name     TEXT NOT NULL DEFAULT '',
      extension_version  TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX idx_bundle_types_kind ON bundle_types(kind);
    CREATE INDEX idx_bundle_types_extends ON bundle_types(extends_type);
    CREATE INDEX idx_bundle_types_type ON bundle_types(type_normalized, kind);
    CREATE TABLE bundle_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const insert = seed.prepare(
    `INSERT INTO bundle_types (source_path, type_normalized, kind, bundle_path, validation_failed, state, extension_name, extension_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    `${repoRoot}/extensions/models/healthy.ts`,
    "@local/healthy",
    "model",
    "/bundle/healthy.js",
    0,
    "Indexed",
    "@local/" + dirname(dbPath).split("/").pop(),
    "0.0.0",
  );
  insert.run(
    `${repoRoot}/extensions/models/broken.ts`,
    "",
    "model",
    "/bundle/broken.js",
    1,
    "ValidationFailed",
    "@local/" + dirname(dbPath).split("/").pop(),
    "0.0.0",
  );
  seed.close();

  const store = new ExtensionCatalogStore(dbPath);

  const pragmaProbe = new DatabaseSync(dbPath);
  const cols = pragmaProbe.prepare(
    "SELECT name FROM pragma_table_info('bundle_types')",
  ).all() as Array<{ name: string }>;
  assertEquals(
    cols.some((c) => c.name === "validation_failed"),
    false,
    "validation_failed column must be dropped",
  );

  const indexes = pragmaProbe.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='bundle_types' AND name NOT LIKE 'sqlite_%'",
  ).all() as Array<{ name: string }>;
  const indexNames = indexes.map((i) => i.name).sort();
  assertEquals(
    indexNames,
    [
      "idx_bundle_types_extends",
      "idx_bundle_types_kind",
      "idx_bundle_types_type",
    ],
  );

  const rowCount =
    (pragmaProbe.prepare("SELECT COUNT(*) AS cnt FROM bundle_types").get() as
      | { cnt: number }
      | undefined)?.cnt ?? 0;
  assertEquals(rowCount, 2);
  const healthy = store.findByType("@local/healthy", "model");
  assertEquals(healthy?.state, "Indexed");
  const broken = store.findAll().find((r) =>
    r.source_path.endsWith("broken.ts")
  );
  assertEquals(broken?.state, "ValidationFailed");

  const marker = pragmaProbe.prepare(
    "SELECT value FROM bundle_meta WHERE key = ?",
  ).get("migration_applied:validation-failed-dropped-v1") as
    | { value: string }
    | undefined;
  assertEquals(marker?.value, "true");

  pragmaProbe.close();
  store.close();
});

Deno.test("ExtensionCatalogStore: W1b drop-validation_failed migration is idempotent (second run is a no-op)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store1 = new ExtensionCatalogStore(dbPath);
  store1.close();

  const store2 = new ExtensionCatalogStore(dbPath);
  const probe = new DatabaseSync(dbPath);
  const cols = probe.prepare(
    "SELECT name FROM pragma_table_info('bundle_types')",
  ).all() as Array<{ name: string }>;
  assertEquals(
    cols.some((c) => c.name === "validation_failed"),
    false,
  );
  const marker = probe.prepare(
    "SELECT value FROM bundle_meta WHERE key = ?",
  ).get("migration_applied:validation-failed-dropped-v1") as
    | { value: string }
    | undefined;
  assertEquals(marker?.value, "true");
  probe.close();
  store2.close();
});

Deno.test("ExtensionCatalogStore: W1b drop-validation_failed migration ROLLBACKs cleanly on mid-dance failure", () => {
  // proves the recreate-table migration is atomic: a failure on the second
  // CREATE INDEX must ROLLBACK, keeping schema and rows and leaving the marker
  // unset so the next run retries
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  const store = new ExtensionCatalogStore(dbPath);
  // deno-lint-ignore no-explicit-any
  const internal = store as any;
  internal.db.exec(
    "ALTER TABLE bundle_types ADD COLUMN validation_failed INTEGER NOT NULL DEFAULT 0",
  );
  internal.db.exec(
    "DELETE FROM bundle_meta WHERE key = 'migration_applied:validation-failed-dropped-v1'",
  );
  const seedRow = (suffix: string, vf: number) =>
    internal.db.exec(
      `INSERT INTO bundle_types (
        source_path, type_normalized, kind, bundle_path, validation_failed
      ) VALUES (
        '/repo/extensions/models/${suffix}.ts',
        '@local/test/${suffix}',
        'model',
        '/bundle/${suffix}.js',
        ${vf}
      )`,
    );
  seedRow("alpha", 0);
  seedRow("beta", 1);

  const colsBefore = (internal.db.prepare(
    "SELECT name FROM pragma_table_info('bundle_types')",
  ).all() as Array<{ name: string }>).map((r) => r.name).sort();
  const rowCountBefore = (internal.db.prepare(
    "SELECT COUNT(*) AS cnt FROM bundle_types",
  ).get() as { cnt: number }).cnt;

  const realExec = internal.db.exec.bind(internal.db);
  let createIndexCount = 0;
  internal.db.exec = (sql: string) => {
    if (/^\s*CREATE\s+INDEX/i.test(sql)) {
      createIndexCount++;
      if (createIndexCount === 2) {
        throw new Error("FAULT INJECTED: second CREATE INDEX failed");
      }
    }
    return realExec(sql);
  };

  let thrown: unknown;
  try {
    internal.dropValidationFailedColumn();
  } catch (e) {
    thrown = e;
  }
  assert(
    thrown instanceof Error &&
      thrown.message.includes("FAULT INJECTED"),
    "expected the injected fault to propagate after ROLLBACK",
  );

  internal.db.exec = realExec;

  const colsAfter = (internal.db.prepare(
    "SELECT name FROM pragma_table_info('bundle_types')",
  ).all() as Array<{ name: string }>).map((r) => r.name).sort();
  assertEquals(colsAfter, colsBefore);

  const rowCountAfter = (internal.db.prepare(
    "SELECT COUNT(*) AS cnt FROM bundle_types",
  ).get() as { cnt: number }).cnt;
  assertEquals(rowCountAfter, rowCountBefore);
  const beta = internal.db.prepare(
    "SELECT validation_failed FROM bundle_types WHERE source_path LIKE '%beta.ts'",
  ).get() as { validation_failed: number } | undefined;
  assertEquals(beta?.validation_failed, 1);

  // (c) All 3 original indexes still present (DROP TABLE inside the
  // failed transaction was rolled back, so the original indexes
  // attached to the original table survive).
  const indexes = (internal.db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='bundle_types' AND name NOT LIKE 'sqlite_%'",
  ).all() as Array<{ name: string }>).map((r) => r.name).sort();
  assertEquals(
    indexes,
    [
      "idx_bundle_types_extends",
      "idx_bundle_types_kind",
      "idx_bundle_types_type",
    ],
  );

  // (d) Marker NOT set — the next migrateSchema run will retry the
  // dance from scratch instead of falsely short-circuiting.
  const marker = internal.db.prepare(
    "SELECT value FROM bundle_meta WHERE key = ?",
  ).get("migration_applied:validation-failed-dropped-v1") as
    | { value: string }
    | undefined;
  assertEquals(marker, undefined);

  store.close();
});

Deno.test({
  name:
    "ExtensionCatalogStore: recovers from read-only catalog by deleting and recreating",
  ignore: Deno.build.os === "windows",
  fn() {
    using tempDb = makeTempDb();
    const dbPath = tempDb.path;

    const seed = new DatabaseSync(dbPath);
    seed.exec("PRAGMA journal_mode=WAL");
    seed.exec(`
      CREATE TABLE bundle_types (
        source_path        TEXT NOT NULL PRIMARY KEY,
        type_normalized    TEXT NOT NULL,
        kind               TEXT NOT NULL DEFAULT 'model',
        bundle_path        TEXT NOT NULL,
        version            TEXT NOT NULL DEFAULT '',
        description        TEXT NOT NULL DEFAULT '',
        extends_type       TEXT NOT NULL DEFAULT '',
        source_mtime       TEXT NOT NULL DEFAULT '',
        source_fingerprint TEXT NOT NULL DEFAULT '',
        state              TEXT NOT NULL DEFAULT 'Indexed',
        extension_name     TEXT NOT NULL DEFAULT '',
        extension_version  TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE bundle_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    seed.exec(
      "INSERT INTO bundle_meta (key, value) VALUES ('migration_applied:per-extension-aggregate-v3', 'true')",
    );
    seed.exec(
      "INSERT INTO bundle_meta (key, value) VALUES ('migration_applied:validation-failed-dropped-v1', 'true')",
    );
    seed.close();

    Deno.chmodSync(dbPath, 0o444);

    const store = new ExtensionCatalogStore(dbPath);

    store.upsert(makeRow({ source_path: "/test/echo.ts" }));
    const rows = store.findByKind("model");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].source_path, "/test/echo.ts");

    store.close();

    try {
      Deno.removeSync(dbPath);
    } catch { /* withTempDir handles cleanup */ }
  },
});

Deno.test("ExtensionCatalogStore: runInTransaction retries on database-is-locked then succeeds", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  let callCount = 0;
  try {
    store.runInTransaction(() => {
      callCount++;
      if (callCount <= 2) {
        throw new Error("ERR_SQLITE_ERROR: database is locked");
      }
      store.upsert(makeRow({
        type_normalized: "@org/retry-test",
        source_path: "/repo/retry.ts",
      }));
    });

    assert(
      callCount === 3,
      `fn should have been called 3 times, got ${callCount}`,
    );
    const row = store.findByType("@org/retry-test", "model");
    assert(row !== undefined, "row should exist after retried transaction");
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: runInTransaction gives up after MAX_RETRIES on persistent lock", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  let callCount = 0;
  try {
    assertThrows(
      () => {
        store.runInTransaction(() => {
          callCount++;
          throw new Error("ERR_SQLITE_ERROR: database is locked");
        });
      },
      Error,
      "database is locked",
    );
    // MAX_RETRIES is 5, so fn runs 6 times (attempt 0 through 5).
    assertEquals(callCount, 6);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: runInTransaction throws non-lock errors immediately", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  try {
    assertThrows(
      () => {
        store.runInTransaction(() => {
          throw new Error("application-level failure");
        });
      },
      Error,
      "application-level failure",
    );
  } finally {
    store.close();
  }
});

Deno.test("pruneUnreachableSources: removes rows outside the repo root", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(
    makeRow({
      source_path: join(repoRoot, ".swamp", "pulled-extensions", "echo.ts"),
      type_normalized: "@test/local",
      kind: "model",
    }),
  );
  store.upsert(
    makeRow({
      source_path:
        "/workspace/.swamp/pulled-extensions/@swamp/echo/models/echo.ts",
      type_normalized: "@swamp/echo",
      kind: "model",
    }),
  );

  const pruned = store.pruneUnreachableSources(repoRoot);

  assertEquals(pruned.length, 1);
  assertEquals(
    pruned[0],
    "/workspace/.swamp/pulled-extensions/@swamp/echo/models/echo.ts",
  );
  assertEquals(store.findAll().length, 1);
  assertEquals(store.findAll()[0].type_normalized, "@test/local");

  store.close();
});

Deno.test("pruneUnreachableSources: skips Tombstoned rows even if outside repo root", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(
    makeRow({
      source_path: "/workspace/tombstoned.ts",
      type_normalized: "@test/tombstoned",
      kind: "model",
      state: "Tombstoned",
    }),
  );

  const pruned = store.pruneUnreachableSources(repoRoot);

  assertEquals(pruned.length, 0);
  assertEquals(store.findAll().length, 1);

  store.close();
});

Deno.test("pruneUnreachableSources: preserves all rows under the repo root", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(
    makeRow({
      source_path: join(repoRoot, "extensions", "models", "a.ts"),
      type_normalized: "@test/a",
      kind: "model",
    }),
  );
  store.upsert(
    makeRow({
      source_path: join(repoRoot, ".swamp", "pulled-extensions", "b.ts"),
      type_normalized: "@test/b",
      kind: "datastore",
    }),
  );

  const pruned = store.pruneUnreachableSources(repoRoot);

  assertEquals(pruned.length, 0);
  assertEquals(store.findAll().length, 2);

  store.close();
});

Deno.test("pruneUnreachableSources: preserves rows in protectedPaths even if outside repo root", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  const externalPath = "/external/repo/extensions/models/ext.ts";
  const stalePath =
    "/workspace/.swamp/pulled-extensions/@swamp/echo/models/echo.ts";

  store.upsert(
    makeRow({
      source_path: join(repoRoot, "extensions", "models", "local.ts"),
      type_normalized: "@test/local",
      kind: "model",
    }),
  );
  store.upsert(
    makeRow({
      source_path: externalPath,
      type_normalized: "@test/ext",
      kind: "model",
    }),
  );
  store.upsert(
    makeRow({
      source_path: stalePath,
      type_normalized: "@swamp/echo",
      kind: "model",
    }),
  );

  const protectedPaths = new Set([externalPath]);
  const pruned = store.pruneUnreachableSources(repoRoot, protectedPaths);

  assertEquals(pruned.length, 1);
  assertEquals(pruned[0], stalePath);
  assertEquals(store.findAll().length, 2);

  store.close();
});

Deno.test("pruneUnreachableSources: keeps rows of live sources under a mounted dir (swamp-club#2563)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  const mounted = "/mnt/shared/extensions/models/live.ts";
  const mountedMissing = "/mnt/shared/extensions/models/deleted.ts";
  const besideMount = "/mnt/shared/extensions/models-other/x.ts";
  const copiedRepo = "/old/repo/extensions/models/local.ts";
  for (
    const [path, type] of [
      [mounted, "@test/live"],
      [mountedMissing, "@test/deleted"],
      [besideMount, "@test/beside"],
      [copiedRepo, "@test/copied"],
    ]
  ) {
    store.upsert(makeRow({ source_path: path, type_normalized: type }));
  }

  const pruned = store.pruneUnreachableSources(repoRoot, undefined, {
    dirs: [canonicalizePath("/mnt/shared/extensions/models")],
    sourceExists: (p) => p !== mountedMissing,
  });

  assertEquals(pruned.sort(), [besideMount, copiedRepo, mountedMissing].sort());
  assertEquals(store.findAll().map((r) => r.source_path), [mounted]);

  store.close();
});

Deno.test("settleMountedTypeConflicts: a local row wins over a mounted row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  const local = join(repoRoot, "extensions", "models", "local.ts");
  const mounted = "/mnt/shared/extensions/models/probe.ts";
  store.upsert(makeRow({ source_path: mounted, type_normalized: "@t/probe" }));
  store.upsert(makeRow({ source_path: local, type_normalized: "@t/probe" }));

  const conflicts = store.settleMountedTypeConflicts(repoRoot, [
    canonicalizePath("/mnt/shared/extensions/models"),
  ]);

  assertEquals(conflicts.length, 1);
  // The catalog stores canonical paths (lowercase, forward slashes on
  // Windows).
  assertEquals(conflicts[0].winner.source_path, canonicalizePath(local));
  assertEquals(conflicts[0].loser.source_path, canonicalizePath(mounted));
  assertEquals(store.findBySourcePath(local)?.type_normalized, "@t/probe");
  assertEquals(store.findBySourcePath(mounted)?.type_normalized, "");

  store.close();
});

Deno.test("settleMountedTypeConflicts: the earlier mount wins, whatever the path order", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  const first = "/z/extensions/models/probe.ts";
  const second = "/a/extensions/models/probe.ts";
  store.upsert(makeRow({ source_path: second, type_normalized: "@t/probe" }));
  store.upsert(makeRow({ source_path: first, type_normalized: "@t/probe" }));

  store.settleMountedTypeConflicts(repoRoot, [
    canonicalizePath("/z/extensions/models"),
    canonicalizePath("/a/extensions/models"),
  ]);

  assertEquals(store.findBySourcePath(first)?.type_normalized, "@t/probe");
  assertEquals(store.findBySourcePath(second)?.type_normalized, "");

  store.close();
});

Deno.test("settleMountedTypeConflicts: leaves pulled rows, local-vs-local and repos without mounts alone", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = canonicalizePath(dirname(dirname(dbPath)));
  const store = new ExtensionCatalogStore(dbPath);

  const mounted = "/mnt/shared/extensions/models/probe.ts";
  const pulled = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@t",
    "probe",
    "models",
    "probe.ts",
  );
  const localA = join(repoRoot, "extensions", "models", "a.ts");
  const localB = join(repoRoot, "extensions", "models", "b.ts");
  store.upsert(makeRow({ source_path: mounted, type_normalized: "@t/probe" }));
  store.upsert(makeRow({ source_path: pulled, type_normalized: "@t/probe" }));
  store.upsert(makeRow({ source_path: localA, type_normalized: "@t/dup" }));
  store.upsert(makeRow({ source_path: localB, type_normalized: "@t/dup" }));

  assertEquals(store.settleMountedTypeConflicts(repoRoot, []), []);
  assertEquals(
    store.settleMountedTypeConflicts(repoRoot, [
      canonicalizePath("/mnt/shared/extensions/models"),
    ]),
    [],
  );
  for (const row of store.findAll()) {
    assertEquals(row.type_normalized.length > 0, true, row.source_path);
  }

  store.close();
});

Deno.test("resolveOriginConflicts: no-op when no pulled rows exist", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(
    makeRow({
      source_path: canonicalizePath(join(repoRoot, "extensions/models/a.ts")),
      type_normalized: "@ns/a",
    }),
  );

  const conflicts = store.resolveOriginConflicts(repoRoot);

  const rows = store.findAll();
  assertEquals(rows.length, 1);
  assertEquals(rows[0].type_normalized, "@ns/a");
  assertEquals(conflicts.length, 0);
  store.close();
});

Deno.test("resolveOriginConflicts: clears pulled type when local claims same type", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const store = new ExtensionCatalogStore(dbPath);

  const localPath = canonicalizePath(
    join(repoRoot, "extensions/models/foo.ts"),
  );
  const pulledPath = canonicalizePath(
    join(repoRoot, ".swamp/pulled-extensions/@ns/foo/models/foo.ts"),
  );

  store.upsert(makeRow({
    source_path: localPath,
    type_normalized: "@ns/foo",
    kind: "model",
  }));
  store.upsert(makeRow({
    source_path: pulledPath,
    type_normalized: "@ns/foo",
    kind: "model",
  }));

  const conflicts = store.resolveOriginConflicts(repoRoot);

  const local = store.findBySourcePath(localPath);
  const pulled = store.findBySourcePath(pulledPath);
  assertEquals(local?.type_normalized, "@ns/foo");
  assertEquals(pulled?.type_normalized, "");
  assertEquals(conflicts.length, 1);
  assertEquals(conflicts[0].type, "@ns/foo");
  assertEquals(conflicts[0].kind, "model");
  assertEquals(conflicts[0].pulledSourcePath, pulledPath);
  assertEquals(conflicts[0].localSourcePath, localPath);
  store.close();
});

Deno.test("resolveOriginConflicts: same-origin conflict is untouched", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const store = new ExtensionCatalogStore(dbPath);

  const pulled1 = canonicalizePath(
    join(repoRoot, ".swamp/pulled-extensions/@ns/a/models/x.ts"),
  );
  const pulled2 = canonicalizePath(
    join(repoRoot, ".swamp/pulled-extensions/@ns/b/models/x.ts"),
  );

  store.upsert(makeRow({
    source_path: pulled1,
    type_normalized: "@ns/conflict",
    kind: "model",
  }));
  store.upsert(makeRow({
    source_path: pulled2,
    type_normalized: "@ns/conflict",
    kind: "model",
  }));

  store.resolveOriginConflicts(repoRoot);

  const r1 = store.findBySourcePath(pulled1);
  const r2 = store.findBySourcePath(pulled2);
  assertEquals(r1?.type_normalized, "@ns/conflict");
  assertEquals(r2?.type_normalized, "@ns/conflict");
  store.close();
});

Deno.test("resolveOriginConflicts: skips extension-kind rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const store = new ExtensionCatalogStore(dbPath);

  const localPath = canonicalizePath(
    join(repoRoot, "extensions/models/ext.ts"),
  );
  const pulledPath = canonicalizePath(
    join(repoRoot, ".swamp/pulled-extensions/@ns/ext/models/ext.ts"),
  );

  store.upsert(makeRow({
    source_path: localPath,
    type_normalized: "@ns/target",
    kind: "extension",
  }));
  store.upsert(makeRow({
    source_path: pulledPath,
    type_normalized: "@ns/target",
    kind: "extension",
  }));

  store.resolveOriginConflicts(repoRoot);

  const local = store.findBySourcePath(localPath);
  const pulled = store.findBySourcePath(pulledPath);
  assertEquals(local?.type_normalized, "@ns/target");
  assertEquals(pulled?.type_normalized, "@ns/target");
  store.close();
});

Deno.test("resolveOriginConflicts: skips Tombstoned rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const store = new ExtensionCatalogStore(dbPath);

  const localPath = canonicalizePath(
    join(repoRoot, "extensions/models/foo.ts"),
  );
  const pulledPath = canonicalizePath(
    join(repoRoot, ".swamp/pulled-extensions/@ns/foo/models/foo.ts"),
  );

  store.upsert(makeRow({
    source_path: localPath,
    type_normalized: "@ns/foo",
    kind: "model",
    state: "Tombstoned",
  }));
  store.upsert(makeRow({
    source_path: pulledPath,
    type_normalized: "@ns/foo",
    kind: "model",
  }));

  store.resolveOriginConflicts(repoRoot);

  const pulled = store.findBySourcePath(pulledPath);
  assertEquals(pulled?.type_normalized, "@ns/foo");
  store.close();
});

Deno.test("resolveOriginConflicts: idempotent", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const store = new ExtensionCatalogStore(dbPath);

  const localPath = canonicalizePath(
    join(repoRoot, "extensions/models/foo.ts"),
  );
  const pulledPath = canonicalizePath(
    join(repoRoot, ".swamp/pulled-extensions/@ns/foo/models/foo.ts"),
  );

  store.upsert(makeRow({
    source_path: localPath,
    type_normalized: "@ns/foo",
    kind: "model",
  }));
  store.upsert(makeRow({
    source_path: pulledPath,
    type_normalized: "@ns/foo",
    kind: "model",
  }));

  const first = store.resolveOriginConflicts(repoRoot);
  const second = store.resolveOriginConflicts(repoRoot);

  const local = store.findBySourcePath(localPath);
  const pulled = store.findBySourcePath(pulledPath);
  assertEquals(local?.type_normalized, "@ns/foo");
  assertEquals(pulled?.type_normalized, "");
  assertEquals(first.length, 1);
  assertEquals(second.length, 0);
  store.close();
});

Deno.test("resolveOriginConflicts: different kinds do not conflict", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const store = new ExtensionCatalogStore(dbPath);

  const localPath = canonicalizePath(
    join(repoRoot, "extensions/models/foo.ts"),
  );
  const pulledPath = canonicalizePath(
    join(repoRoot, ".swamp/pulled-extensions/@ns/foo/reports/foo.ts"),
  );

  store.upsert(makeRow({
    source_path: localPath,
    type_normalized: "@ns/foo",
    kind: "model",
  }));
  store.upsert(makeRow({
    source_path: pulledPath,
    type_normalized: "@ns/foo",
    kind: "report",
  }));

  store.resolveOriginConflicts(repoRoot);

  const local = store.findBySourcePath(localPath);
  const pulled = store.findBySourcePath(pulledPath);
  assertEquals(local?.type_normalized, "@ns/foo");
  assertEquals(pulled?.type_normalized, "@ns/foo");
  store.close();
});

Deno.test("deduplicateNonCanonicalPaths: heals ghost row during startup migration", () => {
  // the constructor's migration heals ghost rows left by the old warm path; on
  // POSIX canonicalizePath is a no-op so none can exist, hence Windows only
  if (Deno.build.os !== "windows") return;

  using tempDb = makeTempDb();

  const dbPath = tempDb.path;
  const canonicalPath = "c:/project/extensions/models/foo.ts";
  const ghostPath = "C:\\Project\\extensions\\models\\foo.ts";

  {
    const seed = new ExtensionCatalogStore(dbPath);
    seed.upsertWithIdentity({
      ...makeRow({
        source_path: canonicalPath,
        type_normalized: "@ns/foo",
        kind: "model",
      }),
      extension_name: "@local/project",
      extension_version: "0.0.0",
    });
    const db = (seed as unknown as { db: DatabaseSync }).db;
    db.prepare(`
      INSERT INTO bundle_types (
        source_path, type_normalized, kind, bundle_path,
        version, description, extends_type, source_mtime,
        source_fingerprint, state, last_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ghostPath,
      "@ns/foo",
      "model",
      "/repo/.swamp/bundles/foo.js",
      "",
      "",
      "",
      "",
      "",
      "Indexed",
      "",
    );
    db.prepare(
      "DELETE FROM bundle_meta WHERE key = 'migration_applied:dedup-non-canonical-source-paths-v1'",
    ).run();
    assertEquals(seed.count(), 2);
    seed.close();
  }

  const store = new ExtensionCatalogStore(dbPath);
  assertEquals(store.count(), 1);

  const surviving = store.findBySourcePath(canonicalPath);
  assertEquals(surviving?.extension_name, "@local/project");
  store.close();
});

Deno.test("deduplicateNonCanonicalPaths: is idempotent (gated by migration marker)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  store.upsert(makeRow({ source_path: "/repo/extensions/models/baz.ts" }));
  const first = store.deduplicateNonCanonicalPaths();
  assertEquals(first, 0);

  const second = store.deduplicateNonCanonicalPaths();
  assertEquals(second, 0);
  store.close();
});

Deno.test("upsert: stores source_path through canonicalizePath", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const inputPath = "/repo/extensions/models/foo.ts";
  store.upsert(makeRow({
    source_path: inputPath,
    type_normalized: "@ns/foo",
  }));

  const row = store.findBySourcePath(inputPath);
  assertEquals(row?.type_normalized, "@ns/foo");
  assertEquals(row?.source_path, canonicalizePath(inputPath));
  assertEquals(store.count(), 1);
  store.close();
});

Deno.test("removeBySourcePath: deletes by canonicalized path", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  const path = "/repo/extensions/models/foo.ts";
  store.upsert(makeRow({ source_path: path }));
  assertEquals(store.count(), 1);

  store.removeBySourcePath(path);
  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("removeByRawSourcePath: deletes by exact stored PK without canonicalizing", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);

  // inserts a non-canonical path via SQL, as a WSL-written row is stored (POSIX
  // canonicalizePath is identity); upsert() would canonicalize it and hide the
  // bug
  const db = new DatabaseSync(dbPath);
  const mixedCasePath =
    "/mnt/c/Project/Repos/my-repo/extensions/models/MyModel.ts";
  db.prepare(
    `INSERT INTO bundle_types (source_path, type_normalized, kind, bundle_path,
       extension_name, extension_version)
     VALUES (?, '@ns/my-model', 'model', '/fake/bundle.js',
       '@local/my-repo', '1.0.0')`,
  ).run(mixedCasePath);
  db.close();

  assertEquals(store.count(), 1);

  // removeBySourcePath canonicalizes → lowercases → misses the row
  store.removeBySourcePath(mixedCasePath.toLowerCase());
  assertEquals(
    store.count(),
    1,
    "removeBySourcePath should miss non-canonical PK",
  );

  // removeByRawSourcePath uses the exact stored PK → succeeds
  store.removeByRawSourcePath(mixedCasePath);
  assertEquals(
    store.count(),
    0,
    "removeByRawSourcePath should delete by exact PK",
  );
  store.close();
});

const LEGACY = "/repo/.swamp/pulled-extensions";
const MANAGED = "/repo/.swamp/config/pulled-extensions";

function withStore(fn: (store: ExtensionCatalogStore) => void): void {
  using tempDb = makeTempDb();
  const store = new ExtensionCatalogStore(tempDb.path);
  try {
    fn(store);
  } finally {
    store.close();
  }
}

Deno.test("pruneStaleSources: drops a typed row whose source is missing", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: `${LEGACY}/@a/b/models/x.ts` }));
    const pruned = store.pruneStaleSources({
      canonicalRepoRoot: "/repo",
      sourceExists: () => false,
    });
    assertEquals(pruned.map((r) => r.source_path), [
      `${LEGACY}/@a/b/models/x.ts`,
    ]);
    assertEquals(store.count(), 0);
  });
});

Deno.test("pruneStaleSources: keeps a typeless row whose source is missing", () => {
  withStore((store) => {
    store.upsert(makeRow({ type_normalized: "" }));
    store.pruneStaleSources({
      canonicalRepoRoot: "/repo",
      sourceExists: () => false,
    });
    assertEquals(store.count(), 1);
  });
});

Deno.test("pruneStaleSources: drops an extension row whose base type is set and source is missing", () => {
  withStore((store) => {
    store.upsert(
      makeRow({ kind: "extension", type_normalized: "", extends_type: "a/b" }),
    );
    store.pruneStaleSources({
      canonicalRepoRoot: "/repo",
      sourceExists: () => false,
    });
    assertEquals(store.count(), 0);
  });
});

Deno.test("pruneStaleSources: keeps failure-state, protected and present rows", () => {
  withStore((store) => {
    for (const state of ["BundleBuildFailed", "EntryPointUnreadable"]) {
      store.upsert(
        makeRow({ source_path: `/repo/extensions/models/${state}.ts`, state }),
      );
    }
    store.upsert(makeRow({ source_path: "/repo/extensions/models/kept.ts" }));
    store.upsert(makeRow({ source_path: "/repo/extensions/models/live.ts" }));
    store.pruneStaleSources({
      canonicalRepoRoot: "/repo",
      protectedPaths: new Set([
        canonicalizePath("/repo/extensions/models/kept.ts"),
      ]),
      sourceExists: (p) => p.endsWith("live.ts"),
    });
    assertEquals(store.count(), 4);
  });
});

Deno.test("pruneStaleSources: drops rows under the inactive pulled root, except datastores", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: `${LEGACY}/@a/b/models/x.ts` }));
    store.upsert(
      makeRow({
        kind: "datastore",
        type_normalized: "@a/ds",
        source_path: `${LEGACY}/@a/ds/datastores/d.ts`,
      }),
    );
    store.upsert(makeRow({
      type_normalized: "@a/b/y",
      source_path: `${MANAGED}/@a/b/models/y.ts`,
    }));
    store.pruneStaleSources({
      canonicalRepoRoot: "/repo",
      activePulledRoot: MANAGED,
      sourceExists: () => true,
    });
    assertEquals(
      store.findAll().map((r) => r.source_path).sort(),
      [
        `${MANAGED}/@a/b/models/y.ts`,
        `${LEGACY}/@a/ds/datastores/d.ts`,
      ].sort(),
    );
  });
});

Deno.test("pruneStaleSources: keeps both pulled roots when the active root is unknown", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: `${LEGACY}/@a/b/models/x.ts` }));
    store.upsert(makeRow({
      type_normalized: "@a/b/y",
      source_path: `${MANAGED}/@a/b/models/y.ts`,
    }));
    store.pruneStaleSources({
      canonicalRepoRoot: "/repo",
      sourceExists: () => true,
    });
    assertEquals(store.count(), 2);
  });
});

Deno.test("pruneStaleSources: keeps both pulled roots when the active root matches neither", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: `${LEGACY}/@a/b/models/x.ts` }));
    store.upsert(makeRow({
      type_normalized: "@a/b/y",
      source_path: `${MANAGED}/@a/b/models/y.ts`,
    }));
    // The managed root, spelled differently from the repo root it was
    // derived from.
    store.pruneStaleSources({
      canonicalRepoRoot: "/repo",
      activePulledRoot: "/elsewhere/.swamp/config/pulled-extensions",
      sourceExists: () => true,
    });
    assertEquals(store.count(), 2);
  });
});

Deno.test("pruneStaleSources: matches the active root in Windows canonical form", () => {
  const windows = canonicalizePathFor("C:\\Users\\Me\\Repo", true);
  withStore((store) => {
    store.upsert(makeRow({
      source_path: `${windows}/.swamp/pulled-extensions/@a/b/models/x.ts`,
    }));
    store.upsert(makeRow({
      type_normalized: "@a/b/y",
      source_path:
        `${windows}/.swamp/config/pulled-extensions/@a/b/models/y.ts`,
    }));
    store.pruneStaleSources({
      canonicalRepoRoot: windows,
      activePulledRoot: `${windows}/.swamp/config/pulled-extensions`,
      sourceExists: () => true,
    });
    assertEquals(store.findAll().map((r) => r.type_normalized), ["@a/b/y"]);
  });
});

Deno.test("settlePulledTypeConflicts: the earliest-inserted pulled row keeps the type", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: `${MANAGED}/@z/b/models/x.ts` }));
    store.upsert(makeRow({ source_path: `${MANAGED}/@a/b/models/x.ts` }));
    // A rebundle updates the row in place and keeps its seniority.
    store.upsert(makeRow({
      source_path: `${MANAGED}/@z/b/models/x.ts`,
      version: "2026.02.01.1",
    }));
    const cleared = store.settlePulledTypeConflicts("/repo");
    assertEquals(cleared.length, 1);
    assertEquals(cleared[0].winner.source_path, `${MANAGED}/@z/b/models/x.ts`);
    assertEquals(
      store.findAllByType("@myorg/echo", "model").map((r) => r.source_path),
      [`${MANAGED}/@z/b/models/x.ts`],
    );
  });
});

Deno.test("settlePulledTypeConflicts: names each extension in full", () => {
  withStore((store) => {
    store.upsert(makeRow({
      source_path: `${LEGACY}/@swamp/aws/cur/models/cur.ts`,
    }));
    store.upsert(makeRow({ source_path: `${LEGACY}/@aaa/cur/models/cur.ts` }));
    const [conflict] = store.settlePulledTypeConflicts("/repo");
    assertEquals(conflict.winnerName, "@swamp/aws/cur");
    assertEquals(conflict.loserName, "@aaa/cur");
  });
});

Deno.test("settlePulledTypeConflicts: prefers the stored extension_name", () => {
  withStore((store) => {
    store.upsertWithIdentity({
      ...makeRow({ source_path: `${LEGACY}/@swamp/aws/cur/models/cur.ts` }),
      extension_name: "@swamp/aws/cur",
      extension_version: "2026.01.15.1",
    });
    store.upsertWithIdentity({
      ...makeRow({ source_path: `${LEGACY}/@swamp/aws/ec2/models/cur.ts` }),
      extension_name: "@swamp/aws/ec2",
      extension_version: "2026.01.15.1",
    });
    const [conflict] = store.settlePulledTypeConflicts("/repo");
    assertEquals(conflict.winnerName, "@swamp/aws/cur");
    assertEquals(conflict.loserName, "@swamp/aws/ec2");
  });
});

Deno.test("settlePulledTypeConflicts: ignores local and extension rows", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: `${MANAGED}/@a/b/models/x.ts` }));
    store.upsert(makeRow({ source_path: "/repo/extensions/models/x.ts" }));
    store.upsert(makeRow({
      kind: "extension",
      source_path: `${MANAGED}/@z/b/models/e.ts`,
    }));
    assertEquals(store.settlePulledTypeConflicts("/repo"), []);
  });
});

Deno.test("settle then resolveOriginConflicts leaves only the local override typed", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: `${LEGACY}/@a/b/models/x.ts` }));
    store.upsert(makeRow({ source_path: `${LEGACY}/@z/b/models/x.ts` }));
    store.upsert(makeRow({ source_path: "/repo/extensions/models/x.ts" }));
    store.settlePulledTypeConflicts("/repo");
    store.resolveOriginConflicts("/repo");
    assertEquals(
      store.findAllByType("@myorg/echo", "model").map((r) => r.source_path),
      ["/repo/extensions/models/x.ts"],
    );
  });
});

Deno.test("typeless heal marker: cleared by deleting a typed row of that kind", () => {
  withStore((store) => {
    store.markTypelessHealDone("model");
    store.markTypelessHealDone("vault");
    store.upsert(makeRow({ type_normalized: "", source_path: "/repo/a.ts" }));
    store.removeBySourcePath("/repo/a.ts");
    assertEquals(store.isTypelessHealDone("model"), true);

    store.upsert(makeRow({ source_path: "/repo/b.ts" }));
    store.removeByRawSourcePath("/repo/b.ts");
    assertEquals(store.isTypelessHealDone("model"), false);
    assertEquals(store.isTypelessHealDone("vault"), true);

    store.markTypelessHealDone("model");
    store.upsert(makeRow({ source_path: "/repo/dir/c.ts" }));
    assertEquals(store.removeBySourcePrefix("/repo/dir/"), 1);
    assertEquals(store.isTypelessHealDone("model"), false);
  });
});

Deno.test("typeless heal marker: cleared when an upsert changes the type a row claims", () => {
  withStore((store) => {
    store.upsert(makeRow({ source_path: "/repo/a.ts" }));
    store.markTypelessHealDone("model");

    // Rewriting the same type, or typing a typeless row, frees nothing.
    store.upsert(makeRow({ source_path: "/repo/a.ts" }));
    store.upsert(makeRow({ type_normalized: "", source_path: "/repo/b.ts" }));
    store.upsert(
      makeRow({ source_path: "/repo/b.ts", type_normalized: "@a/b" }),
    );
    assertEquals(store.isTypelessHealDone("model"), true);

    store.upsert(
      makeRow({ source_path: "/repo/a.ts", type_normalized: "@a/v2" }),
    );
    assertEquals(store.isTypelessHealDone("model"), false);

    store.markTypelessHealDone("model");
    store.upsertWithIdentity({
      ...makeRow({ source_path: "/repo/a.ts", type_normalized: "@a/v3" }),
      extension_name: "@a/ext",
      extension_version: "1.0.0",
    });
    assertEquals(store.isTypelessHealDone("model"), false);
  });
});

Deno.test("setTypeNormalized: writes only the type column", () => {
  withStore((store) => {
    store.upsert(makeRow({ type_normalized: "", source_fingerprint: "fp" }));
    store.setTypeNormalized("/repo/extensions/models/echo.ts", "@a/restored");
    const row = store.findByType("@a/restored", "model");
    assertEquals(row?.source_fingerprint, "fp");
    assertEquals(row?.bundle_path, "/repo/.swamp/bundles/echo.js");
  });
});

Deno.test("hasRowWithBundlePath: exact bundle path match", () => {
  withStore((store) => {
    store.upsert(makeRow());
    assertEquals(
      store.hasRowWithBundlePath("/repo/.swamp/bundles/echo.js"),
      true,
    );
    assertEquals(
      store.hasRowWithBundlePath("/repo/.swamp/bundles/other.js"),
      false,
    );
  });
});

function seedRows(
  dbPath: string,
  rows: Array<{
    sourcePath: string;
    type: string;
    state?: string;
    kind?: "model" | "extension";
    extensionName?: string;
  }>,
): void {
  const store = new ExtensionCatalogStore(dbPath);
  for (const row of rows) {
    const values = {
      type_normalized: row.type,
      kind: row.kind ?? "model",
      bundle_path: `${row.sourcePath}.js`,
      source_path: row.sourcePath,
      version: "",
      description: "",
      extends_type: "",
      source_mtime: "",
      source_fingerprint: "fp",
      state: row.state ?? "Indexed",
    };
    if (row.extensionName) {
      store.upsertWithIdentity({
        ...values,
        extension_name: row.extensionName,
        extension_version: "1.0.0",
      });
    } else {
      store.upsert(values);
    }
  }
  store.close();
}

function fixtureDir(dbPath: string): string {
  const dir = join(dirname(dirname(dbPath)), "extensions", "tf");
  ensureDirSync(dir);
  return dir;
}

const FIXTURE_TEXT =
  'const f = `export const model = { type: "@acme/thing" }`;\n';

Deno.test("ExtensionCatalogStore: opening prunes duplicate claims whose sources declare the type only in fixtures", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const dir = fixtureDir(dbPath);
  const fixtureA = join(dir, "introspect_test.ts");
  const fixtureB = join(dir, "factory_test.ts");
  const real = join(dir, "factory.ts");
  Deno.writeTextFileSync(fixtureA, FIXTURE_TEXT);
  Deno.writeTextFileSync(
    fixtureB,
    '// export const model = { type: "@acme/thing" }\n',
  );
  Deno.writeTextFileSync(
    real,
    'export const model = { type: "@real/factory" };\n',
  );
  seedRows(dbPath, [
    { sourcePath: fixtureA, type: "@acme/thing" },
    { sourcePath: fixtureB, type: "@acme/thing" },
    { sourcePath: real, type: "@real/factory" },
  ]);

  const store = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(
      store.findByKind("model").map((r) => r.type_normalized),
      ["@real/factory"],
    );
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: the prune keeps a duplicate claim whose source declares it behind a regex with a backtick", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const dir = fixtureDir(dbPath);
  const fixture = join(dir, "fixture_test.ts");
  const runner = join(dir, "runner.ts");
  Deno.writeTextFileSync(fixture, FIXTURE_TEXT);
  Deno.writeTextFileSync(
    runner,
    'const esc = (s: string) => s.replace(/[`$"\\\\]/g, "");\n' +
      'export const model = { type: "@acme/thing" };\n',
  );
  seedRows(dbPath, [
    { sourcePath: fixture, type: "@acme/thing" },
    { sourcePath: runner, type: "@acme/thing" },
  ]);

  const store = new ExtensionCatalogStore(dbPath);
  try {
    const rows = store.findByKind("model");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].source_path, canonicalizePath(runner));
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: the prune leaves claims that conflict with nothing", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const dir = fixtureDir(dbPath);
  const fixture = join(dir, "lonely_test.ts");
  Deno.writeTextFileSync(fixture, FIXTURE_TEXT);
  seedRows(dbPath, [{ sourcePath: fixture, type: "@acme/thing" }]);

  const store = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(store.findByKind("model").length, 1);
    assertEquals(store.pruneUndeclaredTypeClaims(), 0);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: the prune leaves rows with an identity, extension rows, non-Indexed and unreadable rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const dir = fixtureDir(dbPath);
  const identified = join(dir, "identified_test.ts");
  const extensionRow = join(dir, "extension_test.ts");
  const failed = join(dir, "failed_test.ts");
  const missing = join(dir, "gone_test.ts");
  for (const path of [identified, extensionRow, failed]) {
    Deno.writeTextFileSync(path, FIXTURE_TEXT);
  }
  seedRows(dbPath, [
    { sourcePath: identified, type: "@acme/thing", extensionName: "@a/b" },
    { sourcePath: extensionRow, type: "@acme/thing", kind: "extension" },
    { sourcePath: failed, type: "@acme/thing", state: "BundleBuildFailed" },
    { sourcePath: missing, type: "@acme/thing" },
  ]);

  const store = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(store.findAll().length, 4);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: the prune leaves pulled extension rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const repoRoot = dirname(dirname(dbPath));
  const pulledDir = join(
    repoRoot,
    ".swamp",
    "pulled-extensions",
    "@scope",
    "ext",
    "models",
  );
  ensureDirSync(pulledDir);
  const a = join(pulledDir, "a_test.ts");
  const b = join(pulledDir, "b_test.ts");
  Deno.writeTextFileSync(a, FIXTURE_TEXT);
  Deno.writeTextFileSync(b, FIXTURE_TEXT);
  seedRows(dbPath, [
    { sourcePath: a, type: "@acme/thing" },
    { sourcePath: b, type: "@acme/thing" },
  ]);

  const store = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(store.findByKind("model").length, 2);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: isKnownNoExport matches only the recorded kind and fingerprint", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  try {
    const path = join(
      dirname(dirname(dbPath)),
      "extensions",
      "tf",
      "a_test.ts",
    );
    assertEquals(store.isKnownNoExport("model", path, "fp1"), false);
    store.recordNoExport("model", path, "fp1");
    assertEquals(store.isKnownNoExport("model", path, "fp1"), true);
    assertEquals(store.isKnownNoExport("model", path, "fp2"), false);
    assertEquals(store.isKnownNoExport("vault", path, "fp1"), false);
    store.recordNoExport("model", path, "");
    assertEquals(store.isKnownNoExport("model", path, ""), false);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: recorded source modules round-trip, survive reopening, and can be deleted", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const root = dirname(dirname(dbPath));
  const entry = join(root, "extensions", "models", "echo.ts");
  const lib = join(root, "extensions", "lib", "msg.ts");
  const store = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(store.findSourceModules(entry), undefined);
    store.recordSourceModules(entry, [entry, lib]);
    assertEquals(store.findSourceModules(entry), [entry, lib]);
    store.recordSourceModules(entry, [entry]);
    assertEquals(store.findSourceModules(entry), [entry]);
  } finally {
    store.close();
  }
  const reopened = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(reopened.findSourceModules(entry), [entry]);
    reopened.deleteSourceModules(entry);
    assertEquals(reopened.findSourceModules(entry), undefined);
  } finally {
    reopened.close();
  }
});

Deno.test("ExtensionCatalogStore: recorded source modules are keyed by the canonical path", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  try {
    const entry = join(dirname(dirname(dbPath)), "Models", "Echo.ts");
    store.recordSourceModules(entry, [entry]);
    assertEquals(
      store.findSourceModules(canonicalizePath(entry)),
      [entry],
    );
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: a malformed recorded module list reads as none", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new ExtensionCatalogStore(dbPath);
  const entry = join(dirname(dirname(dbPath)), "models", "echo.ts");
  try {
    store.recordSourceModules(entry, [entry]);
  } finally {
    store.close();
  }
  for (
    const value of [
      "not json",
      '{"a": 1}',
      "[1, 2]",
      JSON.stringify(Array.from({ length: 10_001 }, () => entry)),
    ]
  ) {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE source_modules SET modules = ?").run(value);
    } finally {
      db.close();
    }
    const reopened = new ExtensionCatalogStore(dbPath);
    try {
      assertEquals(reopened.findSourceModules(entry), undefined, value);
    } finally {
      reopened.close();
    }
  }
});

Deno.test("ExtensionCatalogStore: a graph-pending mark is set by a record, cleared by a re-record, and taken once", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const entry = join(dirname(dirname(dbPath)), "models", "echo.ts");
  const store = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(store.isSourceGraphPending(entry), false);
    assertEquals(store.takeSourceGraphPending(entry), false);

    store.recordSourceModules(entry, [entry], { graphPending: true });
    assertEquals(store.isSourceGraphPending(entry), true);
    assertEquals(store.findSourceModules(entry), [entry]);
    store.recordSourceModules(entry, [entry]);
    assertEquals(store.isSourceGraphPending(entry), false);

    store.recordSourceModules(entry, [entry], { graphPending: true });
    assertEquals(store.takeSourceGraphPending(entry), true);
    assertEquals(store.isSourceGraphPending(entry), false);
    assertEquals(store.takeSourceGraphPending(entry), false);
    assertEquals(store.findSourceModules(entry), [entry], "the list is kept");

    store.recordSourceModules(entry, [entry], { graphPending: true });
    store.deleteSourceModules(entry);
    assertEquals(store.isSourceGraphPending(entry), false);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: a catalog whose source_modules has no graph_pending column gains it on open", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const entry = join(dirname(dirname(dbPath)), "models", "echo.ts");
  const store = new ExtensionCatalogStore(dbPath);
  store.close();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("DROP TABLE source_modules");
    db.exec(
      "CREATE TABLE source_modules (source_path TEXT NOT NULL PRIMARY KEY, modules TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO source_modules VALUES (?, ?)").run(
      canonicalizePath(entry),
      JSON.stringify([entry]),
    );
  } finally {
    db.close();
  }
  const reopened = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(reopened.findSourceModules(entry), [entry]);
    assertEquals(reopened.isSourceGraphPending(entry), false);
    reopened.recordSourceModules(entry, [entry], { graphPending: true });
    assertEquals(reopened.isSourceGraphPending(entry), true);
  } finally {
    reopened.close();
  }
});

Deno.test("ExtensionCatalogStore: a module list over the cap is refused, not stored", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const entry = join(dirname(dirname(dbPath)), "models", "echo.ts");
  const store = new ExtensionCatalogStore(dbPath);
  try {
    store.recordSourceModules(entry, [entry]);
    assertThrows(
      () =>
        store.recordSourceModules(
          entry,
          Array.from({ length: MAX_SOURCE_MODULES + 1 }, () => entry),
        ),
      RangeError,
    );
    assertEquals(store.findSourceModules(entry), [entry]);
    store.recordSourceModules(
      entry,
      Array.from({ length: MAX_SOURCE_MODULES }, () => entry),
    );
    assertEquals(store.findSourceModules(entry)?.length, MAX_SOURCE_MODULES);
  } finally {
    store.close();
  }
});

Deno.test("getFailedLocalSources: returns failed local rows with their error, ordered by path", () => {
  withStore((store) => {
    const failed = (
      source_path: string,
      state: string,
      last_error: string,
      extension_name = "@local/repo",
    ) =>
      store.upsertWithIdentity({
        ...makeRow({
          source_path,
          type_normalized: "",
          bundle_path: "",
          state,
          last_error,
        }),
        extension_name,
        extension_version: "0.0.0",
      });
    failed("/repo/extensions/models/z.ts", "BundleBuildFailed", "bundle z");
    failed("/repo/extensions/models/a.ts", "ValidationFailed", "schema a");
    failed("/repo/extensions/models/legacy.ts", "BundleBuildFailed", "");
    failed("/pulled/@acme/x/models/x.ts", "BundleBuildFailed", "x", "@acme/x");
    failed("/repo/extensions/models/unowned.ts", "ValidationFailed", "u", "");
    store.upsert(makeRow({ source_path: "/repo/extensions/models/ok.ts" }));

    assertEquals(store.getFailedLocalSources(), [
      {
        source_path: "/repo/extensions/models/a.ts",
        kind: "model",
        last_error: "schema a",
      },
      {
        source_path: "/repo/extensions/models/legacy.ts",
        kind: "model",
        last_error: "",
      },
      {
        source_path: "/repo/extensions/models/unowned.ts",
        kind: "model",
        last_error: "u",
      },
      {
        source_path: "/repo/extensions/models/z.ts",
        kind: "model",
        last_error: "bundle z",
      },
    ]);
  });
});

Deno.test("ExtensionCatalogStore: adding lifecycle_targets clears every lifecycle flag's fingerprint once, so flags read without targets are read again", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));
  const sourcePath = "/repo/extensions/models/attach.ts";

  // a catalog as the binary before lifecycle_targets left it
  const first = new ExtensionCatalogStore(dbPath);
  first.upsert(makeRow({ source_path: sourcePath, kind: "extension" }));
  first.setLifecycleAttachmentFlag(sourcePath, true, "fp-read-before");
  first.close();
  const older = new DatabaseSync(dbPath);
  older.exec("ALTER TABLE bundle_types DROP COLUMN lifecycle_targets");
  older.close();

  const upgraded = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(
      upgraded.lifecycleAttachmentFlags("extension").get(sourcePath),
      { attaches: true, fingerprint: "" },
    );
    upgraded.setLifecycleAttachmentFlag(sourcePath, true, "fp-read-after", [
      "@test/a",
      "@test/b",
    ]);
  } finally {
    upgraded.close();
  }

  // once only: a later open keeps flags read with their targets
  const again = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(
      again.lifecycleAttachmentFlags("extension").get(sourcePath),
      { attaches: true, fingerprint: "fp-read-after" },
    );
    assertEquals(
      again.lifecycleAttachmentTargets("extension").get(sourcePath),
      ["@test/a", "@test/b"],
    );
  } finally {
    again.close();
  }
});

Deno.test("ExtensionCatalogStore.lifecycleAttachments: each row's flag, fingerprint and targets, across kinds, in one read", () => {
  using tempDb = makeTempDb();
  ensureDirSync(dirname(tempDb.path));
  const store = new ExtensionCatalogStore(tempDb.path);
  try {
    store.upsert(makeRow({ source_path: "/repo/a.ts", kind: "extension" }));
    store.upsert(makeRow({ source_path: "/repo/b.ts", kind: "model" }));
    store.setLifecycleAttachmentFlag("/repo/a.ts", true, "fp-a", ["@t/x"]);
    const all = store.lifecycleAttachments();
    assertEquals(all.get("/repo/a.ts"), {
      attaches: true,
      fingerprint: "fp-a",
      targets: ["@t/x"],
    });
    assertEquals(all.get("/repo/b.ts"), {
      attaches: false,
      fingerprint: "",
      targets: [],
    });
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore.findByKindsInStates: only rows of the given kinds in the given states, and none for an empty list", () => {
  using tempDb = makeTempDb();
  ensureDirSync(dirname(tempDb.path));
  const store = new ExtensionCatalogStore(tempDb.path);
  try {
    store.upsert(makeRow({
      source_path: "/repo/failed.ts",
      kind: "model",
      state: "BundleBuildFailed",
    }));
    store.upsert(makeRow({
      source_path: "/repo/invalid.ts",
      kind: "extension",
      state: "ValidationFailed",
    }));
    store.upsert(makeRow({ source_path: "/repo/ok.ts", kind: "model" }));
    store.upsert(makeRow({
      source_path: "/repo/vault.ts",
      kind: "vault",
      state: "BundleBuildFailed",
    }));
    const failed = ["BundleBuildFailed", "ValidationFailed"];
    assertEquals(
      store.findByKindsInStates(["model", "extension"], failed)
        .map((r) => r.source_path).sort(),
      ["/repo/failed.ts", "/repo/invalid.ts"],
    );
    assertEquals(store.findByKindsInStates([], failed), []);
    assertEquals(store.findByKindsInStates(["model"], []), []);
  } finally {
    store.close();
  }
});

Deno.test("addColumnUnlessPresent: a column another handle already added is not an error, and any other failure still is", () => {
  using tempDb = makeTempDb();
  ensureDirSync(dirname(tempDb.path));
  const db = new DatabaseSync(tempDb.path);
  try {
    db.exec("CREATE TABLE t (a TEXT)");
    const sql = "ALTER TABLE t ADD COLUMN b TEXT NOT NULL DEFAULT ''";
    assertEquals(addColumnUnlessPresent(db, sql), true);
    assertEquals(addColumnUnlessPresent(db, sql), false);
    assertThrows(() =>
      addColumnUnlessPresent(db, "ALTER TABLE missing ADD COLUMN c TEXT")
    );
  } finally {
    db.close();
  }
});

Deno.test("ExtensionCatalogStore: a second process adding a column between this open's column read and its ALTER does not fail the open", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));
  new ExtensionCatalogStore(dbPath).close();
  const older = new DatabaseSync(dbPath);
  older.exec("ALTER TABLE bundle_types DROP COLUMN lifecycle_targets");
  older.close();

  const add =
    "ALTER TABLE bundle_types ADD COLUMN lifecycle_targets TEXT NOT NULL DEFAULT ''";
  const proto = DatabaseSync.prototype as unknown as {
    exec: (this: DatabaseSync, sql: string) => void;
  };
  const exec = proto.exec;
  let raced = false;
  proto.exec = function (this: DatabaseSync, sql: string) {
    if (!raced && sql === add) {
      raced = true;
      const other = new DatabaseSync(dbPath);
      try {
        exec.call(other, add);
      } finally {
        other.close();
      }
    }
    return exec.call(this, sql);
  };
  try {
    const store = new ExtensionCatalogStore(dbPath);
    try {
      assert(raced, "the open reached the lifecycle_targets ALTER");
      assertEquals(store.lifecycleAttachments().size, 0);
    } finally {
      store.close();
    }
  } finally {
    proto.exec = exec;
  }
});

function declarationOf(
  store: ExtensionCatalogStore,
  sourcePath: string,
): LifecycleDeclarationRow["declaration"] | "no row" {
  const row = store.lifecycleCatalogState().declarations.find((r) =>
    r.sourcePath === sourcePath
  );
  return row === undefined ? "no row" : row.declaration;
}

Deno.test("ExtensionCatalogStore: a catalog from before declares_lifecycle gains it unverified, and keeps every attachment fingerprint", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));
  const model = "/repo/extensions/models/own.ts";
  const attach = "/repo/extensions/models/attach.ts";
  const first = new ExtensionCatalogStore(dbPath);
  first.upsert(makeRow({ source_path: model, source_fingerprint: "fp-m" }));
  first.upsert(makeRow({
    source_path: attach,
    kind: "extension",
    type_normalized: "@myorg/other",
    source_fingerprint: "fp-a",
  }));
  first.setLifecycleAttachmentFlag(attach, true, "fp-a", ["@myorg/echo"]);
  first.close();
  const older = new DatabaseSync(dbPath);
  older.exec("ALTER TABLE bundle_types DROP COLUMN declares_lifecycle");
  older.exec(
    "ALTER TABLE bundle_types DROP COLUMN lifecycle_declaration_fingerprint",
  );
  older.close();

  const upgraded = new ExtensionCatalogStore(dbPath);
  try {
    assertEquals(declarationOf(upgraded, model), undefined);
    assertEquals(upgraded.lifecycleAttachments().get(attach), {
      attaches: true,
      fingerprint: "fp-a",
      targets: ["@myorg/echo"],
    });
    upgraded.setLifecycleDeclaration(model, "declares", "fp-m");
    assertEquals(declarationOf(upgraded, model), "declares");
  } finally {
    upgraded.close();
  }
});

Deno.test("ExtensionCatalogStore: a second process adding declares_lifecycle between this open's column read and its ALTER does not fail the open", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  ensureDirSync(dirname(dbPath));
  new ExtensionCatalogStore(dbPath).close();
  const older = new DatabaseSync(dbPath);
  older.exec("ALTER TABLE bundle_types DROP COLUMN declares_lifecycle");
  older.exec(
    "ALTER TABLE bundle_types DROP COLUMN lifecycle_declaration_fingerprint",
  );
  older.close();

  const adds = [
    "ALTER TABLE bundle_types ADD COLUMN declares_lifecycle TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE bundle_types ADD COLUMN lifecycle_declaration_fingerprint TEXT NOT NULL DEFAULT ''",
  ];
  const proto = DatabaseSync.prototype as unknown as {
    exec: (this: DatabaseSync, sql: string) => void;
  };
  const exec = proto.exec;
  const raced = new Set<string>();
  proto.exec = function (this: DatabaseSync, sql: string) {
    if (adds.includes(sql) && !raced.has(sql)) {
      raced.add(sql);
      const other = new DatabaseSync(dbPath);
      try {
        exec.call(other, sql);
      } finally {
        other.close();
      }
    }
    return exec.call(this, sql);
  };
  try {
    const store = new ExtensionCatalogStore(dbPath);
    try {
      assertEquals(raced.size, 2, "the open reached both ALTERs");
      assertEquals(store.lifecycleCatalogState().declarations, []);
    } finally {
      store.close();
    }
  } finally {
    proto.exec = exec;
  }
});

Deno.test("ExtensionCatalogStore: a declaration read at another fingerprint is not trusted", () => {
  using tempDb = makeTempDb();
  ensureDirSync(dirname(tempDb.path));
  const store = new ExtensionCatalogStore(tempDb.path);
  try {
    const path = "/repo/extensions/models/echo.ts";
    store.upsert(makeRow({ source_fingerprint: "fp-1" }));
    store.setLifecycleDeclaration(path, "none", "fp-1");
    assertEquals(declarationOf(store, path), "none");
    store.upsert(makeRow({ source_fingerprint: "fp-2" }));
    assertEquals(declarationOf(store, path), undefined);
  } finally {
    store.close();
  }
});

Deno.test("ExtensionCatalogStore: a binary that writes only the attachment flag never makes a stale declaration current", () => {
  using tempDb = makeTempDb();
  ensureDirSync(dirname(tempDb.path));
  const store = new ExtensionCatalogStore(tempDb.path);
  try {
    const path = "/repo/extensions/models/echo.ts";
    store.upsert(makeRow({ source_fingerprint: "fp-1" }));
    store.setLifecycleDeclaration(path, "none", "fp-1");
    // what a swamp from before the column writes after the source is edited
    store.upsert(makeRow({ source_fingerprint: "fp-2" }));
    store.setLifecycleAttachmentFlag(path, false, "fp-2");
    assertEquals(declarationOf(store, path), undefined);
  } finally {
    store.close();
  }
});

Deno.test("lifecycleDeclarationSets: declares wins for its type, none is settled, and unknown or unread is unverified", () => {
  const row = (
    type: string,
    declaration: LifecycleDeclarationRow["declaration"],
  ): LifecycleDeclarationRow => ({
    sourcePath: `/repo/${type}-${declaration}.ts`,
    type,
    indexed: true,
    sourceFingerprint: "fp",
    declaration,
  });
  const sets = lifecycleDeclarationSets([
    row("@t/own", "declares"),
    row("@t/own", "unknown"),
    row("@t/plain", "none"),
    row("@t/spread", "unknown"),
    row("@t/unread", undefined),
  ]);
  assertEquals([...sets.declaring], ["@t/own"]);
  assertEquals([...sets.unverified].sort(), ["@t/spread", "@t/unread"]);
  assertEquals([...sets.known].sort(), [
    "@t/own",
    "@t/plain",
    "@t/spread",
    "@t/unread",
  ]);
});

Deno.test("ExtensionCatalogStore: a timer declaration is kept apart from the lifecycle declaration, and is not trusted at another fingerprint", () => {
  using tempDb = makeTempDb();
  ensureDirSync(dirname(tempDb.path));
  const store = new ExtensionCatalogStore(tempDb.path);
  try {
    const path = "/repo/extensions/models/echo.ts";
    const timersOf = () =>
      store.lifecycleCatalogState().declarations.find((r) =>
        r.sourcePath === path
      )?.timers;
    store.upsert(makeRow({ source_fingerprint: "fp-1" }));
    assertEquals(timersOf(), undefined, "never read");
    store.setTimersDeclaration(path, "declares", "fp-1");
    assertEquals(timersOf(), "declares");
    assertEquals(declarationOf(store, path), undefined, "lifecycle unread");
    store.setLifecycleDeclaration(path, "declares", "fp-1");
    assertEquals(timersOf(), "declares");
    store.upsert(makeRow({ source_fingerprint: "fp-2" }));
    assertEquals(timersOf(), undefined);
  } finally {
    store.close();
  }
});
