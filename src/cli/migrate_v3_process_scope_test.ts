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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { RepoPath } from "../domain/repo/repo_path.ts";
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";
import { RepoMarkerRepository } from "../infrastructure/persistence/repo_marker_repository.ts";
import { migrationProcessScope } from "./migrate_v3_process_scope.ts";

async function withRepos(
  fn: (root: string, mine: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-scope-" }),
  );
  try {
    const mine = join(root, "mine");
    await Deno.mkdir(mine);
    await new RepoMarkerRepository().write(RepoPath.create(mine), {
      swampVersion: "test",
      initializedAt: new Date(0).toISOString(),
    });
    await fn(root, mine);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

async function otherRepo(root: string, name: string, yaml: string) {
  const dir = join(root, name);
  await Deno.mkdir(dir);
  await Deno.writeTextFile(join(dir, ".swamp.yaml"), yaml);
  return dir;
}

Deno.test("migrationProcessScope: another repo's datastore is read as written, and anything it cannot place is unknown (swamp-club#5595)", async () => {
  await withRepos(async (root, mine) => {
    const scope = await migrationProcessScope(mine, "run");
    const keys = (dir: string) => scope.datastoreKeysOf(dir);
    assertEquals(
      await keys(await otherRepo(root, "plain", "swampVersion: x\n")),
      [`fs|${join(root, "plain", ".swamp")}`],
    );
    const shared = join(root, "shared");
    await Deno.mkdir(shared);
    assertEquals(
      await keys(
        await otherRepo(
          root,
          "fs",
          `datastore:\n  type: filesystem\n  path: ${shared}\n`,
        ),
      ),
      [`fs|${shared}`],
    );
    assertEquals(
      await keys(
        await otherRepo(
          root,
          "nested",
          "datastore:\n  type: '@swamp/s3-datastore'\n  config:\n    bucket: b\n    prefix: /team/v2/\n",
        ),
      ),
      ["bucket|b|team/v2"],
    );
    assertEquals(
      await keys(
        await otherRepo(
          root,
          "beside",
          "datastore:\n  type: s3\n  bucket: b\n  prefix: team/v2\n",
        ),
      ),
      ["bucket|b|team/v2"],
    );
    assertEquals(
      await keys(
        await otherRepo(
          root,
          "nobucket",
          "datastore:\n  type: '@acme/store'\n  config:\n    region: x\n",
        ),
      ),
      ["type|@acme/store"],
    );
    assertEquals(
      await keys(
        await otherRepo(
          root,
          "expr",
          "datastore:\n  type: s3\n  config:\n    bucket: ${{ env.BUCKET }}\n",
        ),
      ),
      undefined,
    );
    assertEquals(await keys(join(root, "missing")), undefined);
    for (const path of ["~/shared", "$SHARED/data", "${SHARED}/data"]) {
      assertEquals(
        await keys(
          await otherRepo(
            root,
            `env-${crypto.randomUUID()}`,
            `datastore:\n  type: filesystem\n  path: "${path}"\n`,
          ),
        ),
        undefined,
        `${path} is expanded by the other process's own environment`,
      );
    }
  });
});

Deno.test("migrationProcessScope: this repo's own datastore is in scope (swamp-club#5595)", async () => {
  await withRepos(async (_root, mine) => {
    const scope = await migrationProcessScope(mine, "run");
    assertEquals(scope.repoDir, mine);
    assertEquals([...scope.datastoreKeys], [`fs|${join(mine, ".swamp")}`]);
  });
});

Deno.test("migrationProcessScope: a repo whose own datastore names no bucket builds no scope, so every process counts (swamp-club#5595)", async () => {
  await withRepos(async (_root, mine) => {
    const type = `test-nobucket-${crypto.randomUUID()}`;
    datastoreTypeRegistry.register({
      type,
      name: "No bucket",
      description: "names its bucket another way",
      isBuiltIn: false,
      createProvider: () =>
        ({
          resolveDatastorePath: (repo: string) => join(repo, ".store"),
        }) as never,
    });
    try {
      await Deno.writeTextFile(
        join(mine, ".swamp.yaml"),
        `swampVersion: test\ndatastore:\n  type: '${type}'\n  config:\n    bucketName: b\n`,
      );
      await assertRejects(
        () => migrationProcessScope(mine, "run"),
        Error,
        "no datastore key",
      );
    } finally {
      datastoreTypeRegistry.invalidateType(type);
    }
  });
});

Deno.test("migrationProcessScope: another repo on an extension datastore is placed by its extension's locator, the same place shared or not; a type this process has not loaded is placed apart by its type", async () => {
  await withRepos(async (root, mine) => {
    const type = `test-place-${crypto.randomUUID()}`;
    datastoreTypeRegistry.register({
      type,
      name: "Placed",
      description: "names its place itself",
      isBuiltIn: false,
      createProvider: (config) =>
        ({
          resolveDatastorePath: (repo: string) => join(repo, ".store"),
          migrationLocator: () => ({
            id: `test:h/db/t/${String(config.namespace)}`,
            display: `test://h/db/t/${String(config.namespace)}`,
          }),
        }) as never,
    });
    try {
      const scope = await migrationProcessScope(mine, "run");
      const keysAt = async (name: string, namespace: string, at = type) =>
        await scope.datastoreKeysOf(
          await otherRepo(
            root,
            name,
            `datastore:\n  type: '${at}'\n  config:\n    namespace: ${namespace}\n`,
          ),
        );
      assertEquals(await keysAt("a", "a"), ["place|test:h/db/t/a"]);
      assertEquals(await keysAt("also-a", "a"), ["place|test:h/db/t/a"]);
      assertEquals(await keysAt("b", "b"), ["place|test:h/db/t/b"]);
      // another type, which cannot be this repo's datastore, is placed apart
      const unloaded = `@unloaded/${crypto.randomUUID()}`;
      assertEquals(await keysAt("unloaded", "a", unloaded), [
        `type|${unloaded}`,
      ]);
    } finally {
      datastoreTypeRegistry.invalidateType(type);
    }
  });
});

Deno.test("migrationProcessScope: a bucket datastore is keyed by its bucket and by its place, so a checkout naming the bucket only through its provider still overlaps", async () => {
  await withRepos(async (root, mine) => {
    const type = `test-bucket-place-${crypto.randomUUID()}`;
    datastoreTypeRegistry.register({
      type,
      name: "Bucket placed",
      description: "a bucket named by config or by default",
      isBuiltIn: false,
      createProvider: (config) =>
        ({
          resolveDatastorePath: (repo: string) => join(repo, ".store"),
          migrationLocator: () => ({
            id: `test:/${String(config.bucket ?? "b")}/${
              String(config.prefix)
            }`,
            display: `test://${String(config.bucket ?? "b")}/${
              String(config.prefix)
            }`,
          }),
        }) as never,
    });
    try {
      await Deno.writeTextFile(
        join(mine, ".swamp.yaml"),
        `swampVersion: test\ndatastore:\n  type: '${type}'\n  config:\n    bucket: b\n    prefix: p\n`,
      );
      const scope = await migrationProcessScope(mine, "run");
      assertEquals([...scope.datastoreKeys].sort(), [
        "bucket|b|p",
        "place|test:/b/p",
      ]);
      const other = await scope.datastoreKeysOf(
        await otherRepo(
          root,
          "default-bucket",
          `datastore:\n  type: '${type}'\n  config:\n    prefix: p\n`,
        ),
      );
      assertEquals(other, ["place|test:/b/p"]);
    } finally {
      datastoreTypeRegistry.invalidateType(type);
    }
  });
});
