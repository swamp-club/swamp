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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { parse } from "@std/yaml";
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "../../../../packages/testing/in_memory_remote.ts";
import type { CustomDatastoreConfig } from "../../../domain/datastore/datastore_config.ts";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../../../domain/datastore/datastore_sync_service.ts";
import { V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION } from "../../../domain/datastore/v3_hosting.ts";
import { DATASTORE_FORMAT_MARKER_KEY } from "../../../domain/datastore/datastore_format.ts";
import { FileLock } from "../../persistence/file_lock.ts";
import { withMockedEnv } from "../../persistence/path_test_helpers.ts";
import { initializeV3BucketDatastore } from "../v3_bucket_setup.ts";
import {
  bucketCutOver,
  type BucketSwitchTarget,
  finishMigration,
} from "./bucket_switch.ts";
import {
  type BucketCutOverDeps,
  type MigrationSetup,
  type MigrationVerify,
  readMigrationRun,
  rehearseBucketMigration,
  revertMigration,
} from "./migration_runner.ts";
import {
  seedProgressPath,
  type seedV3BucketDatastore,
  type V3SeedStep,
} from "./v3_bucket_seed.ts";
import { v2StoreFixture } from "./v2_store_fixture.ts";

const okVerify: MigrationVerify = () =>
  Promise.resolve({ ok: true, mismatches: [] });
const signal = () => AbortSignal.timeout(120_000);
const V2_CONFIG = {
  type: "@swamp/s3-datastore",
  config: { bucket: "bucket-x", prefix: "v2", region: "eu-west-1" },
};
const TO: BucketSwitchTarget = { prefix: "v3" };

interface World extends AsyncDisposable {
  remote: InMemoryRemote;
  v3Remote: InMemoryRemote;
  setup: MigrationSetup;
  deps: BucketCutOverDeps;
  source: CustomDatastoreConfig;
  v3Provider: DatastoreProvider;
  lockRoot: string;
  /** fails the next v3 control-plane write, as a lost connection would */
  failNextV3Put: boolean;
  /** fails the next v2 control-plane write */
  failNextV2Put: boolean;
  seed: typeof seedV3BucketDatastore;
  v2Marker(): Promise<unknown>;
  v3Marker(): Promise<{ seed?: string } | undefined>;
  repoConfig(): Promise<{ config?: { prefix?: string }; format?: number }>;
  lockFree(): Promise<boolean>;
}

