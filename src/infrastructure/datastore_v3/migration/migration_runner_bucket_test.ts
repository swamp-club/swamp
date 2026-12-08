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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { exists, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "../../../../packages/testing/in_memory_remote.ts";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../../../domain/datastore/datastore_sync_service.ts";
import { FileLock } from "../../persistence/file_lock.ts";
import { v2StoreFixture } from "./v2_store_fixture.ts";
import {
  BUCKET_FREEZE_POINT_FILE,
  type BucketCutOverDeps,
  bucketCutOverToBuilt,
  cutOverMigration,
  type MigrationSetup,
  type MigrationVerify,
  readMigrationRun,
  rehearseBucketMigration,
  revertMigration,
  runDirOf,
} from "./migration_runner.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const MARKER = "_control/datastore-format";
const NS = "team";
const okVerify: MigrationVerify = () =>
  Promise.resolve({ ok: true, mismatches: [] });

interface World extends AsyncDisposable {
  remote: InMemoryRemote;
  setup: MigrationSetup;
  deps: BucketCutOverDeps;
  lockRoot: string;
  markerOf(): { migrating?: { nonce?: string } } | undefined;
}

/** a real v2 store pushed into an in-memory bucket, pulled by a second cache */
async function world(namespace?: string): Promise<World> {
  const root = await Deno.makeTempDir({ prefix: "swamp-bucket-runner-" });
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    { kind: "save", model: 1, name: 1, bytes: 50, keep: 10 },
  ]);
  const remote = createInMemoryRemote({ controlPlane: true });
  const writerCache = join(root, "writer");
  const cacheRoot = join(root, "cache");
  const lockRoot = join(root, "locks");
  const repoDir = join(root, "repo");
  for (const dir of [writerCache, cacheRoot, lockRoot, repoDir]) {
    await Deno.mkdir(dir, { recursive: true });
  }
  const nsDir = namespace ? join(writerCache, namespace) : writerCache;
  for await (const entry of walk(join(store.datastoreRoot, "data"))) {
    if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
    const rel = relative(store.datastoreRoot, entry.path);
    await Deno.mkdir(dirname(join(nsDir, rel)), { recursive: true });
    await Deno.copyFile(entry.path, join(nsDir, rel));
  }
  const writer = remote.connect(writerCache);
  const options = namespace ? { namespace } : undefined;
  await writer.markDirty(options);
  await writer.pushChanged(options);
  const reader = remote.connect(cacheRoot);
  await reader.pullChanged(options);
  const markerStore = remote.datastoreControlPlaneStore!();
  const provider = {
    createLock: (_path: string, lockOptions?: Record<string, unknown>) =>
      new FileLock(lockRoot, { ...lockOptions, sameHostPidCheck: false }),
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => markerStore,
    storage: () => {
      throw new Error("unused");
    },
    replicaTarget: () => {
      throw new Error("unused");
    },
    replicaPaths: () => {
      throw new Error("unused");
    },
  } as unknown as DatastoreProvider;
  const setup: MigrationSetup = {
    repoDir,
    v2Root: cacheRoot,
    layout: "bucket",
    targetPath: join(root, "target"),
    runId: "run-1",
  };
  const deps: BucketCutOverDeps = {
    service: reader as unknown as DatastoreSyncService,
    source: {
      kind: "bucket",
      identity: {
        datastoreType: "@swamp/s3-datastore",
        ...(namespace ? { namespace } : {}),
        datastorePath: lockRoot,
      },
      read: "cache",
      cacheRoot,
    },
    provider,
    datastorePath: lockRoot,
    markerStore,
    extension: { name: "@swamp/s3-datastore", version: "2026.12.08.2" },
    writtenBy: "test",
    verify: okVerify,
    scanProcesses: () => Promise.resolve([]),
  };
  return {
    remote,
    setup,
    deps,
    lockRoot,
    markerOf: () => {
      const bytes = remote.controlPlaneRecords().get(MARKER);
      return bytes === undefined
        ? undefined
        : JSON.parse(new TextDecoder().decode(bytes));
    },
    [Symbol.asyncDispose]: async () => {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    },
  };
}

const signal = () => AbortSignal.timeout(120_000);

Deno.test("rehearseBucketMigration: builds and verifies from the bucket, writes nothing remote, and leaves no scratch", async () => {
  await using w = await world();
  const writes = w.remote.writeCount();
  const report = await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  assertEquals(report.refusals, []);
  assert(report.versions > 0);
  assert(report.bucketRead.trustedByVersion > 0);
  assertEquals(w.remote.writeCount(), writes);
  assertEquals(w.markerOf(), undefined);
  const runDir = runDirOf(w.setup.repoDir, w.setup.runId);
  assertEquals(await exists(join(runDir, "scratch")), false);
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.source?.kind,
    "bucket",
  );
});

