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
import { waitFor } from "@swamp-club/swamp-testing";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import { LockTimeoutError } from "../../../domain/datastore/distributed_lock.ts";
import { FileLock } from "../../persistence/file_lock.ts";
import { datastoreKindAdapter } from "../../../domain/extensions/datastore_kind_adapter.ts";
import { datastoreTypeRegistry } from "../../../domain/datastore/datastore_type_registry.ts";
import {
  BUCKET_FREEZE_TTL_MS,
  type BucketFreezeDeps,
  clearMigrationMarker,
  CLOCK_SKEW_MARGIN_MS,
  type FreezeControlPlane,
  FreezeReleaseError,
  holdBucketFreeze,
  MIGRATING_MIN_READER_FORMAT,
  serveHeartbeatFresh,
} from "./bucket_freeze.ts";
import {
  DEFAULT_STALE_TTL_MS as SERVE_DEFAULT_STALE_TTL_MS,
  InstanceHeartbeatService,
} from "../../../serve/instance_heartbeat.ts";
import { FreezeRefusedError } from "./v2_freeze.ts";

const MARKER = "datastore-format";

/** an in-memory control plane, as a bucket's `_control/` holds its records */
function memoryStore(): FreezeControlPlane & {
  records: Map<string, Uint8Array>;
  failing?: boolean;
} {
  const records = new Map<string, Uint8Array>();
  const store = {
    records,
    failing: false,
    get: (key: string) =>
      store.failing
        ? Promise.reject(new Error("access denied"))
        : Promise.resolve(records.get(key) ?? null),
    put: (key: string, data: Uint8Array) => {
      records.set(key, data);
      return Promise.resolve();
    },
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      store.failing
        ? Promise.reject(new Error("access denied"))
        : Promise.resolve(
          [...records.keys()].filter((k) => k.startsWith(prefix)),
        ),
  };
  return store;
}

