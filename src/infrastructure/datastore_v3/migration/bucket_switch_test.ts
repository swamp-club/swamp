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
import { join } from "@std/path";
import fc from "fast-check";
import { createInMemoryRemote } from "@swamp-club/swamp-testing";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import {
  LockTimeoutError,
  MAX_RETAIN_TTL_MS,
} from "../../../domain/datastore/distributed_lock.ts";
import { DATASTORE_FORMAT_MARKER_KEY } from "../../../domain/datastore/datastore_format.ts";
import { FileLock } from "../../persistence/file_lock.ts";
import { initializeV3BucketDatastore } from "../v3_bucket_setup.ts";
import {
  type BucketFreeze,
  type FreezeControlPlane,
  holdBucketFreeze,
} from "./bucket_freeze.ts";
import {
  type BucketRunAccess,
  type BucketSwitchDeps,
  type BucketSwitchRecord,
  finishBucketRun,
  LateWriteError,
  revertSwitchedBucketRun,
  switchBucketRun,
} from "./bucket_switch.ts";
import type { V2BucketFreezePoint } from "./v2_bucket_reader.ts";

const SEED_ID = "run-0001";
const V3_TYPE = "@test/bucket";
const PRIOR = '{"format":2,"writtenBy":"swamp 1.0"}';

function memoryStore(): FreezeControlPlane & {
  records: Map<string, Uint8Array>;
} {
  const records = new Map<string, Uint8Array>();
  return {
    records,
    get: (key) => Promise.resolve(records.get(key) ?? null),
    put: (key, data) => {
      records.set(key, data);
      return Promise.resolve();
    },
    delete: (key) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
  };
}

const frozenPoint: V2BucketFreezePoint = {
  mode: "authoritative",
  fingerprint: "seq-7",
  entries: [{
    relPath: "data/m/1/raw",
    objectKey: "data/m/1/raw",
    size: 3,
    version: "v1",
  }],
  controlPlane: {},
  indexVersions: { "index/meta": "i1" },
};

interface World {
  root: string;
  events: string[];
  v2Marker: ReturnType<typeof memoryStore>;
  v3Remote: ReturnType<typeof createInMemoryRemote>;
  /** what a fresh read of v2 returns: change it to make a late write */
  remote: { point: V2BucketFreezePoint | Error };
  config: { datastore: string };
  v3Commits: number;
  setAside: number;
  record: { state: string; nonce: string; bucket: BucketSwitchRecord };
  deps: BucketSwitchDeps;
  v2Provider: DatastoreProvider;
  freeze(): Promise<BucketFreeze>;
  lockFile: string;
}

