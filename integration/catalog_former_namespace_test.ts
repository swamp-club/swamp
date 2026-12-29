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
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { walk } from "@std/fs/walk";
import { Data } from "../src/domain/data/data.ts";
import { restoreNamespace } from "../src/domain/data/namespace.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import {
  datastoreNamespaceMigrateCommand,
  datastoreNamespaceSetCommand,
  datastoreNamespaceUnsetCommand,
} from "../src/cli/commands/datastore_namespace.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import {
  catalogDbPath,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { compareCatalogToDisk } from "../src/libswamp/datastores/datastore_scans.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";

await initializeLogging({});

const TYPE = ModelType.create("test/former-namespace");
const MODEL_ID = crypto.randomUUID();
const RESULT = 'modelName == "m" && name == "result"';

interface Checkout {
  readonly dir: string;
  readonly store: string;
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-former-namespace-" });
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

async function initCheckout(dir: string, shared?: string): Promise<Checkout> {
  await Deno.mkdir(dir, { recursive: true });
  const homeDir = join(dir, "home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(dir), { tools: [] });
  if (shared === undefined) return { dir, store: join(dir, ".swamp") };
  const marker = join(dir, ".swamp.yaml");
  await Deno.writeTextFile(
    marker,
    (await Deno.readTextFile(marker)).trimEnd() +
      `\ndatastore:\n  type: filesystem\n  path: '${shared}'\n`,
  );
  return { dir, store: shared };
}

async function withRepo<T>(
  { dir }: Checkout,
  fn: (repo: RepositoryContext) => Promise<T>,
): Promise<T> {
  const { repoContext } = await requireInitializedRepoUnlocked({
    repoDir: dir,
    outputMode: "json",
  });
  try {
    return await fn(repoContext);
  } finally {
    repoContext.catalogStore.close();
  }
}

async function save(checkout: Checkout, content: string): Promise<void> {
  await withRepo(checkout, (repo) =>
    repo.unifiedDataRepo.save(
      TYPE,
      MODEL_ID,
      Data.create({
        name: "result",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 100,
        tags: { type: "resource", modelName: "m" },
        ownerDefinition: { ownerType: "manual", ownerRef: "test-user" },
      }),
      new TextEncoder().encode(content),
    ));
}

function latest(checkout: Checkout): Promise<string[]> {
  return withRepo(checkout, async (repo) => {
    const records = await repo.dataQueryService.query(RESULT) as Array<
      { namespace: string; version: number }
    >;
    return records.map((r) => `${r.namespace}@${r.version}`).sort();
  });
}

async function setAndMigrate({ dir }: Checkout): Promise<void> {
  await datastoreNamespaceSetCommand.parse(["team", "--repo-dir", dir]);
  await datastoreNamespaceMigrateCommand.parse([
    "--confirm",
    "--repo-dir",
    dir,
  ]);
}

async function contentFiles({ store }: Checkout): Promise<string[]> {
  const contents: string[] = [];
  for await (const entry of walk(store, { includeDirs: false })) {
    if (entry.name === "raw") {
      contents.push(await Deno.readTextFile(entry.path));
    }
  }
  return contents.sort();
}

for (const layout of ["repo-local", "shared"] as const) {
  Deno.test(`namespace migrate and unset: a ${layout} datastore's queries return each record once, under the namespace that holds it`, async () => {
    await withTempDir(async (root) => {
      const checkout = await initCheckout(
        join(root, "a"),
        layout === "shared" ? join(root, "store") : undefined,
      );
      await save(checkout, "one");
      assertEquals(await latest(checkout), ["@1"]);

      await setAndMigrate(checkout);
      assertEquals(await latest(checkout), ["team@1"]);
      assertEquals(await contentFiles(checkout), ["one"]);

      await save(checkout, "two");
      assertEquals(await latest(checkout), ["team@2"]);

      await datastoreNamespaceUnsetCommand.parse([
        "--migrate",
        "--confirm",
        "--repo-dir",
        checkout.dir,
      ]);
      assertEquals(await latest(checkout), ["@2"]);
      assertEquals(await contentFiles(checkout), ["one", "two"]);
    });
  });
}

Deno.test("namespace migrate: a second checkout that only receives the new .swamp.yaml returns each record once", async () => {
  await withTempDir(async (root) => {
    const shared = join(root, "store");
    const a = await initCheckout(join(root, "a"), shared);
    const b = await initCheckout(join(root, "b"), shared);
    await save(a, "one");
    assertEquals(await latest(b), ["@1"]);

    await setAndMigrate(a);
    await save(a, "two");
    await Deno.copyFile(join(a.dir, ".swamp.yaml"), join(b.dir, ".swamp.yaml"));

    assertEquals(await latest(b), ["team@2"]);
  });
});

Deno.test("namespace migrate: a populated catalog that already holds both copies is corrected on the next open, and doctor finds it complete", async () => {
  await withTempDir(async (root) => {
    const checkout = await initCheckout(join(root, "a"), join(root, "store"));
    await setAndMigrate(checkout);
    await save(checkout, "one");
    assertEquals(await latest(checkout), ["team@1"]);

    const catalog = new CatalogStore(catalogDbPath(checkout.dir));
    const [row] = [...catalog.iterate()];
    catalog.upsert({ ...row, namespace: "" });
    assert(catalog.isPopulated());
    assertEquals(catalog.count(), 2);
    catalog.close();

    assertEquals(await latest(checkout), ["team@1"]);
    const summary = await withRepo(checkout, (repo) =>
      compareCatalogToDisk(
        repo.catalogStore,
        repo.unifiedDataRepo,
        restoreNamespace("team"),
        { surplus: true },
      ));
    assertEquals(summary, {
      diskRecords: 1,
      catalogRecords: 1,
      shortfalls: [],
      surplus: [],
    });
  });
});