/** a bucket provider whose locks are core's FileLock in a directory, as the reference lock */
function providerAt(root: string): DatastoreProvider {
  return {
    createLock: (_path: string, options?: Record<string, unknown>) =>
      new FileLock(root, { ...options, sameHostPidCheck: false }),
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => {
      throw new Error("unused");
    },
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
}

async function withBucket(
  fn: (
    deps: BucketFreezeDeps & {
      markerStore: ReturnType<typeof memoryStore>;
      root: string;
    },
  ) => Promise<void>,
  overrides: Partial<BucketFreezeDeps> = {},
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-bucket-freeze-" });
  const markerStore = memoryStore();
  try {
    await fn(
      {
        provider: providerAt(root),
        datastorePath: root,
        markerStore,
        heartbeatStores: [markerStore],
        modelLockKeys: [],
        datastoreType: "@swamp/s3-datastore",
        extension: { name: "@swamp/s3-datastore", version: "2026.10.16.5" },
        writtenBy: "test",
        host: "test-host",
        scanProcesses: () => Promise.resolve([]),
        ...overrides,
        root,
      } as BucketFreezeDeps & {
        markerStore: ReturnType<typeof memoryStore>;
        root: string;
      },
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

const lockFile = (root: string) => join(root, ".datastore.lock");
const exists = (path: string) => Deno.stat(path).then(() => true, () => false);
const json = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : JSON.parse(new TextDecoder().decode(bytes));

function heartbeat(at: number, extra: Record<string, unknown> = {}) {
  return new TextEncoder().encode(JSON.stringify({
    instanceId: "serve-1",
    hostname: "r8",
    pid: 1,
    startedAt: new Date(at).toISOString(),
    heartbeatAt: new Date(at).toISOString(),
    ...extra,
  }));
}

Deno.test("holdBucketFreeze: holds the v2 global lock with a long TTL in its body and writes a migration marker carrying the lock's nonce, which release restores exactly (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const prior = new TextEncoder().encode('{"format":2}');
    deps.markerStore.records.set(MARKER, prior);
    let recorded: string | undefined;
    const freeze = await holdBucketFreeze({
      ...deps,
      onNonce: (nonce) => {
        recorded = nonce;
        // the marker is not written until the caller has the nonce
        assertEquals(deps.markerStore.records.get(MARKER), prior);
        return Promise.resolve();
      },
    });
    const body = JSON.parse(await Deno.readTextFile(lockFile(deps.root)));
    assertEquals(body.ttlMs, BUCKET_FREEZE_TTL_MS);
    assertEquals(body.nonce, freeze.nonce);
    assertEquals(recorded, freeze.nonce);
    const marker = json(deps.markerStore.records.get(MARKER));
    assertEquals(marker.minReaderFormat, MIGRATING_MIN_READER_FORMAT);
    assertEquals(marker.migrating.nonce, freeze.nonce);
    assertEquals(marker.migrating.host, "test-host");
    assertEquals(freeze.coversRootControl, false);
    await freeze.assertHeld("the seed");
    await freeze.release();
    assertEquals(deps.markerStore.records.get(MARKER), prior);
    assertEquals(await exists(lockFile(deps.root)), false);
  });
});

Deno.test("BucketFreeze.release: with moved, swaps the migration marker for the moved marker before the lock goes (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const freeze = await holdBucketFreeze(deps);
    await freeze.release({ marker: "moved", movedTo: "s3://new/prefix" });
    const marker = json(deps.markerStore.records.get(MARKER));
    assertEquals(marker.movedTo, "s3://new/prefix");
    assertEquals(marker.nonce, freeze.nonce);
    assertEquals(marker.minReaderFormat, MIGRATING_MIN_READER_FORMAT);
    assertEquals(await exists(lockFile(deps.root)), false);
    // revert clears it by the run's nonce, never another run's
    assertEquals(
      await clearMigrationMarker(deps.markerStore, "another"),
      false,
    );
    assertEquals(
      await clearMigrationMarker(deps.markerStore, freeze.nonce),
      true,
    );
    assertEquals(deps.markerStore.records.has(MARKER), false);
  });
});

Deno.test("holdBucketFreeze: while frozen, a v2 writer waiting for the global lock times out and writes nothing (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    await using freeze = await holdBucketFreeze(deps);
    const writer = new FileLock(deps.root, {
      lockKey: ".datastore.lock",
      maxWaitMs: 300,
      retryIntervalMs: 50,
    });
    await assertRejects(() => writer.acquire(), LockTimeoutError);
    await freeze.assertHeld("the switch");
  });
});

Deno.test("BucketFreeze.assertHeld: a lock another holder took is refused at the next step and aborts the signal, and release leaves the new holder's lock alone (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const freeze = await holdBucketFreeze(deps);
    const thief = new FileLock(deps.root, {
      lockKey: ".datastore.lock",
      maxWaitMs: 1_000,
      retryIntervalMs: 20,
    });
    assert(await thief.forceRelease(freeze.nonce));
    await thief.acquire();
    try {
      await assertRejects(
        () => freeze.assertHeld("the switch"),
        FreezeRefusedError,
        "no longer held",
      );
      assert(freeze.signal.aborted);
      await freeze.release();
      assert(await exists(lockFile(deps.root)), "the thief's lock stays");
    } finally {
      await thief.release();
    }
  });
});