async function withWorld(
  fn: (world: World) => Promise<void>,
  options: { retain?: "unsupported" } = {},
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-bucket-switch-" });
  const events: string[] = [];
  const v2Marker = memoryStore();
  v2Marker.records.set(
    DATASTORE_FORMAT_MARKER_KEY,
    new TextEncoder().encode(PRIOR),
  );
  const v2Provider = {
    createLock: (_path: string, lockOptions?: Record<string, unknown>) => {
      const lock = new FileLock(root, {
        ...lockOptions,
        sameHostPidCheck: false,
      });
      if (options.retain !== "unsupported") return lock;
      return new Proxy(lock, {
        get: (inner, name) => {
          if (name === "retain") return undefined;
          const value = Reflect.get(inner, name, inner);
          return typeof value === "function" ? value.bind(inner) : value;
        },
      });
    },
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => v2Marker,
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
  const v3Remote = createInMemoryRemote({ controlPlane: true, storage: true });
  const v3Plane = v3Remote.datastoreControlPlaneStore!();
  const v3Provider = {
    createLock: () => {
      throw new Error("unused");
    },
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => ({
      ...v3Plane,
      get: v3Plane.get.bind(v3Plane),
      list: v3Plane.list.bind(v3Plane),
      delete: v3Plane.delete.bind(v3Plane),
      put: (key: string, data: Uint8Array) => {
        events.push(`v3 put ${key}`);
        return v3Plane.put(key, data);
      },
    }),
    storage: () => v3Remote.storage!(),
    replicaTarget: () => ({ type: "s3", bucket: "team-bucket", prefix: "v3" }),
  } as unknown as DatastoreProvider;
  await initializeV3BucketDatastore(v3Provider, V3_TYPE, "test", {
    seed: SEED_ID,
  });
  events.length = 0;
  const world = {} as World;
  const record = {
    state: "seeded",
    nonce: "",
    bucket: { seed: { seedId: SEED_ID, cursor: 4 } } as BucketSwitchRecord,
  };
  const run: BucketRunAccess = {
    load: () => Promise.resolve(structuredClone(record)),
    save: (update) => {
      events.push(
        `save ${update.state ?? ""} ${
          Object.keys(update.bucket ?? {}).join(",")
        }`
          .trim(),
      );
      if (update.state) record.state = update.state;
      Object.assign(record.bucket, update.bucket ?? {});
      return Promise.resolve();
    },
  };
  Object.assign(world, {
    root,
    events,
    v2Marker,
    v3Remote,
    remote: { point: structuredClone(frozenPoint) },
    config: { datastore: "v2" },
    v3Commits: 0,
    setAside: 0,
    record,
    v2Provider,
    lockFile: join(root, ".datastore.lock"),
    freeze: async () => {
      const freeze = await holdBucketFreeze({
        provider: v2Provider,
        datastorePath: root,
        markerStore: v2Marker,
        heartbeatStores: [v2Marker],
        modelLockKeys: [],
        datastoreType: "@swamp/s3-datastore",
        extension: { version: "2026.12.08.1" },
        writtenBy: "test",
        host: "h",
        scanProcesses: () => Promise.resolve([]),
      });
      record.nonce = freeze.nonce;
      return freeze;
    },
  });
  world.deps = {
    run,
    v2: { provider: v2Provider, datastorePath: root, markerStore: v2Marker },
    v3: { provider: v3Provider, datastoreType: V3_TYPE },
    frozen: frozenPoint,
    readNow: () =>
      world.remote.point instanceof Error
        ? Promise.reject(world.remote.point)
        : Promise.resolve(structuredClone(world.remote.point)),
    currentConfig: () => Promise.resolve(world.config.datastore),
    switchConfig: () => {
      events.push("config v3");
      world.config.datastore = "v3";
      return Promise.resolve();
    },
    restoreConfig: (previous) => {
      events.push("config restored");
      world.config.datastore = previous as string;
      return Promise.resolve();
    },
    setAsideV3Copy: () => {
      world.setAside++;
      return Promise.resolve();
    },
    v3CommitsPast: () =>
      Promise.resolve({ count: world.v3Commits, restoreMs: 12 }),
    say: (line) => events.push(`say ${line}`),
  };
  try {
    await fn(world);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

const text = (bytes: Uint8Array | null | undefined) =>
  bytes == null ? null : new TextDecoder().decode(bytes);

async function v3Marker(world: World) {
  return JSON.parse(
    text(
      await world.v3Remote.datastoreControlPlaneStore!().get(
        DATASTORE_FORMAT_MARKER_KEY,
      ),
    )!,
  );
}

function v2MarkerJson(world: World) {
  const bytes = world.v2Marker.records.get(DATASTORE_FORMAT_MARKER_KEY);
  return bytes === undefined ? undefined : JSON.parse(text(bytes)!);
}

function lateWrite(world: World) {
  world.remote.point = {
    ...frozenPoint,
    entries: [{ ...frozenPoint.entries[0], version: "v2" }],
  };
}

async function waiterTimesOut(world: World): Promise<boolean> {
  const waiter = new FileLock(world.root, {
    lockKey: ".datastore.lock",
    maxWaitMs: 200,
    retryIntervalMs: 20,
  });
  try {
    await waiter.acquire();
    await waiter.release();
    return false;
  } catch (error) {
    if (error instanceof LockTimeoutError) return true;
    throw error;
  }
}

Deno.test("switchBucketRun: under the freeze it clears the seed, moves v2 with its lock kept for the run's nonce, then points the repository at v3, recording each step first (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    const outcome = await switchBucketRun(freeze, world.deps);
    assertEquals(outcome.locks, [{ nonce: freeze.nonce, retained: true }]);
    assertEquals(world.events, [
      "save bucket_switching switch",
      `v3 put ${DATASTORE_FORMAT_MARKER_KEY}`,
      "save  switch",
      "save  markerState",
      "save  switch",
      "config v3",
      "save  switch",
      "save bucket_switched",
    ]);
    assertEquals((await v3Marker(world)).seed, undefined);
    const moved = v2MarkerJson(world);
    assertEquals(moved.movedTo, "s3://team-bucket/v3");
    assertEquals(moved.nonce, freeze.nonce);
    assertEquals(world.config.datastore, "v3");
    assertEquals(world.record.state, "bucket_switched");
    assertEquals(world.record.bucket.switch?.priorMarker, PRIOR);
    assertEquals(world.record.bucket.switch?.seedCleared, true);
    assert(world.record.bucket.switch?.retainedUntil !== undefined);
    const kept = JSON.parse(await Deno.readTextFile(world.lockFile));
    assertEquals(kept.ttlMs, MAX_RETAIN_TTL_MS);
    assert(await waiterTimesOut(world));
  });
});

