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
import { Command } from "@cliffy/command";
import { exists, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { createInMemoryRemote } from "../../../packages/testing/in_memory_remote.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { FileLock } from "../../infrastructure/persistence/file_lock.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { v2StoreFixture } from "../../infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import { createDatastoreMigrateV3Command } from "./datastore_migrate_v3.ts";

await initializeLogging({});

let scans = 0;
const noOtherSwamp = () => {
  scans++;
  return Promise.resolve([]);
};

async function migrateV3(args: string[]): Promise<void> {
  const root = new Command()
    .globalOption("--json", "JSON output")
    .command(
      "migrate-v3",
      createDatastoreMigrateV3Command({ scan: noOtherSwamp }),
    );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await root.parse(["migrate-v3", ...args, "--json"]);
  } finally {
    console.log = originalLog;
  }
}

async function datastoreFormat(repoDir: string): Promise<number | undefined> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return marker?.datastore?.format;
}

// on Windows a handle the command path left open under .swamp/data would stop
// the cut-over's rename with os error 5
Deno.test("datastore migrate-v3: rehearse, cutover and revert run through the command, and revert restores v2 (swamp-club#5459)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 200, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir];

  await migrateV3(["rehearse", "--target", target, ...common]);
  scans = 0;
  await migrateV3(["cutover", "--target", target, ...common]);
  // the cut-over scans before the freeze and again in its guard
  assertEquals(scans, 2);
  assertEquals(await datastoreFormat(store.repoDir), 3);
  assertEquals(await exists(join(store.datastoreRoot, "data")), false);

  scans = 0;
  await migrateV3(["revert", ...common]);
  assertEquals(scans, 1);
  assertEquals(await datastoreFormat(store.repoDir), undefined);
  assertEquals(await exists(join(store.datastoreRoot, "data")), true);
});

/**
 * a bucket datastore type over the in-memory reference, registered under a
 * per-run name; its bucket holds a real v2 store's data
 */
async function withBucketRepo(
  fn: (repoDir: string, typeName: string) => Promise<void>,
  provider: { namespaces?: string[]; dropRead?: boolean } = {},
): Promise<void> {
  const typeName = `test-bucket-${crypto.randomUUID()}`;
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
  ]);
  const remote = createInMemoryRemote({ controlPlane: true });
  const writerCache = await Deno.makeTempDir({ prefix: "swamp-mv3-writer-" });
  const lockRoot = await Deno.makeTempDir({ prefix: "swamp-mv3-locks-" });
  try {
    for await (const entry of walk(join(store.datastoreRoot, "data"))) {
      if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
      const rel = relative(store.datastoreRoot, entry.path);
      await Deno.mkdir(dirname(join(writerCache, rel)), { recursive: true });
      await Deno.copyFile(entry.path, join(writerCache, rel));
    }
    const writer = remote.connect(writerCache);
    await writer.markDirty();
    await writer.pushChanged();
    datastoreTypeRegistry.register({
      type: typeName,
      name: "Test bucket",
      description: "An in-memory bucket for migrate-v3",
      isBuiltIn: false,
      createProvider: () =>
        ({
          createLock: (_path: string, options?: Record<string, unknown>) =>
            new FileLock(lockRoot, { ...options, sameHostPidCheck: false }),
          createVerifier: () => ({
            verify: () =>
              Promise.resolve({
                healthy: true,
                message: "ok",
                latencyMs: 1,
                datastoreType: typeName,
              }),
          }),
          resolveDatastorePath: () => lockRoot,
          resolveCachePath: (repoDir: string) => join(repoDir, ".bucket-cache"),
          createSyncService: (_repoDir: string, cachePath: string) => {
            const service = remote.connect(cachePath);
            return provider.dropRead
              ? { ...service, readRemoteIndex: undefined }
              : service;
          },
          datastoreControlPlaneStore: () =>
            remote.datastoreControlPlaneStore!(),
          listNamespaces: () => Promise.resolve(provider.namespaces ?? []),
        }) as never,
    });
    const markerPath = join(store.repoDir, ".swamp.yaml");
    await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
      swampVersion: "test",
      initializedAt: new Date(0).toISOString(),
    });
    await Deno.writeTextFile(
      markerPath,
      (await Deno.readTextFile(markerPath)).trimEnd() + "\n" + [
        "datastore:",
        `  type: '${typeName}'`,
        "  config:",
        "    bucket: test-bucket",
      ].join("\n") + "\n",
    );
    // pulled through the path the command resolves, so its sync state is found
    const cacheDir = join(await Deno.realPath(store.repoDir), ".bucket-cache");
    await Deno.mkdir(cacheDir, { recursive: true });
    await remote.connect(cacheDir).pullChanged();
    await fn(store.repoDir, typeName);
  } finally {
    datastoreTypeRegistry.invalidateType(typeName);
    await Deno.remove(writerCache, { recursive: true }).catch(() => {});
    await Deno.remove(lockRoot, { recursive: true }).catch(() => {});
  }
}

Deno.test("datastore migrate-v3: rehearse reads a bucket datastore through its provider, and cutover refuses it for now", async () => {
  await withBucketRepo(async (repoDir) => {
    const common = ["--repo-dir", repoDir, "--run", "bucket-run"];
    await migrateV3(["rehearse", "--target", join(repoDir, "v3"), ...common]);
    const run = JSON.parse(
      await Deno.readTextFile(
        join(repoDir, ".swamp", "migrate-v3", "bucket-run", "run.json"),
      ),
    );
    assertEquals(run.source.kind, "bucket");
    assertEquals(run.state, "rehearsed");
    await assertRejects(
      () => migrateV3(["cutover", "--target", join(repoDir, "v3"), ...common]),
      Error,
      "seed and switch",
    );
  });
});

Deno.test("datastore migrate-v3: a bucket that holds another namespace refuses", async () => {
  await withBucketRepo(async (repoDir) => {
    await assertRejects(
      () =>
        migrateV3([
          "rehearse",
          "--target",
          join(repoDir, "v3"),
          "--repo-dir",
          repoDir,
        ]),
      Error,
      "also holds other-team",
    );
  }, { namespaces: ["other-team"] });
});

Deno.test("datastore migrate-v3: a bucket provider without the migration read members refuses, naming them", async () => {
  await withBucketRepo(async (repoDir) => {
    await assertRejects(
      () =>
        migrateV3([
          "rehearse",
          "--target",
          join(repoDir, "v3"),
          "--repo-dir",
          repoDir,
        ]),
      Error,
      "readRemoteIndex",
    );
  }, { dropRead: true });
});