/** a real v2 store in an in-memory bucket, a v3 bucket beside it, and a repository on v2 */
async function world(): Promise<World> {
  const root = await Deno.makeTempDir({ prefix: "swamp-bucket-cutover-" });
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
  ]);
  const remote = createInMemoryRemote({ controlPlane: true });
  const writerCache = join(root, "writer");
  const cacheRoot = join(root, "cache");
  const lockRoot = join(root, "locks");
  const repoDir = join(root, "repo");
  for (const dir of [writerCache, cacheRoot, lockRoot, repoDir]) {
    await Deno.mkdir(dir, { recursive: true });
  }
  for await (const entry of walk(join(store.datastoreRoot, "data"))) {
    if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
    const rel = relative(store.datastoreRoot, entry.path);
    await Deno.mkdir(dirname(join(writerCache, rel)), { recursive: true });
    await Deno.copyFile(entry.path, join(writerCache, rel));
  }
  const writer = remote.connect(writerCache);
  await writer.markDirty();
  await writer.pushChanged();
  const reader = remote.connect(cacheRoot);
  await reader.pullChanged();
  await Deno.writeTextFile(
    join(repoDir, ".swamp.yaml"),
    `swampVersion: test\ninitializedAt: "2026-12-08T00:00:00Z"\ndatastore:\n  type: "${V2_CONFIG.type}"\n  config:\n    bucket: bucket-x\n    prefix: v2\n    region: eu-west-1\n`,
  );
  const plane = remote.datastoreControlPlaneStore!();
  const w = {} as World;
  const markerStore = {
    ...plane,
    get: plane.get.bind(plane),
    list: plane.list.bind(plane),
    delete: plane.delete.bind(plane),
    putIfAbsent: plane.putIfAbsent.bind(plane),
    put: (key: string, data: Uint8Array) => {
      if (w.failNextV2Put) {
        w.failNextV2Put = false;
        return Promise.reject(new Error("the moved marker was not written"));
      }
      return plane.put(key, data);
    },
  };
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
  const v3Remote = createInMemoryRemote({
    controlPlane: true,
    storage: true,
    replicaTarget: { type: "s3", bucket: "bucket-x", prefix: "v3" },
    replicaPaths: true,
  });
  const v3Plane = v3Remote.datastoreControlPlaneStore!();
  const v3Provider = {
    createLock: () => {
      throw new Error("unused");
    },
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => ({
      get: v3Plane.get.bind(v3Plane),
      list: v3Plane.list.bind(v3Plane),
      delete: v3Plane.delete.bind(v3Plane),
      putIfAbsent: v3Plane.putIfAbsent.bind(v3Plane),
      put: (key: string, data: Uint8Array) => {
        if (w.failNextV3Put) {
          w.failNextV3Put = false;
          return Promise.reject(new Error("connection reset"));
        }
        return v3Plane.put(key, data);
      },
    }),
    storage: () => v3Remote.storage!(),
    replicaTarget: () => v3Remote.replicaTarget!(),
    replicaPaths: () => v3Remote.replicaPaths!(),
  } as unknown as DatastoreProvider;
  const source: CustomDatastoreConfig = {
    ...V2_CONFIG,
    datastorePath: lockRoot,
  } as CustomDatastoreConfig;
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
        datastoreType: V2_CONFIG.type,
        datastorePath: lockRoot,
        locator: { bucket: "bucket-x", prefix: "v2", region: "eu-west-1" },
      },
      read: "cache",
      cacheRoot,
    },
    provider,
    datastorePath: lockRoot,
    markerStore,
    extension: {
      name: V2_CONFIG.type,
      version: V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION,
    },
    writtenBy: "test",
    verify: okVerify,
    scanProcesses: () => Promise.resolve([]),
  };
  const json = (bytes: Uint8Array | null) =>
    bytes === null ? undefined : JSON.parse(new TextDecoder().decode(bytes));
  Object.assign(w, {
    remote,
    v3Remote,
    setup: { ...setup, source: deps.source },
    deps,
    source,
    v3Provider,
    lockRoot,
    failNextV3Put: false,
    failNextV2Put: false,
    seed: (async (input) => {
      await initializeV3BucketDatastore(v3Provider, V2_CONFIG.type, "test", {
        seed: input.seedId,
      });
      await input.assertHeld("the seed");
      return {
        logId: "log-1",
        cursor: 3,
        commits: 3,
        chunks: { uploaded: 0, present: 0 },
        timingsMs: { chunks: 0, publish: 0, verify: 0 },
      };
    }) as typeof seedV3BucketDatastore,
    v2Marker: async () =>
      json(await markerStore.get(DATASTORE_FORMAT_MARKER_KEY)),
    v3Marker: async () => json(await v3Plane.get(DATASTORE_FORMAT_MARKER_KEY)),
    repoConfig: async () =>
      (parse(await Deno.readTextFile(join(repoDir, ".swamp.yaml"))) as {
        datastore: { config?: { prefix?: string }; format?: number };
      }).datastore,
    lockFree: async () => {
      const lock = new FileLock(lockRoot, { lockKey: ".datastore.lock" });
      // one attempt with no deadline, so a stalled event loop never reads as a held lock
      if (!await lock.tryAcquire()) return false;
      await lock.release();
      return true;
    },
    [Symbol.asyncDispose]: async () => {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    },
  });
  return w;
}

async function seedIdOf(w: World): Promise<string | undefined> {
  return (await readMigrationRun(w.setup.repoDir, w.setup.runId))?.bucket
    ?.seedAndSwitch?.seed?.seedId;
}