Deno.test("switchBucketRun: a late write, or a re-read that fails, refuses with v2 still migrating, the seed kept and nothing switched (swamp-club#5512)", async () => {
  for (const kind of ["write", "unreadable"] as const) {
    await withWorld(async (world) => {
      const freeze = await world.freeze();
      if (kind === "write") lateWrite(world);
      else world.remote.point = new Error("network down");
      const error = await assertRejects(
        () => switchBucketRun(freeze, world.deps),
        LateWriteError,
      );
      assert(error.changes.length > 0, kind);
      assertEquals(world.record.state, "seeded");
      assertEquals(world.record.bucket.lateWrites, error.changes);
      assertEquals((await v3Marker(world)).seed, SEED_ID);
      assert(v2MarkerJson(world).migrating !== undefined, kind);
      assertEquals(world.config.datastore, "v2");
      await freeze.release();
    });
  }
});

Deno.test("switchBucketRun: a lock that cannot be kept says loudly that v2 is no longer locked against old binaries, records it, and still switches (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    const outcome = await switchBucketRun(freeze, world.deps);
    assertEquals(outcome.locks[0].retained, false);
    const warning = world.events.find((e) => e.startsWith("say WARNING"));
    assert(warning?.includes("no longer locked"), warning);
    assert(warning?.includes("finish this migration promptly"), warning);
    assertEquals(world.record.bucket.switch?.retainedUntil, undefined);
    assertEquals(world.record.bucket.switch?.locks?.[0].retained, false);
    assertEquals(world.record.state, "bucket_switched");
    assertEquals(await waiterTimesOut(world), false);
  }, { retain: "unsupported" });
});

Deno.test("finishBucketRun: with no late write it records the finish, frees the kept lock, and keeps the moved marker; a re-run after a crash between the two only frees (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    // the process dies after recording the finish, before releasing
    const crashing: BucketSwitchDeps = {
      ...world.deps,
      v2: {
        ...world.deps.v2,
        provider: {
          ...world.v2Provider,
          createLock: () => ({
            forceRelease: () => Promise.reject(new Error("killed")),
          }),
        } as unknown as DatastoreProvider,
      },
    };
    await assertRejects(() => finishBucketRun(crashing), Error, "killed");
    assertEquals(world.record.state, "finished");
    assert(await waiterTimesOut(world));
    assertEquals(await finishBucketRun(world.deps), {
      kind: "finished",
      cursor: 4,
    });
    assertEquals(await waiterTimesOut(world), false);
    assertEquals(v2MarkerJson(world).movedTo, "s3://team-bucket/v3");
    assertEquals(await finishBucketRun(world.deps), {
      kind: "finished",
      cursor: 4,
    });
    await assertRejects(
      () => revertSwitchedBucketRun(world.deps),
      Error,
      "cannot be reverted",
    );
  });
});

Deno.test("finishBucketRun: a late write with no v3 commits past the switch reverts v2 exactly, puts the seed back and frees the lock; with v3 commits it refuses and changes nothing (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    lateWrite(world);
    world.v3Commits = 2;
    const refused = await assertRejects(
      () => finishBucketRun(world.deps),
      LateWriteError,
    );
    assert(refused.message.includes("2 commit(s) of its own past 4"));
    assertEquals(world.record.state, "bucket_switched");
    assertEquals(v2MarkerJson(world).movedTo, "s3://team-bucket/v3");
    assertEquals((await v3Marker(world)).seed, undefined);
    assertEquals(world.config.datastore, "v3");
    assert(world.events.some((e) => e.includes("in 12ms")));

    world.v3Commits = 0;
    const outcome = await finishBucketRun(world.deps);
    assertEquals(outcome.kind, "reverted");
    assertEquals(world.record.state, "reverted");
    assertEquals(
      text(world.v2Marker.records.get(DATASTORE_FORMAT_MARKER_KEY)),
      PRIOR,
    );
    assertEquals((await v3Marker(world)).seed, SEED_ID);
    assertEquals(world.config.datastore, "v2");
    assertEquals(world.setAside, 1);
    assertEquals(await waiterTimesOut(world), false);
  });
});