Deno.test("holdBucketFreeze: a running v2 serve refuses before any lock; a stale or stopped one does not; an unreadable heartbeat store refuses (swamp-club#5506)", async () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  await withBucket(async (deps) => {
    deps.markerStore.records.set("heartbeats/serve-1", heartbeat(now - 10_000));
    await assertRejects(
      () => holdBucketFreeze({ ...deps, now: () => now }),
      FreezeRefusedError,
      "v2 serve is running",
    );
    assertEquals(await exists(lockFile(deps.root)), false);
    assertEquals(deps.markerStore.records.has(MARKER), false);
    deps.markerStore.records.set(
      "heartbeats/serve-1",
      // stale by serve's rule and past the clock-skew margin
      heartbeat(now - 90_000 - CLOCK_SKEW_MARGIN_MS - 1_000),
    );
    deps.markerStore.records.set(
      "heartbeats/serve-2",
      heartbeat(now, { stoppedAt: new Date(now).toISOString() }),
    );
    const freeze = await holdBucketFreeze({ ...deps, now: () => now });
    await freeze.release();
    deps.markerStore.failing = true;
    await assertRejects(
      () => holdBucketFreeze({ ...deps, now: () => now }),
      FreezeRefusedError,
      "could not be read",
    );
    assertEquals(await exists(lockFile(deps.root)), false);
  });
});

Deno.test("BucketFreeze.assertHeld: a v2 serve that starts mid-migration refuses the next step and aborts the signal (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    let now = Date.parse("2026-12-08T00:00:00Z");
    await using freeze = await holdBucketFreeze({ ...deps, now: () => now });
    now += 60_000;
    deps.markerStore.records.set("heartbeats/late", heartbeat(now));
    await assertRejects(
      () => freeze.assertHeld("the switch"),
      FreezeRefusedError,
      "v2 serve is running",
    );
    assert(freeze.signal.aborted);
  });
});

Deno.test("holdBucketFreeze: a held per-model lock refuses, releasing the global lock and leaving no marker (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const key = "data/aws-ec2/6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b/.lock";
    const run = new FileLock(deps.root, { lockKey: key });
    await run.acquire();
    try {
      await assertRejects(
        () => holdBucketFreeze({ ...deps, modelLockKeys: [key] }),
        FreezeRefusedError,
        "Per-model locks are held",
      );
      assertEquals(await exists(lockFile(deps.root)), false);
      assertEquals(deps.markerStore.records.has(MARKER), false);
    } finally {
      await run.release();
    }
  });
});

Deno.test("holdBucketFreeze: refuses another swamp on this machine, an extension too old or without the v3 hooks, and an aborted signal, holding nothing (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    await assertRejects(
      () =>
        holdBucketFreeze({
          ...deps,
          scanProcesses: () =>
            Promise.resolve([{ pid: 42, ppid: 1, args: "swamp serve" }]),
        }),
      FreezeRefusedError,
      "Other swamp processes",
    );
    await assertRejects(
      () =>
        holdBucketFreeze({
          ...deps,
          extension: { name: "@swamp/s3-datastore", version: "2026.01.01.1" },
        }),
      FreezeRefusedError,
    );
    await assertRejects(
      () =>
        holdBucketFreeze({
          ...deps,
          provider: {
            createLock: deps.provider.createLock,
          } as unknown as DatastoreProvider,
        }),
      FreezeRefusedError,
      "datastoreWideLease",
    );
    const aborted = new AbortController();
    aborted.abort(new Error("stopped"));
    await assertRejects(
      () => holdBucketFreeze({ ...deps, signal: aborted.signal }),
      FreezeRefusedError,
    );
    assertEquals(await exists(lockFile(deps.root)), false);
    assertEquals(deps.markerStore.records.has(MARKER), false);
  });
});

Deno.test("BucketFreeze: a step that throws inside `await using` still restores the marker and releases the lock (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    await assertRejects(
      async () => {
        await using freeze = await holdBucketFreeze(deps);
        await freeze.assertHeld("the seed");
        throw new Error("the seed failed");
      },
      Error,
      "the seed failed",
    );
    assertEquals(await exists(lockFile(deps.root)), false);
    assertEquals(deps.markerStore.records.has(MARKER), false);
  });
});