function cutOver(
  w: World,
  recheckScope: (nonce: string) => Promise<void> = () => Promise.resolve(),
  to: BucketSwitchTarget = TO,
  // cut-over logic is tested on every OS; hosting is tested apart
  platform: { readonly os: string; readonly arch: string } = {
    os: "linux",
    arch: "x86_64",
  },
) {
  return bucketCutOver(
    w.setup,
    w.deps,
    {
      context: {
        repoDir: w.setup.repoDir,
        runId: w.setup.runId,
        source: w.source,
        v2: {
          provider: w.deps.provider,
          datastorePath: w.deps.datastorePath,
          markerStore: w.deps.markerStore,
        },
        service: w.deps.service,
      },
      to,
      v3Provider: w.v3Provider,
      recheckScope,
      syncTimeoutMs: 60_000,
      seedForTesting: w.seed,
      platform,
    },
    { signal: signal() },
  );
}

async function rehearse(w: World) {
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
}

Deno.test("bucketCutOver: builds, seeds and switches under one freeze: v2 is moved to the v3 prefix with its lock kept, the seed is cleared and the repository points at v3 (swamp-club#5512)", async () => {
  await using w = await world();
  await rehearse(w);
  const report = await cutOver(w);
  assertEquals(report.movedTo, "s3://bucket-x/v3");
  assertEquals(report.cursor, 3);
  assertEquals(report.locksKept, true);
  const run = await readMigrationRun(w.setup.repoDir, w.setup.runId);
  assertEquals(run?.state, "bucket_switched");
  assertEquals(run?.bucket?.seedAndSwitch?.to, TO);
  assertEquals(
    (await w.v2Marker() as { movedTo?: string }).movedTo,
    "s3://bucket-x/v3",
  );
  assertEquals((await w.v3Marker())?.seed, undefined);
  const config = await w.repoConfig();
  assertEquals(config.config?.prefix, "v3");
  assertEquals(config.format, 3);
  assertEquals(await w.lockFree(), false);
});

Deno.test("bucketCutOver: a namespace that appeared since the rehearsal refuses under the freeze, before the seed; v2 reopens and the run is rehearsed again (swamp-club#5512)", async () => {
  await using w = await world();
  await rehearse(w);
  let checked = 0;
  await assertRejects(
    () =>
      cutOver(w, () => {
        checked++;
        return Promise.reject(
          new Error("the bucket also holds namespace late-team"),
        );
      }),
    Error,
    "late-team",
  );
  assertEquals(checked, 1);
  const run = await readMigrationRun(w.setup.repoDir, w.setup.runId);
  assertEquals(run?.state, "rehearsed");
  assertEquals(await w.v2Marker(), undefined);
  assertEquals(await w.v3Marker(), undefined);
  assertEquals((await w.repoConfig()).config?.prefix, "v2");
  assert(await w.lockFree());
});

Deno.test("bucketCutOver: a switch that fails after its first change is rolled back at once: v2's marker, the seed and the config go back and the lock is freed (swamp-club#5512)", async () => {
  await using w = await world();
  await rehearse(w);
  const failing = { ...w };
  // the seed writes the v3 marker; the switch's seed clear is the next write
  const seed = w.seed;
  failing.seed = (async (input) => {
    const result = await seed(input);
    w.failNextV3Put = true;
    return result;
  }) as typeof seedV3BucketDatastore;
  await assertRejects(() => cutOver(failing), Error, "connection reset");
  const run = await readMigrationRun(w.setup.repoDir, w.setup.runId);
  assertEquals(run?.state, "reverted");
  assertEquals(await w.v2Marker(), undefined);
  assertEquals((await w.v3Marker())?.seed, await seedIdOf(w));
  assertEquals((await w.repoConfig()).config?.prefix, "v2");
  assert(await w.lockFree());
});