Deno.test("revertSwitchedBucketRun: after a switch, or one stopped after the seed was cleared, v2 goes back exactly and the prefix refuses ordinary opens again (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    await revertSwitchedBucketRun(world.deps);
    assertEquals(
      text(world.v2Marker.records.get(DATASTORE_FORMAT_MARKER_KEY)),
      PRIOR,
    );
    assertEquals((await v3Marker(world)).seed, SEED_ID);
    assertEquals(world.config.datastore, "v2");
    assertEquals(world.record.state, "reverted");
    assertEquals(await waiterTimesOut(world), false);
  });
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    // the switch stops after clearing the seed, before the moved marker
    const stopping: BucketSwitchDeps = {
      ...world.deps,
      run: {
        load: world.deps.run.load,
        save: async (update) => {
          if (update.bucket?.markerState === "moved") {
            throw new Error("killed");
          }
          await world.deps.run.save(update);
        },
      },
    };
    await assertRejects(
      () => switchBucketRun(freeze, stopping),
      Error,
      "killed",
    );
    await freeze.release();
    assertEquals((await v3Marker(world)).seed, undefined);
    await revertSwitchedBucketRun(world.deps);
    assertEquals((await v3Marker(world)).seed, SEED_ID);
    assertEquals(
      text(world.v2Marker.records.get(DATASTORE_FORMAT_MARKER_KEY)),
      PRIOR,
    );
    assertEquals(world.config.datastore, "v2");
  });
});

type LateKind = "commit" | "upload" | "delete" | "control" | "root";

function lateWriteOf(kind: LateKind): V2BucketFreezePoint {
  switch (kind) {
    case "commit":
      return {
        ...frozenPoint,
        fingerprint: "seq-8",
        entries: [...frozenPoint.entries, {
          relPath: "data/m/2/raw",
          objectKey: "data/m/2/raw",
          size: 1,
          version: "n",
        }],
      };
    case "upload":
      return {
        ...frozenPoint,
        entries: [{ ...frozenPoint.entries[0], version: "v9" }],
      };
    case "delete":
      return {
        ...frozenPoint,
        entries: [{ ...frozenPoint.entries[0], version: undefined }],
      };
    case "control":
      return {
        ...frozenPoint,
        controlPlane: { "schedules/x": { sha256: "s", version: "c" } },
      };
    case "root":
      return {
        ...frozenPoint,
        rootControlPlane: { "_control/x": { sha256: "s", version: "r" } },
      };
  }
}

Deno.test("switch then finish, property: whatever late write lands, and whenever, no run finishes over it, and v2 ends either moved with v3 holding its commits or back exactly as frozen (swamp-club#5512)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<"none" | "before_switch" | "after_switch">(
        "none",
        "before_switch",
        "after_switch",
      ),
      fc.constantFrom<LateKind>(
        "commit",
        "upload",
        "delete",
        "control",
        "root",
      ),
      fc.nat({ max: 3 }),
      async (when, kind, v3Commits) => {
        await withWorld(async (world) => {
          world.v3Commits = v3Commits;
          const freeze = await world.freeze();
          if (when === "before_switch") world.remote.point = lateWriteOf(kind);
          const switched = await switchBucketRun(freeze, world.deps).then(
            () => true,
            async (error) => {
              assert(error instanceof LateWriteError);
              await freeze.release();
              return false;
            },
          );
          if (when === "before_switch") {
            assertEquals(switched, false);
            assertEquals(world.record.state, "seeded");
            assertEquals((await v3Marker(world)).seed, SEED_ID);
            assertEquals(
              text(world.v2Marker.records.get(DATASTORE_FORMAT_MARKER_KEY)),
              PRIOR,
            );
            return;
          }
          assertEquals(switched, true);
          if (when === "after_switch") world.remote.point = lateWriteOf(kind);
          const finished = await finishBucketRun(world.deps).catch((error) => {
            assert(error instanceof LateWriteError);
            return undefined;
          });
          if (when === "none") {
            assertEquals(finished?.kind, "finished");
            assertEquals(v2MarkerJson(world).movedTo, "s3://team-bucket/v3");
            assertEquals(await waiterTimesOut(world), false);
          } else if (v3Commits === 0) {
            assertEquals(finished?.kind, "reverted");
            assertEquals(
              text(world.v2Marker.records.get(DATASTORE_FORMAT_MARKER_KEY)),
              PRIOR,
            );
            assertEquals((await v3Marker(world)).seed, SEED_ID);
            assertEquals(world.config.datastore, "v2");
            assertEquals(await waiterTimesOut(world), false);
          } else {
            assertEquals(finished, undefined);
            assertEquals(world.record.state, "bucket_switched");
            assertEquals(v2MarkerJson(world).movedTo, "s3://team-bucket/v3");
            assertEquals(world.config.datastore, "v3");
            assert(await waiterTimesOut(world));
            await revertSwitchedBucketRun(world.deps);
          }
        });
      },
    ),
    { numRuns: 30 },
  );
});
