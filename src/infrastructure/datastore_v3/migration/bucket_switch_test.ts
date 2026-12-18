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
import { MAX_RETAIN_TTL_MS } from "../../../domain/datastore/distributed_lock.ts";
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
import type { LeftInV3Summary } from "./left_in_v3.ts";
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
  /** the published v3 lineage, as a member would restore it */
  v3: {
    commits: number;
    /** held by a running v3 serve and not yet published */
    unpublished: number;
    restored: boolean;
    liveServes: string[];
    /** runs inside the restore, as a concurrent v3 writer would */
    during?: () => Promise<void>;
    /** what a revert's listing finds, and how often one was asked for */
    left?: { leftInV3: LeftInV3Summary } | { leftInV3Unlisted: string };
    listsAsked?: number;
  };
  /** a v3 writer: commits only while the prefix is open to ordinary use */
  tryCommit(): Promise<boolean>;
  setAside: number;
  record: {
    state: string;
    nonce: string;
    priorMarker: Uint8Array | null;
    bucket: BucketSwitchRecord;
  };
  deps: BucketSwitchDeps;
  v2Provider: DatastoreProvider;
  freeze(): Promise<BucketFreeze>;
  lockFile: string;
}

type RetainMode = "real" | "unsupported" | "lands_then_throws";