/** blocks this thread, timers and all, as a long synchronous step does */
function blockFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function competitor(
  root: string,
  ttlMs: number,
  maxWaitMs: number,
): Promise<{ worker: Worker; result: Promise<{ took: boolean }> }> {
  const worker = new Worker(
    new URL("./bucket_freeze_competitor_test_worker.ts", import.meta.url),
    { type: "module" },
  );
  let waiting: () => void = () => {};
  const started = new Promise<void>((resolve) => waiting = resolve);
  const result = new Promise<{ took: boolean }>((resolve) => {
    worker.onmessage = (event) => {
      if (event.data.waiting === true) waiting();
      else resolve(event.data);
    };
  });
  worker.postMessage({ root, ttlMs, maxWaitMs });
  // this thread blocks only once the writer is waiting for the lock
  await started;
  return { worker, result };
}

Deno.test("BucketFreeze: a main-thread block shorter than the TTL keeps the hold against a waiting writer (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const ttlMs = 3_000;
    await using freeze = await holdBucketFreeze({ ...deps, ttlMs });
    // the writer waits well past the TTL: only the heartbeat keeps it out
    const { worker, result } = await competitor(deps.root, ttlMs, 6_000);
    try {
      blockFor(1_500);
      assertEquals((await result).took, false);
      await freeze.assertHeld("the switch");
    } finally {
      worker.terminate();
    }
  });
});

Deno.test("BucketFreeze: a main-thread block longer than the TTL lets a waiting writer take the lock, which the next step refuses, never silently (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const ttlMs = 1_500;
    const freeze = await holdBucketFreeze({ ...deps, ttlMs });
    const { worker, result } = await competitor(deps.root, ttlMs, 10_000);
    try {
      blockFor(4_000);
      assertEquals((await result).took, true);
      await assertRejects(
        () => freeze.assertHeld("the switch"),
        FreezeRefusedError,
      );
      assert(freeze.signal.aborted);
    } finally {
      worker.terminate();
      await freeze.release().catch(() => {});
    }
  });
});

Deno.test("BucketFreeze.assertHeld: a marker another run wrote over this one's refuses the next step (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    await using freeze = await holdBucketFreeze(deps);
    deps.markerStore.records.set(
      MARKER,
      new TextEncoder().encode(JSON.stringify({
        format: 2,
        minReaderFormat: MIGRATING_MIN_READER_FORMAT,
        migrating: { nonce: "another-run" },
      })),
    );
    await assertRejects(
      () => freeze.assertHeld("the switch"),
      FreezeRefusedError,
      "no longer this migration's",
    );
  });
});

Deno.test("BucketFreeze.signal: the periodic check aborts it once the lock is taken, with no step asking (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const freeze = await holdBucketFreeze({ ...deps, ttlMs: 600 });
    const thief = new FileLock(deps.root, {
      lockKey: ".datastore.lock",
      maxWaitMs: 1_000,
      retryIntervalMs: 20,
    });
    try {
      assert(await thief.forceRelease(freeze.nonce));
      await thief.acquire();
      await waitFor(
        () => freeze.signal.aborted,
        "the freeze's signal to abort",
        {
          timeoutMs: 5_000,
          intervalMs: 20,
        },
      );
      await freeze.release();
      assert(await exists(lockFile(deps.root)), "the thief's lock stays");
    } finally {
      await thief.release();
    }
  });
});