Deno.test("bucketCutOverToBuilt: under the freeze, reads with its nonce, builds, records the freeze point and returns with the freeze held", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const filesBefore = new Map(w.remote.files());
  const controlBefore = new Set(w.remote.controlPlaneRecords().keys());
  const built = await bucketCutOverToBuilt(w.setup, w.deps, {
    signal: signal(),
  });
  try {
    assertEquals(w.markerOf()?.migrating?.nonce, built.freeze.nonce);
    const run = await readMigrationRun(w.setup.repoDir, "run-1");
    assertEquals(run?.state, "built");
    assertEquals(run?.bucket?.nonce, built.freeze.nonce);
    assert(
      await exists(
        join(runDirOf(w.setup.repoDir, "run-1"), BUCKET_FREEZE_POINT_FILE),
      ),
    );
    assertEquals(built.freezePoint.mode, "authoritative");
    assertEquals(
      new Map(w.remote.files()),
      filesBefore,
      "the bucket's data and index are untouched",
    );
    assertEquals(
      [...w.remote.controlPlaneRecords().keys()].filter((k) =>
        !controlBefore.has(k)
      ),
      [MARKER],
      "the only control-plane write is the migration marker",
    );
    assertEquals(
      await exists(join(runDirOf(w.setup.repoDir, "run-1"), "cutover-scratch")),
      false,
    );
  } finally {
    await built.freeze.release();
  }
  assertEquals(w.markerOf(), undefined, "release reopens v2");
});

Deno.test("bucketCutOverToBuilt: a reader that drops the nonce refuses under the marker, and v2 reopens with the run rehearsed", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const service = w.deps.service;
  const deps: BucketCutOverDeps = {
    ...w.deps,
    service: {
      ...service,
      readRemoteIndex: (options) =>
        service.readRemoteIndex!({ ...options, migrationNonce: undefined }),
    },
  };
  await assertRejects(() =>
    bucketCutOverToBuilt(w.setup, deps, { signal: signal() })
  );
  assertEquals(w.markerOf(), undefined);
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.state,
    "rehearsed",
  );
});

Deno.test("bucketCutOverToBuilt: a lock lost during the build refuses with nothing built", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const deps: BucketCutOverDeps = {
    ...w.deps,
    verify: async () => {
      // another process takes the lock over, as a stale-lock waiter would
      for await (const entry of walk(w.lockRoot)) {
        if (entry.isFile) await Deno.remove(entry.path);
      }
      return { ok: true, mismatches: [] };
    },
  };
  await assertRejects(() =>
    bucketCutOverToBuilt(w.setup, deps, { signal: signal() })
  );
  assert((await readMigrationRun(w.setup.repoDir, "run-1"))?.state !== "built");
});

Deno.test("bucketCutOverToBuilt: a namespaced v2 serve's fresh heartbeat refuses the freeze", async () => {
  await using w = await world(NS);
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  w.remote.seedControlPlane(
    "heartbeats/serve-1",
    encode(JSON.stringify({ heartbeatAt: new Date().toISOString() })),
    { namespace: NS },
  );
  await assertRejects(
    () => bucketCutOverToBuilt(w.setup, w.deps, { signal: signal() }),
    Error,
    "A v2 serve is running",
  );
  assertEquals(w.markerOf(), undefined);
});

Deno.test("rehearseBucketMigration: a run frozen or built is not rehearsed over", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const built = await bucketCutOverToBuilt(w.setup, w.deps, {
    signal: signal(),
  });
  try {
    await assertRejects(
      () =>
        rehearseBucketMigration(w.setup, w.deps, {
          signal: signal(),
          verify: okVerify,
        }),
      Error,
      "revert it first",
    );
  } finally {
    await built.freeze.release();
  }
});

Deno.test("revertMigration: a built bucket run clears the migration's marker by its nonce, and refuses another datastore", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const built = await bucketCutOverToBuilt(w.setup, w.deps, {
    signal: signal(),
  });
  // as if the process died: the freeze is never released
  void built;
  await assertRejects(
    () =>
      revertMigration(w.setup.repoDir, "run-1", {
        bucket: {
          markerStore: w.deps.markerStore,
          identity: { ...w.deps.source.identity, datastorePath: "/elsewhere" },
        },
      }),
    Error,
    "point it back at the frozen datastore",
  );
  assert(w.markerOf()?.migrating !== undefined);
  await revertMigration(w.setup.repoDir, "run-1", {
    bucket: {
      markerStore: w.deps.markerStore,
      identity: w.deps.source.identity,
    },
  });
  assertEquals(w.markerOf(), undefined);
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.state,
    "reverted",
  );
});

Deno.test("revertMigration: a bucket run puts back the exact marker the freeze replaced", async () => {
  await using w = await world();
  const prior = encode('{"format":2,"writtenBy":"swamp 2026.11.30.1"}');
  w.remote.seedControlPlane("datastore-format", prior);
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  await bucketCutOverToBuilt(w.setup, w.deps, { signal: signal() });
  assert(w.markerOf()?.migrating !== undefined);
  await revertMigration(w.setup.repoDir, "run-1", {
    bucket: {
      markerStore: w.deps.markerStore,
      identity: w.deps.source.identity,
    },
  });
  assertEquals(w.remote.controlPlaneRecords().get(MARKER), prior);
});

Deno.test("cutOverMigration: a bucket source refuses until the seed and switch steps exist", async () => {
  await using w = await world();
  await assertRejects(
    () =>
      cutOverMigration({ ...w.setup, source: w.deps.source }, {
        signal: signal(),
      }),
    Error,
    "seed and switch",
  );
});