async function withWorld(
  fn: (world: World) => Promise<void>,
  options: { retain?: RetainMode } = {},
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-bucket-switch-" });
  const events: string[] = [];
  const v2Marker = memoryStore();
  v2Marker.records.set(
    DATASTORE_FORMAT_MARKER_KEY,
    new TextEncoder().encode(PRIOR),
  );
  const retain = options.retain ?? "real";
  const v2Provider = {
    createLock: (_path: string, lockOptions?: Record<string, unknown>) => {
      const lock = new FileLock(root, {
        ...lockOptions,
        sameHostPidCheck: false,
      });
      if (retain === "real") return lock;
      return new Proxy(lock, {
        get: (inner, name) => {
          if (name === "retain") {
            return retain === "unsupported" ? undefined : async (
              ttlMs: number,
            ) => {
              await inner.retain(ttlMs);
              throw new Error("timed out after the write");
            };
          }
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
  const world = {} as World;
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
      put: async (key: string, data: Uint8Array) => {
        events.push(`v3 put ${key}`);
        await world.hooks?.v3Put?.();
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
  const record = {
    state: "seeded",
    nonce: "",
    priorMarker: new TextEncoder().encode(PRIOR) as Uint8Array | null,
    bucket: { seed: { seedId: SEED_ID, cursor: 4 } } as BucketSwitchRecord,
  };
  const run: BucketRunAccess = {
    load: () => Promise.resolve(structuredClone(record)),
    save: async (update) => {
      events.push(
        `save ${update.state ?? ""} ${
          Object.keys(update.bucket ?? {}).join(",")
        }`
          .trim(),
      );
      await world.hooks?.save?.(update);
      if (update.state) record.state = update.state;
      Object.assign(record.bucket, update.bucket ?? {});
    },
  };
  Object.assign(world, {
    root,
    events,
    v2Marker,
    v3Remote,
    remote: { point: structuredClone(frozenPoint) },
    config: { datastore: "v2" },
    v3: { commits: 0, unpublished: 0, restored: true, liveServes: [] },
    tryCommit: async () => {
      const marker = JSON.parse(
        new TextDecoder().decode(
          (await v3Plane.get(DATASTORE_FORMAT_MARKER_KEY))!,
        ),
      );
      if (marker.seed !== undefined) return false;
      world.v3.commits++;
      return true;
    },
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
    inspectV3: async (cursor, options) => {
      if (options?.listLeftInV3 === true) {
        world.v3.listsAsked = (world.v3.listsAsked ?? 0) + 1;
      }
      const seen = {
        restored: world.v3.restored,
        // a restore that held nothing shows no commits, whatever exists
        commitsPast: world.v3.restored && cursor === 4 ? world.v3.commits : 0,
        liveServes: [...world.v3.liveServes],
        restoreMs: 12,
        ...(options?.listLeftInV3 === true ? world.v3.left ?? {} : {}),
      };
      await world.v3.during?.();
      return seen;
    },
    say: (line) => events.push(`say ${line}`),
    refuseOtherProcesses: () =>
      world.othersRunning
        ? Promise.reject(new Error("another swamp is running"))
        : Promise.resolve(),
  };
  try {
    await fn(world);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

interface World {
  othersRunning?: boolean;
  thief?: FileLock;
  hooks?: {
    save?: (update: {
      state?: string;
      bucket?: Partial<BucketSwitchRecord>;
    }) => Promise<void>;
    v3Put?: () => Promise<void>;
  };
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

function v2MarkerText(world: World) {
  return text(world.v2Marker.records.get(DATASTORE_FORMAT_MARKER_KEY));
}

function v2MarkerJson(world: World) {
  const bytes = v2MarkerText(world);
  return bytes === null ? undefined : JSON.parse(bytes);
}

function lateWrite(world: World) {
  world.remote.point = {
    ...frozenPoint,
    entries: [{ ...frozenPoint.entries[0], version: "v2" }],
  };
}

async function v2LockHeld(world: World): Promise<boolean> {
  const waiter = new FileLock(world.root, { lockKey: ".datastore.lock" });
  // one attempt with no deadline, so a stalled event loop never reads as a held lock
  if (!await waiter.tryAcquire()) return true;
  await waiter.release();
  return false;
}

/** v2 back exactly as frozen, the prefix seeded, the repository on v2, no lock left */
async function assertBackOnV2(world: World, label: string) {
  assertEquals(v2MarkerText(world), PRIOR, label);
  assertEquals((await v3Marker(world)).seed, SEED_ID, label);
  assertEquals(world.config.datastore, "v2", label);
  assertEquals(await v2LockHeld(world), false, label);
}

Deno.test("switchBucketRun: under the freeze it records each step's intent first, clears the seed, moves v2 with its lock kept for the run's nonce, then points the repository at v3 (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    const outcome = await switchBucketRun(freeze, world.deps);
    assertEquals(outcome.locks, [{ nonce: freeze.nonce, retained: true }]);
    assertEquals(world.events, [
      "save bucket_switching switch",
      `v3 put ${DATASTORE_FORMAT_MARKER_KEY}`,
      "save  markerState",
      "save  switch",
      "config v3",
      "save bucket_switched",
    ]);
    assertEquals((await v3Marker(world)).seed, undefined);
    const moved = v2MarkerJson(world);
    assertEquals(moved.movedTo, "s3://team-bucket/v3");
    assertEquals(moved.nonce, freeze.nonce);
    assertEquals(world.config.datastore, "v3");
    assertEquals(world.record.state, "bucket_switched");
    assert(world.record.bucket.switch?.retainedUntil !== undefined);
    const kept = JSON.parse(await Deno.readTextFile(world.lockFile));
    assertEquals(kept.ttlMs, MAX_RETAIN_TTL_MS);
    assert(await v2LockHeld(world));
  });
});

Deno.test("switchBucketRun: the lock nonces are recorded before the release, and intent before the seed clear (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    let atClear: BucketSwitchRecord["switch"];
    world.hooks = {
      v3Put: () => {
        atClear ??= structuredClone(world.record.bucket.switch);
        return Promise.resolve();
      },
    };
    await switchBucketRun(freeze, world.deps);
    assertEquals(atClear?.clearingSeed, true);
    assertEquals(atClear?.locks, [{ nonce: freeze.nonce, retained: false }]);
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
    assertEquals(await v2LockHeld(world), false);
  }, { retain: "unsupported" });
});

Deno.test("finishBucketRun: with no late write it records the finish and leaves the kept lock to lapse and the moved marker in place; a re-run is a no-op and revert refuses (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    assertEquals(await finishBucketRun(world.deps), {
      kind: "finished",
      cursor: 4,
    });
    assertEquals(world.record.state, "finished");
    assert(await v2LockHeld(world));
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

Deno.test("finishBucketRun: a late write reverts only when a fresh restore proves v3 holds nothing of its own; commits, a live serve or nothing restored refuse and reopen v3 as it was (swamp-club#5512)", async () => {
  for (
    const kind of ["commits", "serve", "unrestored", "none"] as const
  ) {
    await withWorld(async (world) => {
      const freeze = await world.freeze();
      await switchBucketRun(freeze, world.deps);
      lateWrite(world);
      if (kind === "commits") world.v3.commits = 2;
      if (kind === "serve") world.v3.liveServes = ["heartbeats/s1"];
      if (kind === "unrestored") world.v3.restored = false;
      if (kind === "none") {
        const outcome = await finishBucketRun(world.deps);
        assertEquals(outcome.kind, "reverted");
        assertEquals(world.record.state, "reverted");
        assertEquals(world.setAside, 1);
        assert(world.events.some((e) => e.includes("in 12ms")));
        await assertBackOnV2(world, kind);
        return;
      }
      await assertRejects(() => finishBucketRun(world.deps), LateWriteError);
      assertEquals(world.record.state, "bucket_switched", kind);
      assertEquals(v2MarkerJson(world).movedTo, "s3://team-bucket/v3", kind);
      assertEquals((await v3Marker(world)).seed, undefined, kind);
      assertEquals(world.config.datastore, "v3", kind);
      assert(await v2LockHeld(world), kind);
    });
  }
});

Deno.test("finishBucketRun: a v3 commit attempted while the restore is read is refused, since the seed went back first, so going back loses nothing (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    lateWrite(world);
    let committed: boolean | undefined;
    world.v3.during = async () => {
      committed = await world.tryCommit();
    };
    const outcome = await finishBucketRun(world.deps);
    assertEquals(committed, false);
    assertEquals(world.v3.commits, 0);
    assertEquals(outcome.kind, "reverted");
  });
});