Deno.test("revertMigration: a switched bucket run goes back through the switch's own revert: v2's marker, the seed, the config and the kept lock (swamp-club#5512)", async () => {
  await using w = await world();
  await rehearse(w);
  await cutOver(w);
  const report = await revertMigration(w.setup.repoDir, w.setup.runId, {
    scan: () => Promise.resolve([]),
    bucket: {
      markerStore: w.deps.markerStore,
      identity: w.deps.source.identity,
      provider: w.deps.provider,
      datastorePath: w.deps.datastorePath,
      switchContext: {
        source: w.source,
        service: w.deps.service,
        v3Provider: w.v3Provider,
        discardV3Commits: true,
        inspectV3ForTesting: () =>
          Promise.resolve({
            restored: true,
            commitsPast: 2,
            liveServes: [],
            restoreMs: 1,
          }),
      },
    },
  });
  // the switched run went back: v3's own commits are reported, not undone
  assertEquals(report.commitsAfterSwitch, 2);
  assertEquals(report.finishedCutover, false);
  const run = await readMigrationRun(w.setup.repoDir, w.setup.runId);
  assertEquals(run?.state, "reverted");
  assertEquals(await w.v2Marker(), undefined);
  assertEquals((await w.v3Marker())?.seed, await seedIdOf(w));
  assertEquals((await w.repoConfig()).config?.prefix, "v2");
  assert(await w.lockFree());
});

Deno.test("bucketCutOver: a moved marker that fails to write is rolled back, and the rollback is reported as done, not as a second failure (swamp-club#5512)", async () => {
  await using w = await world();
  await rehearse(w);
  const failing = { ...w };
  const seed = w.seed;
  failing.seed = (async (input) => {
    const result = await seed(input);
    w.failNextV2Put = true;
    return result;
  }) as typeof seedV3BucketDatastore;
  const error = await assertRejects(() => cutOver(failing));
  assert(!(error instanceof AggregateError), String(error));
  const run = await readMigrationRun(w.setup.repoDir, w.setup.runId);
  assertEquals(run?.state, "reverted");
  assertEquals(await w.v2Marker(), undefined);
  assertEquals((await w.v3Marker())?.seed, await seedIdOf(w));
  assertEquals((await w.repoConfig()).config?.prefix, "v2");
  assert(await w.lockFree());
});

function finishContext(w: World) {
  return {
    repoDir: w.setup.repoDir,
    runId: w.setup.runId,
    source: w.source,
    v2: {
      provider: w.deps.provider,
      datastorePath: w.deps.datastorePath,
      markerStore: w.deps.markerStore,
    },
    service: w.deps.service,
    say: () => {},
    signal: signal(),
    refuseOtherProcesses: () => Promise.resolve(),
  };
}

Deno.test("finishMigration: after a real cut-over, the re-read passes v2's moved marker with the run's nonce and finishes with nothing written since (swamp-club#5512)", async () => {
  await using w = await world();
  await rehearse(w);
  await cutOver(w);
  const outcome = await finishMigration(finishContext(w), w.v3Provider);
  assertEquals(outcome, { kind: "finished", cursor: 3 });
  const run = await readMigrationRun(w.setup.repoDir, w.setup.runId);
  assertEquals(run?.state, "finished");
  assertEquals(
    (await w.v2Marker() as { movedTo?: string }).movedTo,
    "s3://bucket-x/v3",
  );
  assertEquals((await w.v3Marker())?.seed, undefined);
});

Deno.test("bucketCutOver: an override of .swamp.yaml, or a .swamp.yaml that does not name the frozen datastore, refuses before the freeze (swamp-club#5512)", async () => {
  await using w = await world();
  await rehearse(w);
  await withMockedEnv({ SWAMP_DATASTORE: "s3://elsewhere" }, async () => {
    await assertRejects(() => cutOver(w), Error, "SWAMP_DATASTORE");
  });
  const yaml = join(w.setup.repoDir, ".swamp.yaml");
  await Deno.writeTextFile(
    yaml,
    'swampVersion: test\ninitializedAt: "2026-12-08T00:00:00Z"\n',
  );
  await assertRejects(() => cutOver(w), Error, "does not itself name");
  const run = await readMigrationRun(w.setup.repoDir, w.setup.runId);
  assertEquals(run?.state, "rehearsed");
  assertEquals(await w.v2Marker(), undefined);
  assert(await w.lockFree());
});