Deno.test("serveHeartbeatFresh: judges a heartbeat as serve itself does, so a change to serve's rule shows here (swamp-club#5506)", () => {
  assertEquals(SERVE_DEFAULT_STALE_TTL_MS, 90_000);
  const now = Date.now();
  const cases: Record<string, unknown>[] = [
    { heartbeatAt: new Date(now - 10_000).toISOString() },
    { heartbeatAt: new Date(now - 89_000).toISOString() },
    { heartbeatAt: new Date(now - 91_000).toISOString() },
    { heartbeatAt: new Date(now - 200_000).toISOString(), staleTtlMs: 300_000 },
    { heartbeatAt: new Date(now - 20_000).toISOString(), staleTtlMs: 15_000 },
    {
      heartbeatAt: new Date(now).toISOString(),
      stoppedAt: new Date(now).toISOString(),
    },
  ];
  for (const fields of cases) {
    const bytes = new TextEncoder().encode(JSON.stringify({
      instanceId: "serve-1",
      hostname: "r8",
      pid: 1,
      startedAt: new Date(now - 300_000).toISOString(),
      ...fields,
    }));
    const record = InstanceHeartbeatService.parseRecord(bytes)!;
    const serveSays = !InstanceHeartbeatService.isStale(
      record,
      record.staleTtlMs ?? SERVE_DEFAULT_STALE_TTL_MS,
    );
    assertEquals(
      serveHeartbeatFresh(bytes, now),
      serveSays,
      JSON.stringify(fields),
    );
  }
  // a record serve can't read is never taken as no serve
  for (const text of ["not json", "[]", '{"heartbeatAt":"never"}']) {
    assertEquals(
      serveHeartbeatFresh(new TextEncoder().encode(text), now),
      undefined,
    );
  }
});

Deno.test("holdBucketFreeze: a second migrator refuses a datastore another run moved, or left migrating after a crash, or one already v3 (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const first = await holdBucketFreeze(deps);
    await first.release({ marker: "moved", movedTo: "s3://new/prefix" });
    await assertRejects(
      () => holdBucketFreeze(deps),
      FreezeRefusedError,
      "already moved to s3://new/prefix",
    );
    assertEquals(await exists(lockFile(deps.root)), false);
    // a crashed run's marker, its lock long gone
    deps.markerStore.records.set(
      MARKER,
      new TextEncoder().encode(JSON.stringify({
        format: 2,
        minReaderFormat: MIGRATING_MIN_READER_FORMAT,
        migrating: { startedAt: "2026-12-07T00:00:00Z", host: "b", nonce: "x" },
      })),
    );
    await assertRejects(
      () => holdBucketFreeze(deps),
      FreezeRefusedError,
      "Another migration",
    );
    assertEquals(await exists(lockFile(deps.root)), false);
    deps.markerStore.records.set(
      MARKER,
      new TextEncoder().encode(JSON.stringify({ format: 3 })),
    );
    await assertRejects(
      () => holdBucketFreeze(deps),
      FreezeRefusedError,
      "already format 3",
    );
  });
});

Deno.test("holdBucketFreeze: a serve whose clock runs two minutes behind still counts as running, as does a per-model lock aged past its TTL by less than the skew margin (swamp-club#5506)", async () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  await withBucket(async (deps) => {
    deps.markerStore.records.set(
      "heartbeats/behind",
      heartbeat(now - 90_000 - 120_000),
    );
    await assertRejects(
      () => holdBucketFreeze({ ...deps, now: () => now }),
      FreezeRefusedError,
      "v2 serve is running",
    );
    deps.markerStore.records.delete("heartbeats/behind");
    const model = "data/aws-ec2/6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    await Deno.mkdir(join(deps.root, model), { recursive: true });
    await Deno.writeTextFile(
      join(deps.root, model, ".lock"),
      JSON.stringify({
        holder: "b",
        hostname: "b",
        pid: 1,
        acquiredAt: new Date(now - 30_000 - 120_000).toISOString(),
        ttlMs: 30_000,
        nonce: crypto.randomUUID(),
      }),
    );
    await assertRejects(
      () =>
        holdBucketFreeze({
          ...deps,
          modelLockKeys: [`${model}/.lock`],
          now: () => now,
        }),
      FreezeRefusedError,
      "Per-model locks are held",
    );
  });
});

Deno.test("BucketFreeze.assertHeld: a lock that names this holder but carries no nonce is not taken for this hold (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    await using freeze = await holdBucketFreeze(deps);
    const body = JSON.parse(await Deno.readTextFile(lockFile(deps.root)));
    delete body.nonce;
    await Deno.writeTextFile(lockFile(deps.root), JSON.stringify(body));
    await assertRejects(
      () => freeze.assertHeld("the switch"),
      FreezeRefusedError,
      "no longer held",
    );
  });
});