Deno.test("revertSwitchedBucketRun: frees every recorded lock even when its retain landed and then threw, and puts v2, the seed and the config back (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    const outcome = await switchBucketRun(freeze, world.deps);
    assertEquals(outcome.locks[0].retained, false);
    // the retain landed: the lock outlives the process although reported lost
    assert(await v2LockHeld(world));
    await revertSwitchedBucketRun(world.deps);
    await assertBackOnV2(world, "lands_then_throws");
  }, { retain: "lands_then_throws" });
});

Deno.test("revertSwitchedBucketRun: in the seeded state it puts back the real prior v2 marker from the run record, never deletes it (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    // the process dies holding the freeze; its lock lapses with the process
    await freeze.release();
    world.v2Marker.records.set(
      DATASTORE_FORMAT_MARKER_KEY,
      new TextEncoder().encode(
        JSON.stringify({
          format: 2,
          minReaderFormat: 1000,
          migrating: { nonce: freeze.nonce },
        }),
      ),
    );
    await revertSwitchedBucketRun(world.deps);
    assertEquals(v2MarkerText(world), PRIOR);
    assertEquals(world.record.state, "reverted");
  });
});

Deno.test("revertSwitchedBucketRun: after a crash at any point of the switch, revert puts v2 back exactly and the prefix refuses ordinary opens again, whatever the flags said (swamp-club#5512)", async () => {
  // each run stops at a different step, as a killed process would
  for (let stop = 1; stop <= 6; stop++) {
    await withWorld(async (world) => {
      const freeze = await world.freeze();
      let steps = 0;
      const step = () => {
        if (++steps === stop) throw new Error(`killed at step ${stop}`);
        return Promise.resolve();
      };
      world.hooks = { save: step, v3Put: step };
      await switchBucketRun(freeze, world.deps).catch(() => {});
      world.hooks = undefined;
      // the dead process's freeze lock lapses; its retained lock does not
      await freeze.release().catch(() => {});
      if (world.record.state !== "bucket_switched") {
        await revertSwitchedBucketRun(world.deps);
        await assertBackOnV2(world, `stop ${stop}`);
      }
    });
  }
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

type When =
  | "none"
  | "before_switch"
  | "during_switch"
  | "after_switch";

Deno.test("switch then finish, property: whatever late write lands and whenever, whatever v3 holds or does while finish looks, and wherever the switch dies, no late write is finished over, no v3 commit is dropped, and a revert puts v2 back exactly (swamp-club#5512)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<When>(
        "none",
        "before_switch",
        "during_switch",
        "after_switch",
      ),
      fc.constantFrom<LateKind>(
        "commit",
        "upload",
        "delete",
        "control",
        "root",
      ),
      fc.record({
        commits: fc.nat({ max: 2 }),
        restored: fc.boolean(),
        serve: fc.boolean(),
        commitWhileLooking: fc.boolean(),
      }),
      fc.option(fc.integer({ min: 1, max: 6 }), { nil: undefined }),
      fc.constantFrom<RetainMode>("real", "lands_then_throws"),
      async (when, kind, v3, crashAt, retain) => {
        await withWorld(async (world) => {
          world.v3.commits = v3.commits;
          world.v3.restored = v3.restored;
          world.v3.liveServes = v3.serve ? ["heartbeats/s1"] : [];
          world.v3.unpublished = v3.serve ? 1 : 0;
          if (v3.commitWhileLooking) {
            world.v3.during = async () => {
              await world.tryCommit();
            };
          }
          const freeze = await world.freeze();
          if (when === "before_switch") world.remote.point = lateWriteOf(kind);
          let steps = 0;
          world.hooks = {
            v3Put: () => {
              // the window between the check and the moved marker
              if (when === "during_switch") {
                world.remote.point = lateWriteOf(kind);
              }
              if (crashAt !== undefined && ++steps === crashAt) {
                throw new Error("killed");
              }
              return Promise.resolve();
            },
            save: () => {
              if (crashAt !== undefined && ++steps === crashAt) {
                throw new Error("killed");
              }
              return Promise.resolve();
            },
          };
          await switchBucketRun(freeze, world.deps).catch(() => {});
          world.hooks = undefined;
          await freeze.release().catch(() => {});
          if (world.record.state !== "bucket_switched") {
            // a live v3 serve refuses the revert until it stops
            const refused = await revertSwitchedBucketRun(world.deps, {
              discardV3Commits: true,
            }).then(
              () => false,
              (error) => {
                assert(String(error).includes("v3 serve is running"));
                return true;
              },
            );
            if (refused) {
              assert(world.v3.liveServes.length > 0);
              world.v3.liveServes = [];
              await revertSwitchedBucketRun(world.deps, {
                discardV3Commits: true,
              });
            }
            await assertBackOnV2(world, `${when} ${kind} stop ${crashAt}`);
            return;
          }
          if (when === "after_switch") world.remote.point = lateWriteOf(kind);
          const commitsBefore = world.v3.commits;
          const finished = await finishBucketRun(world.deps).catch((error) => {
            assert(error instanceof LateWriteError);
            return undefined;
          });
          const late = when !== "none";
          if (!late) {
            assertEquals(finished?.kind, "finished");
            return;
          }
          // never finished over a late write
          assert(finished?.kind !== "finished");
          if (finished?.kind === "reverted") {
            // nothing v3 held, published or not, or tried to write while
            // finish looked, was dropped
            assertEquals(world.v3.commits + world.v3.unpublished, 0);
            assertEquals(commitsBefore, 0);
            await assertBackOnV2(world, `${when} ${kind}`);
          } else {
            assertEquals(world.record.state, "bucket_switched");
            assertEquals(v2MarkerJson(world).movedTo, "s3://team-bucket/v3");
            assertEquals((await v3Marker(world)).seed, undefined);
          }
        }, { retain });
      },
    ),
    { numRuns: 500 },
  );
});