Deno.test("bucketCutOver: a .swamp.yaml in the older form, bucket and prefix beside type, is switched in that form (swamp-club#5512)", async () => {
  await using w = await world();
  await Deno.writeTextFile(
    join(w.setup.repoDir, ".swamp.yaml"),
    `swampVersion: test\ninitializedAt: "2026-12-08T00:00:00Z"\ndatastore:\n  type: "${V2_CONFIG.type}"\n  bucket: bucket-x\n  prefix: v2\n  region: eu-west-1\n`,
  );
  await rehearse(w);
  await cutOver(w);
  const raw = parse(
    await Deno.readTextFile(join(w.setup.repoDir, ".swamp.yaml")),
  ) as {
    datastore: { prefix?: string; format?: number; config?: unknown };
  };
  assertEquals(raw.datastore.prefix, "v3");
  assertEquals(raw.datastore.format, 3);
  assertEquals(raw.datastore.config, undefined);
});

Deno.test("bucketCutOver: the scope check under the freeze reads with the run's own nonce, which the migration marker carries", async () => {
  await using w = await world();
  await rehearse(w);
  let seen: string | undefined;
  let marked: string | undefined;
  await cutOver(w, async (nonce) => {
    seen = nonce;
    marked = (await w.v2Marker() as { migrating?: { nonce?: string } })
      ?.migrating?.nonce;
  });
  assertEquals(typeof seen, "string");
  assertEquals(seen, marked);
});

Deno.test("bucketCutOver: a v2 datastore under swamp's own namespace is seeded and switched solo, and revert puts its namespace back in .swamp.yaml", async () => {
  await using w = await world();
  const yaml = join(w.setup.repoDir, ".swamp.yaml");
  await Deno.writeTextFile(
    yaml,
    (await Deno.readTextFile(yaml)).trimEnd() + "\n  namespace: team\n",
  );
  const seeded: (string | undefined)[] = [];
  const seed = w.seed;
  w.seed = ((input: Parameters<typeof seed>[0]) => {
    seeded.push((input.target as { namespace?: string }).namespace);
    return seed(input);
  }) as typeof seed;
  await rehearse(w);
  await cutOver(w);
  assertEquals(seeded, [undefined]);
  assertEquals(
    (await w.repoConfig() as { namespace?: string }).namespace,
    undefined,
  );
  await revertMigration(w.setup.repoDir, w.setup.runId, {
    scan: () => Promise.resolve([]),
    bucket: {
      markerStore: w.deps.markerStore,
      identity: w.deps.source.identity,
      provider: w.deps.provider,
      datastorePath: w.deps.datastorePath,
      switchContext: {
        source: w.source,
        service: w.deps.service,
        v3Provider: w.v3Provider,
        discardV3Commits: true,
        inspectV3ForTesting: () =>
          Promise.resolve({
            restored: true,
            commitsPast: 0,
            liveServes: [],
            restoreMs: 1,
          }),
      },
    },
  });
  assertEquals(
    (await w.repoConfig() as { namespace?: string }).namespace,
    "team",
  );
});

Deno.test("bucketCutOver: .swamp.yaml takes each --to value as the extension seeded it, not as typed, and a new bucket alone takes its empty prefix", async () => {
  {
    await using w = await world();
    (w.deps.provider as { migrationTargetConfig?: unknown })
      .migrationTargetConfig = (to: Record<string, string>) => ({
        ...w.source.config,
        prefix: to.prefix.toLowerCase(),
      });
    await rehearse(w);
    await cutOver(w, undefined, { prefix: "V3" });
    assertEquals((await w.repoConfig()).config?.prefix, "v3");
  }
  {
    await using w = await world();
    await rehearse(w);
    await cutOver(w, undefined, { bucket: "bucket-y" });
    const config = (await w.repoConfig()).config as {
      bucket?: string;
      prefix?: string;
    };
    assertEquals(config.bucket, "bucket-y");
    assertEquals(config.prefix, "");
  }
});