Deno.test("BucketFreeze.release: with moved, a marker that no longer names this freeze is reported, never taken as moved (swamp-club#5506)", async () => {
  await withBucket(async (deps) => {
    const freeze = await holdBucketFreeze(deps);
    deps.markerStore.records.delete(MARKER);
    await assertRejects(
      () => freeze.release({ marker: "moved", movedTo: "s3://new/prefix" }),
      FreezeReleaseError,
      "moved marker was not written",
    );
    assertEquals(deps.markerStore.records.has(MARKER), false);
    assertEquals(await exists(lockFile(deps.root)), false);
  });
});

Deno.test("holdBucketFreeze: a per-model lock whose TTL is missing or not a number is held, never assumed stale (swamp-club#5506)", async () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  for (const ttlMs of [undefined, "30000"]) {
    await withBucket(async (deps) => {
      const model = "data/aws-ec2/6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
      await Deno.mkdir(join(deps.root, model), { recursive: true });
      await Deno.writeTextFile(
        join(deps.root, model, ".lock"),
        JSON.stringify({
          holder: "b",
          hostname: "b",
          pid: 1,
          acquiredAt: new Date(now - 1_000).toISOString(),
          ttlMs,
          nonce: crypto.randomUUID(),
        }),
      );
      await assertRejects(
        () =>
          holdBucketFreeze({
            ...deps,
            modelLockKeys: [`${model}/.lock`],
            now: () => now,
          }),
        FreezeRefusedError,
        "Per-model locks are held",
      );
    });
  }
});

Deno.test("BucketFreeze.release: a moved release with retainMs keeps the global lock for its nonce past this process, so a v2 waiter times out until forceRelease (swamp-club#5512)", async () => {
  await withBucket(async (deps) => {
    const freeze = await holdBucketFreeze(deps);
    const outcome = await freeze.release({
      marker: "moved",
      movedTo: "s3://new/prefix",
      retainMs: 60_000,
    });
    assertEquals(outcome.locks, [{ nonce: freeze.nonce, retained: true }]);
    const kept = JSON.parse(await Deno.readTextFile(lockFile(deps.root)));
    assertEquals(kept.nonce, freeze.nonce);
    assertEquals(kept.ttlMs, 60_000);
    assertEquals(
      json(deps.markerStore.records.get(MARKER)).movedTo,
      "s3://new/prefix",
    );
    const waiter = new FileLock(deps.root, {
      lockKey: ".datastore.lock",
      maxWaitMs: 300,
      retryIntervalMs: 20,
    });
    await assertRejects(() => waiter.acquire(), LockTimeoutError);
    assertEquals(await waiter.forceRelease(freeze.nonce), true);
    await waiter.acquire();
    await waiter.release();
  });
});

Deno.test("BucketFreeze.release: a lock that cannot be retained, or whose retain throws, is released and reported, never silently kept or dropped (swamp-club#5512)", async () => {
  for (const kind of ["unsupported", "throws"] as const) {
    await withBucket(async (deps) => {
      const base = deps.provider;
      const provider = new Proxy(base, {
        get: (target, property) =>
          property === "createLock"
            ? (path: string, options?: Record<string, unknown>) => {
              const lock = target.createLock(path, options);
              return new Proxy(lock, {
                get: (inner, name) => {
                  if (name === "retain") {
                    return kind === "unsupported"
                      ? undefined
                      : () => Promise.reject(new Error("the endpoint refused"));
                  }
                  const value = Reflect.get(inner, name, inner);
                  return typeof value === "function"
                    ? value.bind(inner)
                    : value;
                },
              });
            }
            : Reflect.get(target, property, target),
      });
      const freeze = await holdBucketFreeze({ ...deps, provider });
      const outcome = await freeze.release({
        marker: "moved",
        movedTo: "s3://new/prefix",
        retainMs: 60_000,
      });
      assertEquals(outcome.locks.length, 1);
      assertEquals(outcome.locks[0].retained, false);
      assert(
        outcome.locks[0].notRetained?.includes(
          kind === "unsupported"
            ? "cannot be retained"
            : "the endpoint refused",
        ),
        kind,
      );
      assertEquals(await exists(lockFile(deps.root)), false, kind);
    });
  }
});