Deno.test("finishBucketRun: with another swamp process running, a late write refuses before the seed goes back, and a restore that throws reopens v3 (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    lateWrite(world);
    world.othersRunning = true;
    const puts = world.events.length;
    await assertRejects(
      () => finishBucketRun(world.deps),
      Error,
      "another swamp is running",
    );
    assertEquals(
      world.events.slice(puts).filter((e) => e.startsWith("v3 put")),
      [],
    );
    assertEquals((await v3Marker(world)).seed, undefined);
    assertEquals(world.record.state, "bucket_switched");

    world.othersRunning = false;
    world.deps = {
      ...world.deps,
      inspectV3: () => Promise.reject(new Error("restore failed")),
    };
    await assertRejects(
      () => finishBucketRun(world.deps),
      Error,
      "restore failed",
    );
    assertEquals((await v3Marker(world)).seed, undefined);
    assertEquals(world.record.bucket.finishReverting, undefined);
    assertEquals(world.record.state, "bucket_switched");
    assertEquals(world.config.datastore, "v3");
  });
});

Deno.test("finishBucketRun: a v2 re-read that fails refuses and changes nothing, never reverting a migration nothing wrote to (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    world.remote.point = new Error("token expired");
    const puts = world.events.length;
    await assertRejects(
      () => finishBucketRun(world.deps),
      Error,
      "could not be read again",
    );
    assertEquals(world.record.state, "bucket_switched");
    assertEquals(world.record.bucket.lateWrites, undefined);
    assertEquals(
      world.events.slice(puts).filter((e) => e.startsWith("v3 put")),
      [],
    );
    assertEquals(world.config.datastore, "v3");
  });
});