Deno.test("bucketCutOver: a .swamp.yaml prefix written with slashes still names the datastore being migrated", async () => {
  await using w = await world();
  const yaml = join(w.setup.repoDir, ".swamp.yaml");
  await Deno.writeTextFile(
    yaml,
    (await Deno.readTextFile(yaml)).replace("prefix: v2", "prefix: /v2/"),
  );
  await rehearse(w);
  await cutOver(w);
  assertEquals((await w.repoConfig()).config?.prefix, "v3");
});

Deno.test("bucketCutOver: where v3 cannot be hosted, the cut-over refuses before the freeze and v2 is left as it was", async () => {
  await using w = await world();
  await rehearse(w);
  const marker = await w.v2Marker();
  const refused = await assertRejects(
    () => cutOver(w, undefined, TO, { os: "windows", arch: "x86_64" }),
    Error,
    "cannot host a v3 datastore here",
  );
  assertStringIncludes(refused.message, "Nothing was changed");
  assertEquals(await w.v2Marker(), marker);
  assertEquals(await w.lockFree(), true);
  assertEquals((await w.repoConfig()).format, undefined);
});

async function seedStoppedAfter(w: World, step: V3SeedStep) {
  const real = w.seed;
  let calls = 0;
  w.seed = (async (input) => {
    calls++;
    if (calls > 1) return await real(input);
    await Deno.mkdir(input.seedDir, { recursive: true });
    await Deno.writeTextFile(
      seedProgressPath(input.seedDir),
      JSON.stringify({
        v: 1,
        seedId: input.seedId,
        target: { type: V2_CONFIG.type, configSha256: "sha" },
        step,
      }),
    );
    throw new Error(`the seed stopped after ${step}`);
  }) as typeof seedV3BucketDatastore;
  await assertRejects(() => cutOver(w), Error, `stopped after ${step}`);
  return () => calls;
}

Deno.test("bucketCutOver: a retry of a run whose seed installed a copy that was never confirmed refuses before the freeze and names a new run and prefix", async () => {
  await using w = await world();
  await rehearse(w);
  const calls = await seedStoppedAfter(w, "installed");
  const refused = await assertRejects(() => cutOver(w), Error);
  assertStringIncludes(refused.message, "already installed its v3 copy");
  assertStringIncludes(refused.message, "a new --run, a new --to prefix");
  assertStringIncludes(refused.message, "--timeout");
  assertEquals(calls(), 1);
  assertEquals(await w.lockFree(), true);
  assertEquals((await w.repoConfig()).config?.prefix, "v2");
});

Deno.test("bucketCutOver: a retry of a run whose seed published but failed its check refuses before the freeze, without blaming the timeout", async () => {
  await using w = await world();
  await rehearse(w);
  const calls = await seedStoppedAfter(w, "published");
  const refused = await assertRejects(() => cutOver(w), Error);
  assertStringIncludes(refused.message, "published but its check failed");
  assertStringIncludes(refused.message, "a new --run and a new --to prefix");
  assertEquals(refused.message.includes("--timeout"), false);
  assertEquals(calls(), 1);
  assertEquals(await w.lockFree(), true);
});

Deno.test("bucketCutOver: a retry of a run whose seed stopped before it installed a copy seeds again", async () => {
  await using w = await world();
  await rehearse(w);
  const calls = await seedStoppedAfter(w, "chunks");
  await rehearse(w);
  const report = await cutOver(w);
  assertEquals(calls(), 2);
  assertEquals(report.movedTo, "s3://bucket-x/v3");
});