Deno.test("BucketFreeze.release: a provider loaded as an extension keeps its lock on a moved release, through core's lock wrapper (swamp-club#5567)", async () => {
  await withBucket(async (deps) => {
    const type = `@test/retain-${crypto.randomUUID().slice(0, 8)}`;
    const base = deps.provider;
    datastoreKindAdapter.register(
      type,
      {
        type,
        name: "Retaining",
        description: "An extension whose lock can be retained",
        createProvider: () => base,
      },
      {},
      {
        absolutePath: "/ext/datastore.ts",
        denoPath: "/usr/bin/false",
        denoRuntime: {
          ensureDeno: () => Promise.resolve("/usr/bin/false"),
          getDenoEnv: () => ({}),
        },
        repoDir: null,
      },
    );
    try {
      const provider = datastoreTypeRegistry.get(type)!.createProvider!({});
      const freeze = await holdBucketFreeze({ ...deps, provider });
      const outcome = await freeze.release({
        marker: "moved",
        movedTo: "s3://new/prefix",
        retainMs: 60_000,
      });
      assertEquals(outcome.locks, [{ nonce: freeze.nonce, retained: true }]);
      const kept = JSON.parse(await Deno.readTextFile(lockFile(deps.root)));
      assertEquals(kept.ttlMs, 60_000);
      await new FileLock(deps.root, { lockKey: ".datastore.lock" })
        .forceRelease(freeze.nonce);
    } finally {
      datastoreTypeRegistry.invalidateType(type);
    }
  });
});

Deno.test("holdBucketFreeze: a bridged datastore whose lock can't be retained refuses before any lock, and one whose lock can is frozen", async () => {
  await withBucket(async (deps) => {
    const { replicaTarget: _t, replicaPaths: _p, ...bridged } = deps.provider as
      & DatastoreProvider
      & Record<string, unknown>;
    const noRetain = {
      ...bridged,
      createLock: (path: string, options?: Record<string, unknown>) => {
        const { retain: _r, ...lock } = deps.provider.createLock(
          path,
          options,
        ) as unknown as Record<string, unknown>;
        return lock;
      },
    } as unknown as DatastoreProvider;
    await assertRejects(
      () => holdBucketFreeze({ ...deps, provider: noRetain }),
      FreezeRefusedError,
      "a lock that can be retained",
    );
    assertEquals(await exists(lockFile(deps.root)), false);
    assertEquals(deps.markerStore.records.has(MARKER), false);

    await using freeze = await holdBucketFreeze({
      ...deps,
      provider: bridged as unknown as DatastoreProvider,
    });
    assertEquals(deps.markerStore.records.has(MARKER), true);
    await freeze.release();
  });
});

Deno.test("holdBucketFreeze: its refusal for another swamp process carries none of that process's secrets", async () => {
  await withBucket(async (deps) => {
    const secret =
      "2d81e02c94eab73bb53cde60142f119ebba30784d1348db55d418494d1203402";
    const refused = await assertRejects(
      () =>
        holdBucketFreeze({
          ...deps,
          scanProcesses: () =>
            Promise.resolve([{
              pid: 42,
              ppid: 1,
              args: `swamp worker connect ws://h:1 --token w1.${secret}`,
            }]),
        }),
      FreezeRefusedError,
      "Other swamp processes",
    );
    assertEquals(refused.message.includes(secret), false);
    assertEquals(refused.message.includes("pid 42"), true);
  });
});