Deno.test("revertSwitchedBucketRun: after a switch it refuses while a v3 serve runs, reopening v3, refuses to leave v3's own commits behind unless discarded, and then reports them (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    world.v3.liveServes = ["heartbeats/s1"];
    await assertRejects(
      () => revertSwitchedBucketRun(world.deps),
      Error,
      "v3 serve is running",
    );
    assertEquals((await v3Marker(world)).seed, undefined);
    assertEquals(world.config.datastore, "v3");
    assertEquals(world.record.state, "bucket_switched");

    world.v3.liveServes = [];
    world.v3.commits = 3;
    await assertRejects(
      () => revertSwitchedBucketRun(world.deps),
      Error,
      "v3 holds 3 commit(s) of its own",
    );
    assertEquals((await v3Marker(world)).seed, undefined);
    assertEquals(world.config.datastore, "v3");
    const outcome = await revertSwitchedBucketRun(world.deps, {
      discardV3Commits: true,
    });
    assertEquals(outcome, { switched: true, commitsAfterSwitch: 3 });
    await assertBackOnV2(world, "reverted");
  });
});

Deno.test("revertSwitchedBucketRun: a revert asks for the list of what stays in v3, names its file when it refuses, and reports it when the commits are discarded; finish never asks", async () => {
  const left: LeftInV3Summary = {
    file: "/repo/.swamp/migrate-v3/main/left-in-v3.json",
    commits: 3,
    folded: 0,
    controlPlaneKeys: 1,
    firstCommits: [],
    firstControlPlaneKeys: ["_control/schedule-pauses/a"],
  };
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    world.v3.commits = 3;
    world.v3.left = { leftInV3: left };
    await assertRejects(
      () => revertSwitchedBucketRun(world.deps),
      Error,
      `(listed in ${left.file})`,
    );
    const outcome = await revertSwitchedBucketRun(world.deps, {
      discardV3Commits: true,
    });
    assertEquals(outcome, {
      switched: true,
      commitsAfterSwitch: 3,
      leftInV3: left,
    });
    assertEquals(world.v3.listsAsked, 2);
  });
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    world.v3.commits = 2;
    world.v3.left = { leftInV3Unlisted: "the copy would not open" };
    const outcome = await revertSwitchedBucketRun(world.deps, {
      discardV3Commits: true,
    });
    assertEquals(outcome.leftInV3Unlisted, "the copy would not open");
    await assertBackOnV2(world, "reverted");
  });
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    await finishBucketRun(world.deps);
    assertEquals(world.v3.listsAsked, undefined);
  });
});

Deno.test("revertSwitchedBucketRun: when the published v3 cannot be restored, revert refuses unless v3's commits are discarded, and then says they went uncounted (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    await switchBucketRun(freeze, world.deps);
    world.v3.restored = false;
    await assertRejects(
      () => revertSwitchedBucketRun(world.deps),
      Error,
      "could not be counted",
    );
    assertEquals(world.config.datastore, "v3");
    const outcome = await revertSwitchedBucketRun(world.deps, {
      discardV3Commits: true,
    });
    assertEquals(outcome, { switched: true, commitsUncounted: true });
    await assertBackOnV2(world, "uncounted");
  });
});

Deno.test("switchBucketRun: a lock lost between the last check and the moved marker refuses the switch, rather than completing unlocked (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    world.hooks = {
      save: async (update) => {
        if (update.bucket?.markerState === "moved") {
          // another holder takes the lock in the gap
          const thief = new FileLock(world.root, {
            lockKey: ".datastore.lock",
            maxWaitMs: 1_000,
            retryIntervalMs: 20,
          });
          await thief.forceRelease(freeze.nonce);
          await thief.acquire();
          world.thief = thief;
        }
      },
    };
    await assertRejects(
      () => switchBucketRun(freeze, world.deps),
      Error,
      "was lost before the moved marker",
    );
    assertEquals(world.config.datastore, "v2");
    assertEquals(world.record.state, "bucket_switching");
    await world.thief?.release();
  });
});

Deno.test("revertSwitchedBucketRun: after a crash between the config switch and its record, a live v3 serve refuses and v3 is reopened, so the checkout still opens it (swamp-club#5512)", async () => {
  await withWorld(async (world) => {
    const freeze = await world.freeze();
    world.hooks = {
      save: (update) =>
        update.state === "bucket_switched"
          ? Promise.reject(new Error("killed"))
          : Promise.resolve(),
    };
    await assertRejects(
      () => switchBucketRun(freeze, world.deps),
      Error,
      "killed",
    );
    world.hooks = undefined;
    assertEquals(world.config.datastore, "v3");
    assertEquals(world.record.state, "bucket_switching");
    world.v3.liveServes = ["heartbeats/s1"];
    await assertRejects(
      () => revertSwitchedBucketRun(world.deps),
      Error,
      "v3 serve is running",
    );
    assertEquals((await v3Marker(world)).seed, undefined);
  });
});
