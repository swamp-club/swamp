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
  setV3ClosingDeadline,
  setV3ReplicationForTesting,
} from "./litestream/v3_replication.ts";
import type { V3CopyRefresh } from "./litestream/v3_copy.ts";
import { V3_REPLICA_ENV } from "./litestream/replica_setting.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join, resolve } from "@std/path";
import {
  alignCheckoutView,
  CHECKOUT_VIEW_FILE,
  ServeOwnCheckoutError,
} from "./checkout_view.ts";
import { createInMemoryRemote, waitFor } from "@swamp-club/swamp-testing";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  V3ChunkCollectionDeferredError,
  V3ReplicationError,
} from "../../domain/datastore_v3/litestream_replication.ts";
import { UserError } from "../../domain/errors.ts";
import { swampPath } from "../persistence/paths.ts";
import {
  initializeV3Datastore,
  openV3Datastore,
  v3CommitsDbPath,
  type V3Datastore,
} from "./v3_datastore.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";
import { DatastoreClaimedError } from "../../domain/datastore_v3/datastore_owner.ts";
import {
  AutoDefinitionChanges,
  recordKeyOf,
} from "../../domain/datastore_v3/repository_changes.ts";
import type { CommitLogUnitOfWork } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  catchUpV3AfterBehaviorLock,
  catchUpV3AfterRunLock,
  closeV3Datastores,
  CLOSING_COMPACTION_BUDGET_MS,
  collectChunksQuietly,
  compactQuietly,
  compactRetentionQuietly,
  drainAllV3Owed,
  ensureV3CopyCurrent,
  FOLLOWER_SYNC_BATCH,
  holdV3Writer,
  hydrateV3BehaviorPartition,
  hydrateV3RunPartitions,
  liveWriterOfCheckout,
  LOCK_HYDRATE_BUDGET_MS,
  refreshV3FollowerCopy,
  registerV3LazyCheckoutForTesting,
  SERVE_CHUNK_VERIFY_BYTES,
  SERVE_COMPACTION_TIMEOUT_MS,
  setV3CopyRefreshForTesting,
  trackV3LineageCollectionForTesting,
  V3_RESERVED_NAMESPACE_CODE,
  v3CommandCommits,
  v3DatastoreFor,
  v3DirectControlPlaneAt,
  V3MaintenanceNotLeadingError,
  V3MaintenanceTimer,
  v3RepositoryFactoryConfig,
  v3RetentionHistory,
  wholeCommandHoldForTesting,
} from "./v3_repo_context.ts";
import type { V3OwnerCheck } from "./v3_repo_context.ts";
import { fakeLazyHydration } from "./lazy_hydration_test_helpers.ts";
import { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { V3_CACHE_ROOT_ESCAPE_CODE } from "./cache_root_containment.ts";
import {
  acquireV3WriterLock,
  checkV3WriterLease,
  holdsV3WriterLock,
  recordV3LeaseWaitsForTesting,
  tryAcquireV3WriterLock,
  V3_LEGACY_WRITER_LOCK_KEY,
  V3WriterBusyError,
  v3WriterFence,
  v3WriterLeaseExpiresAt,
  v3WriterLeaseHolder,
  v3WriterLockHandle,
} from "./v3_writer_lock.ts";
import type { ProcessIdentity } from "../../domain/datastore_v3/process_liveness.ts";
import {
  SERVE_WRITER_LEASE_TTL_MS,
  V3_STORAGE_UNREACHABLE_CODE,
  V3StorageUnreachableError,
  WRITER_LEASE_CLOCK_SKEW_MS,
  WriterFencedError,
} from "../../domain/datastore_v3/writer_lease.ts";
import type { DatastoreProvider } from "../../domain/datastore/datastore_provider.ts";
import type { CustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import {
  bindV3BucketDatastore,
  resetV3BucketBindingsForTesting,
} from "./v3_datastore_binding.ts";
import { writerMarkerPath } from "./interrupted_writer_recovery.ts";
import {
  localProcess,
  probeProcess,
  setLocalProcessForTesting,
} from "./process_identity.ts";
import { DEFAULT_LOCK_TTL_MS, FileLock } from "../persistence/file_lock.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../tracing/span_test_helpers.ts";
import { SpanStatusCode } from "../tracing/tracer.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import { ProcessRuntime } from "../runtime/process_runtime.ts";
import { withMockedEnv } from "../persistence/path_test_helpers.ts";
import { LOCK_TIMEOUT_ENV_VAR } from "../../domain/datastore/datastore_config.ts";
import {
  READ_MODEL_BUSY_CODE,
  ReadModelBusyError,
} from "../../domain/datastore_v3/read_model.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import { ReadModelState } from "./read_model_state.ts";
import {
  type DroppedCommitsRepair,
  type DroppedTail,
  READ_MODEL_STATE_FILE,
} from "./sqlite_read_model.ts";
import { READ_MODEL_LOCK_FILE } from "./sqlite_read_model.ts";
import { DatabaseSync } from "node:sqlite";
import {
  plantV3WriterLease,
  thisKernelIdentity,
} from "./v3_writer_lock_test_helpers.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-context-" });
  try {
    await fn(dir);
  } finally {
    await closeV3Datastores().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function fakeHandle(storage: object = { quarantineChunk: () => {} }) {
  let calls = 0;
  let sweeps = 0;
  let syncs = 0;
  const verifies: unknown[][] = [];
  const compactSignals: AbortSignal[] = [];
  let release: () => void = () => {};
  const handle = {
    datastorePath: "/fake",
    storage,
    readModel: {
      syncUnsyncedFiles: () => {
        syncs++;
        return Promise.resolve(0);
      },
    },
    compactIfDue: (signal: AbortSignal) => {
      calls++;
      compactSignals.push(signal);
      return new Promise<undefined>((resolve) => {
        release = () => resolve(undefined);
      });
    },
    collectChunks: (_signal: AbortSignal, ...verify: unknown[]) => {
      sweeps++;
      verifies.push(verify);
      return Promise.resolve({ deleted: 0, damaged: [] });
    },
  } as unknown as V3Datastore;
  return {
    handle,
    calls: () => calls,
    sweeps: () => sweeps,
    verifies,
    compactSignals,
    syncs: () => syncs,
    finish: () => release(),
  };
}

Deno.test("V3MaintenanceTimer: runs never overlap, and a run compacts, sweeps and syncs", async () => {
  const fake = fakeHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.tick();
  timer.tick();
  timer.tick();
  assertEquals(fake.calls(), 1, "ticks during a run start nothing");
  fake.finish();
  await timer.runExclusive(() => Promise.resolve());
  assertEquals(fake.sweeps(), 1, "a run sweeps chunks after compacting");
  assertEquals(fake.syncs(), 1, "and makes the unsynced files durable");
  await timer.stop();
});

Deno.test("V3MaintenanceTimer.stop: aborts the run in flight, waits for it, and skips the rest of it (swamp-club#4327)", async () => {
  const fake = fakeHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.tick();
  assertEquals(fake.compactSignals[0].aborted, false);
  let stopped = false;
  const stopping = timer.stop().then(() => stopped = true);
  await Promise.resolve();
  assert(fake.compactSignals[0].aborted, "stop aborts the compaction");
  assertEquals(stopped, false, "stop waits for the compaction to return");
  fake.finish();
  await stopping;
  assertEquals(fake.sweeps(), 0, "a stopped run sweeps nothing");
  assertEquals(fake.syncs(), 0, "nor syncs");
  timer.tick();
  assertEquals(fake.calls(), 2, "the next tick runs again");
  assertEquals(
    fake.compactSignals[1].aborted,
    false,
    "and is not aborted by the earlier stop",
  );
  fake.finish();
  await timer.runExclusive(() => Promise.resolve());
  assertEquals(fake.sweeps(), 1);
  await timer.stop();
});

Deno.test("V3MaintenanceTimer.stop: a chunk sweep in flight is aborted and logged at debug, not as a failure (swamp-club#4327)", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["datastore", "v3"],
        lowestLevel: "debug",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const datastorePath = `/fake-${crypto.randomUUID()}`;
    let sweepSignal: AbortSignal | undefined;
    const handle = {
      datastorePath,
      storage: {},
      readModel: { syncUnsyncedFiles: () => Promise.resolve(0) },
      compactIfDue: () => Promise.resolve(undefined),
      collectChunks: (signal: AbortSignal) => {
        sweepSignal = signal;
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason))
        );
      },
    } as unknown as V3Datastore;
    const timer = new V3MaintenanceTimer(handle, 60_000);
    timer.tick();
    await waitFor(() => sweepSignal !== undefined, "the tick's chunk sweep");
    await timer.stop();
    assert(sweepSignal?.aborted);
    assertEquals(
      records.filter((record) =>
        record.message.map(String).join("").includes(datastorePath)
      ).map((record) => record.level),
      ["debug"],
    );
  } finally {
    await reset();
  }
});

Deno.test("V3MaintenanceTimer: only serve's tick verifies chunks, 64 MiB of them; the retention pass and a quiet sweep verify none (swamp-club#3617)", async () => {
  const fake = fakeHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.tick();
  fake.finish();
  await timer.runExclusive(() => Promise.resolve());
  await timer.stop();
  assertEquals(SERVE_CHUNK_VERIFY_BYTES, 64 * 1024 * 1024);
  assertEquals(fake.verifies, [[{ bytes: SERVE_CHUNK_VERIFY_BYTES }]]);

  await collectChunksQuietly(fake.handle);
  const retention = {
    ...fake.handle,
    datastorePath: "/fake",
    compactBefore: () =>
      Promise.resolve({ bound: new Date(), compactedThrough: 0 }),
  } as unknown as V3Datastore;
  await compactRetentionQuietly(retention, new Date());
  assertEquals(fake.verifies.slice(1), [[], []]);
});

Deno.test("V3MaintenanceTimer: serve verifies no chunks on bucket storage, which cannot move a damaged one aside (swamp-club#3617)", async () => {
  // Bucket storage (S3, GCS) has no quarantineChunk.
  const bucket = fakeHandle({ putChunk: () => {} });
  const bucketTimer = new V3MaintenanceTimer(bucket.handle, 60_000);
  bucketTimer.tick();
  bucket.finish();
  await bucketTimer.runExclusive(() => Promise.resolve());
  await bucketTimer.stop();
  assertEquals(bucket.sweeps(), 1, "the tick still sweeps");
  assertEquals(bucket.verifies, [[]], "but verifies nothing");

  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const real = v3DatastoreFor(join(dir, "repo"), {
      type: "filesystem",
      path: datastorePath,
    });
    const filesystem = fakeHandle(real.storage);
    const timer = new V3MaintenanceTimer(filesystem.handle, 60_000);
    timer.tick();
    filesystem.finish();
    await timer.runExclusive(() => Promise.resolve());
    await timer.stop();
    assertEquals(
      filesystem.verifies,
      [[{ bytes: SERVE_CHUNK_VERIFY_BYTES }]],
      "a filesystem datastore's storage is verified",
    );
  });
});

Deno.test("V3MaintenanceTimer.runExclusive: waits for a tick in flight, and ticks during it start nothing", async () => {
  const fake = fakeHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.tick();
  const order: string[] = [];
  const exclusive = timer.runExclusive(() => {
    order.push("retention");
    return Promise.resolve(7);
  });
  await Promise.resolve();
  assertEquals(order, [], "the retention work waits for the tick");
  fake.finish();
  assertEquals(await exclusive, 7);
  assertEquals(order, ["retention"]);

  let release!: () => void;
  const held = timer.runExclusive(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  await Promise.resolve();
  timer.tick();
  assertEquals(fake.calls(), 1, "a tick during exclusive work starts nothing");
  release();
  await held;
  await timer.stop();
});

Deno.test("V3MaintenanceTimer.runExclusive: a waiter whose signal aborts gives up without running its work (swamp-club#4327)", async () => {
  const fake = fakeHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.tick();
  const abort = new AbortController();
  let ran = false;
  const waiting = timer.runExclusive(() => {
    ran = true;
    return Promise.resolve(7);
  }, abort.signal);
  await Promise.resolve();
  abort.abort();
  assertEquals(
    await waiting,
    undefined,
    "it returns while the tick still runs",
  );
  assertEquals(ran, false);
  assertEquals(
    await timer.runExclusive(() => {
      ran = true;
      return Promise.resolve(8);
    }, abort.signal),
    undefined,
    "an already aborted signal never waits",
  );
  assertEquals(ran, false);
  fake.finish();
  await timer.stop();
});

Deno.test("compactRetentionQuietly: a stop signal aborts the compaction, logs at debug and skips the sweep (swamp-club#4327)", async () => {
  let sweeps = 0;
  let given: AbortSignal | undefined;
  const handle = {
    datastorePath: "/fake",
    compactBefore: (_cutoff: Date, signal: AbortSignal) => {
      given = signal;
      return new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new Error("folding stopped", { cause: signal.reason })),
        )
      );
    },
    collectChunks: () => {
      sweeps++;
      return Promise.resolve({ deleted: 0, damaged: [] });
    },
  } as unknown as V3Datastore;
  const stop = new AbortController();
  const compaction = compactRetentionQuietly(
    handle,
    new Date(),
    60_000,
    stop.signal,
  );
  await waitFor(() => given !== undefined, "the compaction to start");
  stop.abort();
  assertEquals(await compaction, undefined);
  assertEquals(sweeps, 0);
});

Deno.test("V3MaintenanceTimer: start is idempotent and its timer compacts", async () => {
  const fake = fakeHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 1);
  timer.start();
  timer.start();
  await waitFor(() => fake.calls() === 1, "the timer's first compaction");
  fake.finish();
  await timer.stop();
});

Deno.test("V3MaintenanceTimer: start makes earlier unsynced files durable at once", async () => {
  const fake = fakeHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.start();
  await waitFor(() => fake.syncs() === 1, "the start's sync");
  assertEquals(fake.calls(), 0, "it does not compact before the interval");
  await timer.stop();
});

Deno.test("compactQuietly: a failing compaction is logged, not thrown", async () => {
  const handle = {
    datastorePath: "/fake",
    compactIfDue: () => Promise.reject(new Error("disk full")),
  } as unknown as V3Datastore;
  await compactQuietly(handle, 60_000);
});

Deno.test("compactQuietly: a compaction that runs out of its budget stops at debug; a failure warns (swamp-club#3916)", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["datastore", "v3"],
        lowestLevel: "debug",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const datastorePath = `/fake-${crypto.randomUUID()}`;
    const levelsOf = () =>
      records.filter((record) =>
        record.message.map(String).join("").includes(datastorePath)
      ).map((record) => record.level);
    await compactQuietly(
      {
        datastorePath,
        compactIfDue: (signal: AbortSignal) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason))
          ),
      } as unknown as V3Datastore,
      1,
    );
    assertEquals(levelsOf(), ["debug"]);
    await compactQuietly(
      {
        datastorePath,
        compactIfDue: () => Promise.reject(new Error("disk full")),
      } as unknown as V3Datastore,
      60_000,
    );
    assertEquals(levelsOf(), ["debug", "warning"]);

    const afterAbort = (fail: (signal: AbortSignal) => unknown) =>
      compactQuietly(
        {
          datastorePath,
          compactIfDue: (signal: AbortSignal) =>
            new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(fail(signal)))
            ),
        } as unknown as V3Datastore,
        1,
      );
    await afterAbort((signal) =>
      new Error("the fence wait gave up", { cause: signal.reason })
    );
    await afterAbort(() =>
      new DOMException("Signal timed out.", "TimeoutError")
    );
    assertEquals(levelsOf(), ["debug", "warning", "debug", "debug"]);
    await afterAbort(() => new Error("disk full"));
    assertEquals(levelsOf(), ["debug", "warning", "debug", "debug", "warning"]);
  } finally {
    await reset();
  }
});

Deno.test("CLOSING_COMPACTION_BUDGET_MS: a CLI writer's teardown folds for at most 2 s; serve's maintenance keeps a minute (swamp-club#3916)", () => {
  assertEquals(CLOSING_COMPACTION_BUDGET_MS, 2_000);
  assertEquals(SERVE_COMPACTION_TIMEOUT_MS, 60_000);
});

Deno.test("compactRetentionQuietly: compacts before the cutoff, then sweeps, and reports both (swamp-club#3473)", async () => {
  const calls: string[] = [];
  const cutoff = new Date("2026-10-01T00:00:00.000Z");
  const bound = new Date("2026-09-30T00:00:00.000Z");
  const handle = {
    datastorePath: "/fake",
    compactBefore: (given: Date) => {
      calls.push(`compact ${given.toISOString()}`);
      return Promise.resolve({
        bound,
        compactedThrough: 7,
        report: { point: 7, compacted: 4, batches: 1, released: 2 },
      });
    },
    collectChunks: () => {
      calls.push("collect");
      return Promise.resolve({ deleted: 2, damaged: [] });
    },
  } as unknown as V3Datastore;
  assertEquals(await compactRetentionQuietly(handle, cutoff), {
    bound,
    compactedThrough: 7,
    compacted: 4,
    chunksDeleted: 2,
  });
  assertEquals(calls, [`compact ${cutoff.toISOString()}`, "collect"]);
});

Deno.test("compactRetentionQuietly: a failing compaction is logged, not thrown, and skips the sweep", async () => {
  let collected = false;
  const handle = {
    datastorePath: "/fake",
    compactBefore: () => Promise.reject(new Error("disk full")),
    collectChunks: () => {
      collected = true;
      return Promise.resolve({ deleted: 0, damaged: [] });
    },
  } as unknown as V3Datastore;
  assertEquals(await compactRetentionQuietly(handle, new Date()), undefined);
  assertEquals(collected, false);
});

Deno.test("compactRetentionQuietly: a failing sweep still reports the compaction", async () => {
  const bound = new Date("2026-09-30T00:00:00.000Z");
  const handle = {
    datastorePath: "/fake",
    compactBefore: () =>
      Promise.resolve({ bound, compactedThrough: 0, report: undefined }),
    collectChunks: () => Promise.reject(new Error("disk gone")),
  } as unknown as V3Datastore;
  assertEquals(await compactRetentionQuietly(handle, new Date()), {
    bound,
    compactedThrough: 0,
    compacted: 0,
    chunksDeleted: 0,
  });
});

Deno.test("v3RepositoryFactoryConfig: managedConfig with the config tier left out is refused", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    await assertRejects(
      () =>
        v3RepositoryFactoryConfig(join(dir, "repo"), {
          type: "filesystem",
          path: datastorePath,
          directories: ["data"],
        }, { managedConfig: true }),
      UserError,
      "leave `config` out",
    );
  });
});

Deno.test("v3RetentionHistory: an empty history and the 1-day bound retention compacts before (swamp-club#3473, swamp-club#3916)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const now = new Date("2026-10-15T00:00:00.000Z");
    const history = await v3RetentionHistory(
      join(dir, "repo"),
      { type: "filesystem", path: datastorePath },
      now,
    );
    assertEquals(history, {
      oldestCommitAt: null,
      compactionBound: new Date("2026-10-14T00:00:00.000Z"),
    });
  });
});

Deno.test("holdV3Writer: records the writer's checkout, and closeV3Datastores removes it and releases the lock", async () => {
  // the whole-command hold a bucket writer takes
  using _wholeCommand = wholeCommandHoldForTesting();
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    await holdV3Writer(config, repoDir);
    assert(holdsV3WriterLock(datastorePath));
    const sidecar = join(datastorePath, "_control", "writer.checkout.json");
    assertEquals(JSON.parse(await Deno.readTextFile(sidecar)).pid, Deno.pid);
    v3DatastoreFor(repoDir, config);
    await closeV3Datastores();
    assertEquals(holdsV3WriterLock(datastorePath), false);
    await assertRejects(() => Deno.stat(sidecar), Deno.errors.NotFound);
  });
});

Deno.test("holdV3Writer: a TTL asked for is the lease's, and a writer asking for none keeps the default", async () => {
  // the whole-command hold a bucket writer takes
  using _wholeCommand = wholeCommandHoldForTesting();
  for (const ttlMs of [SERVE_WRITER_LEASE_TTL_MS, undefined]) {
    await withTempDir(async (dir) => {
      const datastorePath = join(dir, "datastore");
      await initializeV3Datastore(datastorePath, "test");
      const config = { type: "filesystem" as const, path: datastorePath };
      const repoDir = join(dir, "repo");
      const before = Date.now();
      await holdV3Writer(
        config,
        repoDir,
        ttlMs === undefined ? {} : { ttlMs },
      );
      const after = Date.now();
      try {
        const lapse = (ttlMs ?? DEFAULT_LOCK_TTL_MS) +
          WRITER_LEASE_CLOCK_SKEW_MS;
        const expiresAt = await v3WriterLeaseExpiresAt(datastorePath);
        assert(
          expiresAt !== undefined && expiresAt >= before + lapse &&
            expiresAt <= after + lapse,
          `${expiresAt} within [${before + lapse}, ${after + lapse}]`,
        );
      } finally {
        await closeV3Datastores();
      }
    });
  }
});

Deno.test("holdV3Writer: serve's hold records serve on the lease, and a writer's does not", async () => {
  // the whole-command hold a bucket writer takes
  using _wholeCommand = wholeCommandHoldForTesting();
  for (
    const [ownerCheck, role] of [
      [{ as: "serve", address: undefined }, "serve"],
      [undefined, undefined],
    ] as const
  ) {
    await withTempDir(async (dir) => {
      const datastorePath = join(dir, "datastore");
      await initializeV3Datastore(datastorePath, "test");
      const config = { type: "filesystem" as const, path: datastorePath };
      await holdV3Writer(
        config,
        join(dir, "repo"),
        ownerCheck === undefined ? {} : { ownerCheck, retakeLost: true },
      );
      try {
        assertEquals(
          (await v3WriterLeaseHolder(datastorePath))?.record?.role,
          role,
        );
      } finally {
        await closeV3Datastores();
      }
    });
  }
});

const CLOSE_PHASES = [
  "feed_stop",
  "compact",
  "sync",
  "retire_queued",
  "dropped_work",
  "dirty_names",
  "stores",
  "releases",
];

Deno.test("closeV3Datastores: one span carries each teardown phase's duration as an attribute, with no child span per phase", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    await holdV3Writer(config, repoDir);
    v3DatastoreFor(repoDir, config);
    await withCapturedSpans(async (spans) => {
      await closeV3Datastores();
      assertEquals(
        spans.filter((span) =>
          span.name.startsWith("swamp.datastore.v3.close.")
        ).map((span) => span.name),
        [],
      );
      const { attributes } = findSpan(spans, "swamp.datastore.v3.close");
      for (const phase of CLOSE_PHASES) {
        const ms = attributes[`swamp.datastore.v3.close.${phase}_ms`];
        assert(typeof ms === "number" && ms >= 0, `${phase}_ms is ${ms}`);
      }
      assertEquals(attributes["swamp.datastore.v3.close.datastores"], 1);
      // the writer's own release and its teardown section's
      assertEquals(attributes["swamp.datastore.v3.close.releases"], 2);
      for (
        const name of ["syncs", "dropped_work", "retiring", "dirty_checkouts"]
      ) {
        assertEquals(
          typeof attributes[`swamp.datastore.v3.close.${name}`],
          "number",
        );
      }
    });
  });
});

Deno.test("closeV3Datastores: a close that fails marks its span an error and still records the phases it ran", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    await holdV3Writer(config, repoDir);
    const handle = v3DatastoreFor(repoDir, config);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      throw new Error("the store would not close");
    };
    await withCapturedSpans(async (spans) => {
      await assertRejects(
        () => closeV3Datastores(),
        Error,
        "the store would not close",
      );
      const span = findSpan(spans, "swamp.datastore.v3.close");
      assertEquals(span.status.code, SpanStatusCode.ERROR);
      for (const phase of CLOSE_PHASES) {
        assertEquals(
          typeof span.attributes[`swamp.datastore.v3.close.${phase}_ms`],
          "number",
        );
      }
    });
  });
});

Deno.test("holdV3Writer: a hostname change while the writer runs still removes its own checkout record (swamp-club#3801)", async () => {
  // the whole-command hold a bucket writer takes
  using _wholeCommand = wholeCommandHoldForTesting();
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    await holdV3Writer(config, repoDir);
    const sidecar = join(datastorePath, "_control", "writer.checkout.json");
    // As if the machine was renamed after the record was written (a DHCP
    // renewal on macOS): the record names the old hostname. The process
    // identity it recorded is the one this process still holds.
    const record = JSON.parse(await Deno.readTextFile(sidecar));
    await Deno.writeTextFile(
      sidecar,
      JSON.stringify({ ...record, hostname: "Previous-Name.local" }),
    );
    v3DatastoreFor(repoDir, config);
    await closeV3Datastores();
    await assertRejects(() => Deno.stat(sidecar), Deno.errors.NotFound);
  });
});

async function withAnotherWriter(
  dir: string,
): Promise<{
  readonly datastorePath: string;
  readonly repoDir: string;
  commit(name: string): Promise<void>;
  materialised(repo: string, name: string): Promise<boolean>;
}> {
  const datastorePath = join(dir, "datastore");
  await initializeV3Datastore(datastorePath, "test");
  const repoDir = join(dir, "repo");
  await Deno.mkdir(repoDir);
  const otherPid = Deno.ppid;
  await plantV3WriterLease(datastorePath, { pid: otherPid });
  await Deno.writeTextFile(
    join(datastorePath, "_control", "writer.checkout.json"),
    JSON.stringify({
      repoDir: await Deno.realPath(repoDir),
      hostname: Deno.hostname(),
      pid: otherPid,
    }),
  );
  return {
    datastorePath,
    repoDir,
    async commit(name) {
      const writer = openV3Datastore({
        repoDir: join(dir, "writer"),
        datastorePath,
      });
      try {
        const engine = writer.engineFor(() => Promise.resolve(), () => {
          throw new Error("no run repository needed");
        });
        await engine.runRoot({}, async () => {
          const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
          await unit.stageOps([
            new AutoDefinitionChanges(crypto.randomUUID()).write(
              recordKeyOf(["auto-definitions", `${name}.yaml`]),
              new TextEncoder().encode(name),
            ),
          ]);
          await unit.commit();
        });
      } finally {
        await writer.close();
      }
    },
    materialised: (repo, name) =>
      Deno.stat(swampPath(repo, "auto-definitions", `${name}.yaml`)).then(
        () => true,
        () => false,
      ),
  };
}

Deno.test("v3RepositoryFactoryConfig: a writer's first catch-up of a fresh checkout is a net replay that ends as a full replay would (swamp-club#3803)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const writer = openV3Datastore({
      repoDir: join(dir, "writer"),
      datastorePath,
    });
    try {
      const engine = writer.engineFor(() => Promise.resolve(), () => {
        throw new Error("no run repository needed");
      });
      for (const [name, text] of [["x", "one"], ["x", "two"], ["y", "y"]]) {
        await engine.runRoot({}, async () => {
          const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
          await unit.stageOps([
            new AutoDefinitionChanges(crypto.randomUUID()).write(
              recordKeyOf(["auto-definitions", `${name}.yaml`]),
              new TextEncoder().encode(text),
            ),
          ]);
          await unit.commit();
        });
      }
    } finally {
      await writer.close();
    }
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    await holdV3Writer(config, repoDir);
    try {
      await withCapturedSpans(async (spans) => {
        await v3RepositoryFactoryConfig(repoDir, config);
        const catchUp = spans.find((span) =>
          span.name === "swamp.datastore.v3.readmodel.catchup" &&
          (span.attributes["swamp.datastore.v3.commits"] as number) > 0
        );
        assertEquals(
          catchUp?.attributes["swamp.datastore.v3.writes_skipped"],
          1,
        );
      });
      const read = (name: string) =>
        Deno.readTextFile(
          swampPath(repoDir, "auto-definitions", `${name}.yaml`),
        );
      assertEquals(await read("x"), "two");
      assertEquals(await read("y"), "y");
    } finally {
      await closeV3Datastores();
    }
  });
});

Deno.test("v3RepositoryFactoryConfig: a reader in the checkout another process writes does not catch up once its read model is complete", async () => {
  await withTempDir(async (dir) => {
    const env = await withAnotherWriter(dir);
    const config = { type: "filesystem" as const, path: env.datastorePath };
    await env.commit("x");
    const handle = openV3Datastore({
      repoDir: env.repoDir,
      datastorePath: env.datastorePath,
    });
    try {
      await handle.catchUp();
    } finally {
      await handle.close();
    }
    assertEquals(await env.materialised(env.repoDir, "x"), true);
    await env.commit("y");

    await v3RepositoryFactoryConfig(env.repoDir, config);
    assertEquals(
      await env.materialised(env.repoDir, "y"),
      false,
      "the written checkout was not caught up",
    );

    const other = join(dir, "elsewhere");
    await v3RepositoryFactoryConfig(other, config);
    assertEquals(await env.materialised(other, "y"), true);
  });
});

Deno.test("v3RepositoryFactoryConfig: a reader in the checkout another process writes finishes a catch-up that never completed, rather than read its files half applied (swamp-club#3803)", async () => {
  await withTempDir(async (dir) => {
    const env = await withAnotherWriter(dir);
    await env.commit("x");
    await v3RepositoryFactoryConfig(env.repoDir, {
      type: "filesystem",
      path: env.datastorePath,
    });
    assertEquals(await env.materialised(env.repoDir, "x"), true);
  });
});

Deno.test("v3RepositoryFactoryConfig: a reader waits no longer than the lock timeout for another process's catch-up, then fails without reading (swamp-club#3803)", async () => {
  await withTempDir(async (dir) => {
    const env = await withAnotherWriter(dir);
    await env.commit("x");
    const stateDir = readModelStateDir(env.repoDir);
    await Deno.mkdir(stateDir, { recursive: true });
    const held = await Deno.open(join(stateDir, READ_MODEL_LOCK_FILE), {
      read: true,
      write: true,
      create: true,
    });
    try {
      await held.lock(true);
      const error = await withMockedEnv(
        { [LOCK_TIMEOUT_ENV_VAR]: "300" },
        () =>
          assertRejects(
            () =>
              v3RepositoryFactoryConfig(env.repoDir, {
                type: "filesystem",
                path: env.datastorePath,
              }),
            ReadModelBusyError,
          ),
      );
      assertEquals(error.code, READ_MODEL_BUSY_CODE);
      assertEquals(await env.materialised(env.repoDir, "x"), false);
    } finally {
      held.close();
    }
    await closeV3Datastores();
  });
});

Deno.test("v3RepositoryFactoryConfig: a reader catches up when the recorded writer on this host is gone, whatever its TTL (swamp-club#3299)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    const otherPid = 99_999_999;
    await plantV3WriterLease(datastorePath, { pid: otherPid });
    await Deno.writeTextFile(
      join(datastorePath, "_control", "writer.checkout.json"),
      JSON.stringify({
        repoDir: await Deno.realPath(repoDir),
        hostname: Deno.hostname(),
        pid: otherPid,
      }),
    );
    const key = recordKeyOf(["auto-definitions", "x.yaml"]);
    const writer = openV3Datastore({
      repoDir: join(dir, "writer"),
      datastorePath,
    });
    try {
      const hook = () => Promise.resolve();
      const engine = writer.engineFor(hook, () => {
        throw new Error("no run repository needed");
      });
      await engine.runRoot({}, async () => {
        const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
        await unit.stageOps([
          new AutoDefinitionChanges(crypto.randomUUID()).write(
            key,
            new TextEncoder().encode("x"),
          ),
        ]);
        await unit.commit();
      });
    } finally {
      await writer.close();
    }
    const materialised = (repo: string) =>
      Deno.stat(swampPath(repo, "auto-definitions", "x.yaml")).then(
        () => true,
        () => false,
      );

    await v3RepositoryFactoryConfig(repoDir, {
      type: "filesystem",
      path: datastorePath,
    });
    assertEquals(
      await materialised(repoDir),
      true,
      "the checkout of a gone writer catches up",
    );
  });
});

Deno.test("collectChunksQuietly: a failing sweep is logged, not thrown", async () => {
  await collectChunksQuietly({
    datastorePath: "/fake",
    collectChunks: () => Promise.reject(new Error("disk gone")),
  } as unknown as V3Datastore);
});

Deno.test("collectChunksQuietly: a deferred collection is said once at info, then at debug (swamp-club#3491)", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["datastore", "v3"],
        lowestLevel: "debug",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    // Unique per run, so --repeats exercises the first sweep again.
    const datastorePath = `/fake-${crypto.randomUUID()}`;
    const handle = {
      datastorePath,
      collectChunks: () =>
        Promise.reject(
          new V3ChunkCollectionDeferredError(
            datastorePath,
            "replication lineage 000000000005 may still be restored",
          ),
        ),
    } as unknown as V3Datastore;
    await collectChunksQuietly(handle);
    await collectChunksQuietly(handle);
    const levels = records.filter((record) =>
      record.message.map(String).join("").includes("000000000005")
    ).map((record) => record.level);
    assertEquals(levels, ["info", "debug"]);
  } finally {
    await reset();
  }
});

Deno.test("V3MaintenanceTimer: a real v3 datastore's chunks are swept by serve's timer", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const orphan = join(
      datastorePath,
      "_blobs",
      "_default",
      "sha256",
      "ab",
      "ab".repeat(32),
    );
    await Deno.mkdir(join(orphan, ".."), { recursive: true });
    await Deno.writeTextFile(orphan, "orphan");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await Deno.utime(orphan, old, old);
    const handle = v3DatastoreFor(join(dir, "repo"), {
      type: "filesystem",
      path: datastorePath,
    });
    const timer = new V3MaintenanceTimer(handle, 60_000);
    timer.tick();
    await timer.runExclusive(() => Promise.resolve());
    await timer.stop();
    await assertRejects(() => Deno.stat(orphan), Deno.errors.NotFound);
  });
});

Deno.test("v3RepositoryFactoryConfig: a reader reaching the writer's checkout through a symlink still skips catch-up", async () => {
  if (Deno.build.os === "windows") return;
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const realRepo = join(dir, "repo");
    await Deno.mkdir(swampPath(realRepo, "_read_model_v3"), {
      recursive: true,
    });
    await completeReadModel(realRepo, datastorePath);
    const linkedRepo = join(dir, "repo-link");
    await Deno.symlink(realRepo, linkedRepo, { type: "dir" });
    const otherPid = Deno.ppid;
    await plantV3WriterLease(datastorePath, { pid: otherPid });
    await Deno.writeTextFile(
      join(datastorePath, "_control", "writer.checkout.json"),
      JSON.stringify({
        repoDir: await Deno.realPath(realRepo),
        hostname: Deno.hostname(),
        pid: otherPid,
      }),
    );
    await commitOneDefinition(datastorePath, join(dir, "writer"));
    await v3RepositoryFactoryConfig(linkedRepo, {
      type: "filesystem",
      path: datastorePath,
    });
    assertEquals(
      await Deno.stat(swampPath(realRepo, "auto-definitions", "x.yaml"))
        .then(() => true, () => false),
      false,
    );
  });
});

Deno.test("holdV3Writer: a live Phase 3 writer refuses the lease before commits.db is migrated", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const db = new DatabaseSync(join(datastorePath, "commits.db"));
    db.exec("DROP TABLE writer_fence");
    db.exec("PRAGMA user_version=3");
    db.close();
    const legacy = new FileLock(datastorePath, {
      lockKey: V3_LEGACY_WRITER_LOCK_KEY,
    });
    await legacy.acquire();
    try {
      await assertRejects(
        () =>
          holdV3Writer(
            { type: "filesystem", path: datastorePath },
            join(dir, "repo"),
          ),
        V3WriterBusyError,
      );
    } finally {
      await legacy.release();
      await closeV3Datastores();
    }
    const check = new DatabaseSync(join(datastorePath, "commits.db"));
    try {
      assertEquals(
        (check.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }).user_version,
        3,
      );
    } finally {
      check.close();
    }
  });
});

Deno.test("v3RepositoryFactoryConfig: a writing process catches up once, not again for a later context", async () => {
  // the whole-command hold a bucket writer takes
  using _wholeCommand = wholeCommandHoldForTesting();
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    await holdV3Writer(config, repoDir);
    await v3RepositoryFactoryConfig(repoDir, config);
    // A commit lands after the first catch-up (another writer cannot exist,
    // so this stands in for this process's own commit).
    await commitOneDefinition(datastorePath, join(dir, "writer"));
    await v3RepositoryFactoryConfig(repoDir, config);
    assertEquals(
      await Deno.stat(swampPath(repoDir, "auto-definitions", "x.yaml"))
        .then(() => true, () => false),
      false,
      "the second context did not replay the commit",
    );
  });
});

async function commitOneDefinition(
  datastorePath: string,
  writerRepo: string,
): Promise<void> {
  const writer = openV3Datastore({
    repoDir: writerRepo,
    datastorePath,
    writerFence: () => v3WriterFence(datastorePath),
  });
  try {
    const engine = writer.engineFor(() => Promise.resolve(), () => {
      throw new Error("no run repository needed");
    });
    await engine.runRoot({}, async () => {
      const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
      await unit.stageOps([
        new AutoDefinitionChanges(crypto.randomUUID()).write(
          recordKeyOf(["auto-definitions", "x.yaml"]),
          new TextEncoder().encode("x"),
        ),
      ]);
      await unit.commit();
    });
  } finally {
    await writer.close();
  }
}

async function commitFromElsewhere(
  dir: string,
  datastorePath: string,
): Promise<void> {
  const writer = openV3Datastore({
    repoDir: join(dir, "writer"),
    datastorePath,
  });
  try {
    const engine = writer.engineFor(() => Promise.resolve(), () => {
      throw new Error("no run repository needed");
    });
    await engine.runRoot({}, async () => {
      const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
      await unit.stageOps([
        new AutoDefinitionChanges(crypto.randomUUID()).write(
          recordKeyOf(["auto-definitions", "x.yaml"]),
          new TextEncoder().encode("x"),
        ),
      ]);
      await unit.commit();
    });
  } finally {
    await writer.close();
  }
}

function caughtUp(repoDir: string): Promise<boolean> {
  return Deno.stat(swampPath(repoDir, "auto-definitions", "x.yaml")).then(
    () => true,
    () => false,
  );
}

async function plantSidecar(
  datastorePath: string,
  repoDir: string,
  writer: { pid: number; process: ProcessIdentity; fence: number },
): Promise<void> {
  await Deno.writeTextFile(
    join(datastorePath, "_control", "writer.checkout.json"),
    JSON.stringify({
      repoDir: await Deno.realPath(repoDir),
      hostname: Deno.hostname(),
      ...writer,
    }),
  );
}

async function withUncaughtCheckout(
  fn: (
    paths: { dir: string; datastorePath: string; repoDir: string },
  ) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    await fn({ dir, datastorePath, repoDir });
  });
}

async function completeReadModel(
  repoDir: string,
  datastorePath: string,
): Promise<void> {
  const handle = openV3Datastore({ repoDir, datastorePath });
  try {
    await handle.catchUp();
  } finally {
    await handle.close();
  }
}

const config = (datastorePath: string) => ({
  type: "filesystem" as const,
  path: datastorePath,
});

Deno.test("v3RepositoryFactoryConfig: a reader does not catch up over a live writer on this kernel past its TTL (swamp-club#3564)", async () => {
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    await completeReadModel(repoDir, datastorePath);
    const planted = await plantV3WriterLease(datastorePath, {
      pid: Deno.ppid,
      acquiredAt: new Date(Date.now() - 600_000),
      ttlMs: 30_000,
    });
    await plantSidecar(datastorePath, repoDir, {
      pid: Deno.ppid,
      process: await thisKernelIdentity(),
      fence: planted.fence,
    });
    await commitFromElsewhere(dir, datastorePath);
    await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
    assertEquals(await caughtUp(repoDir), false);
  });
});

Deno.test("v3RepositoryFactoryConfig: a writer this process cannot judge is protected until a higher fence, then the reader's recovery fences it first (swamp-club#3564)", async () => {
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    await completeReadModel(repoDir, datastorePath);
    const kernel = await thisKernelIdentity();
    const elsewhere = { ...kernel, host: `${kernel.host}#pid:[4026532999]` };
    const planted = await plantV3WriterLease(datastorePath, {
      pid: 4242,
      process: elsewhere,
    });
    await plantSidecar(datastorePath, repoDir, {
      pid: 4242,
      process: elsewhere,
      fence: planted.fence,
    });
    await commitFromElsewhere(dir, datastorePath);
    await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
    assertEquals(await caughtUp(repoDir), false);
    await closeV3Datastores();

    const expired = await plantV3WriterLease(datastorePath, {
      pid: 4242,
      process: elsewhere,
      acquiredAt: new Date(Date.now() - 600_000),
      ttlMs: 30_000,
    });
    await plantSidecar(datastorePath, repoDir, {
      pid: 4242,
      process: elsewhere,
      fence: expired.fence,
    });
    await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
    assertEquals(await caughtUp(repoDir), false);
    await closeV3Datastores();

    // Its marker, which a writer leaves while it writes: the reader's
    // recovery takes the lease, raising the fence the writer would commit
    // under, and only then catches up.
    await Deno.mkdir(join(writerMarkerPath(repoDir), ".."), {
      recursive: true,
    });
    await Deno.writeTextFile(
      writerMarkerPath(repoDir),
      JSON.stringify({
        hostname: Deno.hostname(),
        pid: 4242,
        process: elsewhere,
        since: 0,
      }),
    );
    await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
    assertEquals(await caughtUp(repoDir), true);
    const stalled = openV3Datastore({ repoDir, datastorePath });
    try {
      assert((stalled.commitStore.writerFence() ?? 0) > expired.fence);
    } finally {
      await stalled.close();
    }
  });
});

Deno.test("v3RepositoryFactoryConfig: a force-released fence keeps its live writer's checkout protected until a higher fence (swamp-club#3564)", async () => {
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    await completeReadModel(repoDir, datastorePath);
    const planted = await plantV3WriterLease(datastorePath, { pid: Deno.ppid });
    await plantSidecar(datastorePath, repoDir, {
      pid: Deno.ppid,
      process: await thisKernelIdentity(),
      fence: planted.fence,
    });
    await commitFromElsewhere(dir, datastorePath);
    const handle = v3WriterLockHandle(datastorePath);
    assert(await handle.forceRelease((await handle.inspect())!.nonce!));
    assertEquals(await handle.inspect(), null);
    await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
    assertEquals(await caughtUp(repoDir), false);
  });
});

Deno.test("holdV3Writer: serve's retake of a lost hold records its checkout under the new fence (swamp-club#3564)", async () => {
  await withUncaughtCheckout(async ({ datastorePath, repoDir }) => {
    const sidecar = join(datastorePath, "_control", "writer.checkout.json");
    const recordedFence = async () =>
      JSON.parse(await Deno.readTextFile(sidecar)).fence;
    await holdV3Writer(config(datastorePath), repoDir, { retakeLost: true });
    assertEquals(await recordedFence(), 1);
    const handle = v3WriterLockHandle(datastorePath);
    assert(await handle.forceRelease((await handle.inspect())!.nonce!));
    await assertRejects(
      () => checkV3WriterLease(datastorePath),
      WriterFencedError,
    );
    const release = await acquireV3WriterLock(datastorePath);
    try {
      assertEquals(v3WriterFence(datastorePath), 2);
      assertEquals(await recordedFence(), 2);
    } finally {
      await release();
    }
  });
});

Deno.test("holdV3Writer: a first hold's recovery records a span per step, so the window before the read model's recovery is never unattributed", async () => {
  await withUncaughtCheckout(async ({ datastorePath, repoDir }) => {
    await withCapturedSpans(async (spans) => {
      await holdV3Writer(config(datastorePath), repoDir);
      const parent = findSpan(spans, "swamp.datastore.v3.recover_and_mark");
      for (
        const step of ["open", "outbox", "interrupted_writer"]
      ) {
        assert(
          isChildOf(
            findSpan(spans, `swamp.datastore.v3.recover_and_mark.${step}`),
            parent,
          ),
          step,
        );
      }
    });
  });
});

Deno.test("tryAcquireV3WriterLock: a read-only recovery's hold records no writer checkout", async () => {
  await withUncaughtCheckout(async ({ datastorePath }) => {
    const release = await tryAcquireV3WriterLock(datastorePath);
    assert(release !== undefined);
    await release();
    await assertRejects(
      () => Deno.stat(join(datastorePath, "_control", "writer.checkout.json")),
      Deno.errors.NotFound,
    );
  });
});

Deno.test("holdV3Writer: a fenced command's retention pass does not join its lost hold, and its close leaves the new writer's checkout record (swamp-club#3564)", async () => {
  // the whole-command hold a bucket writer takes
  using _wholeCommand = wholeCommandHoldForTesting();
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    const sidecar = join(datastorePath, "_control", "writer.checkout.json");
    await holdV3Writer(config(datastorePath), repoDir);
    const handle = v3WriterLockHandle(datastorePath);
    assert(await handle.forceRelease((await handle.inspect())!.nonce!));
    const otherCheckout = join(dir, "other");
    await Deno.mkdir(otherCheckout);
    const other = await plantV3WriterLease(datastorePath, { pid: Deno.ppid });
    await plantSidecar(datastorePath, otherCheckout, {
      pid: Deno.ppid,
      process: await thisKernelIdentity(),
      fence: other.fence,
    });
    const before = await Deno.readTextFile(sidecar);
    await assertRejects(
      () => holdV3Writer(config(datastorePath), repoDir),
      WriterFencedError,
    );
    assertEquals(await Deno.readTextFile(sidecar), before);
    await closeV3Datastores();
    assertEquals(await Deno.readTextFile(sidecar), before);
  });
});

Deno.test("v3RepositoryFactoryConfig: a writer whose boot id cannot be read still catches up its own checkout (swamp-club#3564)", async () => {
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    // Linux or macOS with no readable boot id: every record, this
    // process's own sidecar included, is one liveness cannot place.
    const { bootId: _, ...noBoot } = (await localProcess()).identity;
    setLocalProcessForTesting({
      pid: Deno.pid,
      identity: noBoot,
      probe: probeProcess,
      bootIdRequired: true,
    });
    try {
      await commitFromElsewhere(dir, datastorePath);
      await holdV3Writer(config(datastorePath), repoDir);
      await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
      assertEquals(await caughtUp(repoDir), true);
    } finally {
      setLocalProcessForTesting(undefined);
    }
  });
});

Deno.test("v3RepositoryFactoryConfig: a reserved namespace is refused with the v3 way off it (swamp-club#3691)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    for (const namespace of ["data", "vault"]) {
      const error = await assertRejects(
        () =>
          v3RepositoryFactoryConfig(repoDir, {
            type: "filesystem",
            path: datastorePath,
            namespace,
          }),
        UserError,
        `Namespace "${namespace}" has the same name as a datastore layout directory`,
      );
      assert(
        error.message.includes("new, empty v3 datastore"),
        error.message,
      );
      assert(
        !error.message.includes("swamp datastore namespace set"),
        "v3 refuses namespace set, so the remedy cannot name it",
      );
      assertEquals(error.code, V3_RESERVED_NAMESPACE_CODE);
    }
    assertEquals(
      await Deno.stat(swampPath(repoDir, "_read_model_v3")).then(
        () => true,
        () => false,
      ),
      false,
    );
  });
});

Deno.test("holdV3Writer: a reserved namespace is refused before the writer lock or recovery (swamp-club#3691)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    const reserved = {
      type: "filesystem" as const,
      path: datastorePath,
      namespace: "vault",
    };
    await assertRejects(
      () => holdV3Writer(reserved, repoDir),
      UserError,
      'Namespace "vault"',
    );
    assertEquals(holdsV3WriterLock(datastorePath), false);
  });
});

Deno.test("v3RepositoryFactoryConfig: a .swamp/data linking out of .swamp is refused at open (swamp-club#3691)", async () => {
  if (Deno.build.os === "windows") return;
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    const outside = join(dir, "elsewhere");
    await Deno.mkdir(outside);
    await Deno.mkdir(swampPath(repoDir), { recursive: true });
    await Deno.symlink(outside, swampPath(repoDir, "data"), { type: "dir" });
    await assertRejects(
      () => v3RepositoryFactoryConfig(repoDir, config(datastorePath)),
      UserError,
      `${swampPath(repoDir, "data")} resolves to ${await Deno.realPath(
        outside,
      )}, outside`,
    );
    await assertRejects(
      () => holdV3Writer(config(datastorePath), repoDir),
      UserError,
      "Replace",
    );
    assertEquals(holdsV3WriterLock(datastorePath), false);
    assertEquals([...Deno.readDirSync(outside)], []);
  });
});

Deno.test("v3RepositoryFactoryConfig: a link out of a namespace's cache root is refused, one inside .swamp is not (swamp-club#3691)", async () => {
  if (Deno.build.os === "windows") return;
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    const outside = join(dir, "elsewhere");
    await Deno.mkdir(outside);
    const inside = swampPath(repoDir, "data-real");
    await Deno.mkdir(inside, { recursive: true });
    await Deno.symlink(inside, swampPath(repoDir, "data"), { type: "dir" });
    await commitFromElsewhere(dir, datastorePath);
    await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
    assertEquals(await caughtUp(repoDir), true);
    await closeV3Datastores();
    await Deno.mkdir(swampPath(repoDir, "team-a"), { recursive: true });
    await Deno.symlink(outside, swampPath(repoDir, "team-a", "outputs"), {
      type: "dir",
    });
    const escaped = await assertRejects(
      () =>
        v3RepositoryFactoryConfig(repoDir, {
          ...config(datastorePath),
          namespace: "team-a",
        }),
      UserError,
      swampPath(repoDir, "team-a", "outputs"),
    );
    assertEquals(escaped.code, V3_CACHE_ROOT_ESCAPE_CODE);
  });
});

Deno.test("v3RepositoryFactoryConfig: a solo-root link out of .swamp in a subdirectory the checkout leaves out is not refused (swamp-club#3691)", async () => {
  if (Deno.build.os === "windows") return;
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    const outside = join(dir, "elsewhere");
    await Deno.mkdir(outside);
    await Deno.mkdir(swampPath(repoDir), { recursive: true });
    await Deno.symlink(outside, swampPath(repoDir, "data"), { type: "dir" });
    await v3RepositoryFactoryConfig(repoDir, {
      ...config(datastorePath),
      directories: ["auto-definitions"],
    });
  });
});

const FOREIGN_KEY = "data/test/model/m-1/state/1/raw";

async function plant(root: string, key: string, text: string): Promise<void> {
  const path = join(root, ...key.split("/"));
  await Deno.mkdir(join(path, ".."), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function alphaFetcher(
  dir: string,
  config: { namespace?: string; exclude?: string[] } = { namespace: "alpha" },
) {
  const datastorePath = join(dir, "datastore");
  await initializeV3Datastore(datastorePath, "test");
  const repoDir = join(dir, "alpha");
  await Deno.mkdir(repoDir);
  const factory = await v3RepositoryFactoryConfig(repoDir, {
    type: "filesystem",
    path: datastorePath,
    ...config,
  });
  const fetcher = factory.fetchForeignContent;
  assert(fetcher !== undefined, "the v3 context has a foreign fetcher");
  return { fetcher, swamp: swampPath(repoDir) };
}

const text = (bytes: Uint8Array | null) =>
  bytes === null ? null : new TextDecoder().decode(bytes);

Deno.test("v3RepositoryFactoryConfig: the foreign fetcher reads another namespace's cache root, never the checkout's own, and reads the solo namespace (swamp-club#3691)", async () => {
  await withTempDir(async (dir) => {
    const { fetcher, swamp } = await alphaFetcher(dir);
    assertEquals(fetcher.readsSoloNamespace, true);
    await plant(join(swamp, "alpha"), FOREIGN_KEY, '{"who":"alpha"}');
    await plant(join(swamp, "beta"), FOREIGN_KEY, '{"who":"beta"}');
    await plant(swamp, FOREIGN_KEY, '{"who":"solo"}');

    assertEquals(text(await fetcher("beta", FOREIGN_KEY)), '{"who":"beta"}');
    assertEquals(text(await fetcher("", FOREIGN_KEY)), '{"who":"solo"}');
    assertEquals(await fetcher("gamma", FOREIGN_KEY), null, "absent file");
  });
});

Deno.test("v3RepositoryFactoryConfig: the foreign fetcher refuses reserved namespaces and paths that leave the namespace's tree (swamp-club#3691)", async () => {
  await withTempDir(async (dir) => {
    const { fetcher, swamp } = await alphaFetcher(dir);
    await plant(join(swamp, "data"), FOREIGN_KEY, "solo tier");
    await plant(join(swamp, "beta"), "data/x", "x");

    assertEquals(await fetcher("data", FOREIGN_KEY), null);
    for (
      const [namespace, relPath] of [
        ["..", FOREIGN_KEY],
        ["a/b", FOREIGN_KEY],
        ["beta", "data/../data/x"],
        ["beta", "../beta/data/x"],
        ["beta", "/data/x"],
        ["beta", "data//x"],
        ["beta", "data\\x"],
      ]
    ) {
      assertEquals(
        await fetcher(namespace, relPath),
        null,
        `${namespace}:${relPath}`,
      );
    }
    assertEquals(text(await fetcher("beta", "data/x")), "x");
  });
});

Deno.test("v3RepositoryFactoryConfig: the foreign fetcher refuses a solo key this checkout's directories leave out, which is a local file there (swamp-club#3691)", async () => {
  await withTempDir(async (dir) => {
    const { fetcher, swamp } = await alphaFetcher(dir, {
      namespace: "alpha",
      exclude: ["data/test/model/m-1/**"],
    });
    await plant(swamp, FOREIGN_KEY, "local");
    await plant(join(swamp, "beta"), FOREIGN_KEY, "beta");

    assertEquals(await fetcher("", FOREIGN_KEY), null);
    assertEquals(text(await fetcher("beta", FOREIGN_KEY)), "beta");
  });
});

Deno.test({
  name:
    "v3RepositoryFactoryConfig: the foreign fetcher refuses a path a symlink takes outside the namespace's cache root (swamp-club#3691)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const { fetcher, swamp } = await alphaFetcher(dir);
      const outside = join(dir, "outside");
      await plant(outside, "state/1/raw", "outside");
      await Deno.mkdir(join(swamp, "beta", "data", "test", "model", "m-1"), {
        recursive: true,
      });
      await Deno.symlink(
        join(outside, "state"),
        join(swamp, "beta", "data", "test", "model", "m-1", "state"),
        { type: "dir" },
      );

      assertEquals(await fetcher("beta", FOREIGN_KEY), null);
    });
  },
});

async function failingControlPlaneProvider(
  failure: () => Error,
): Promise<DatastoreProvider> {
  const remote = createInMemoryRemote({
    controlPlane: true,
    storage: true,
    replicaTarget: {
      type: "s3",
      bucket: "team-bucket",
      prefix: "",
      region: "us-east-1",
    },
    replicaPaths: true,
  });
  const store = remote.datastoreControlPlaneStore!();
  const seeded = store.put(
    "datastore-format",
    new TextEncoder().encode('{"format":3,"minReaderFormat":3}'),
  );
  const failing = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (
        !["put", "putIfAbsent", "delete"].includes(String(property))
      ) {
        return value.bind(target);
      }
      return () => Promise.reject(failure());
    },
  });
  await seeded;
  return {
    createLock: () => {
      throw new Error("not used");
    },
    createVerifier: () => {
      throw new Error("not used");
    },
    resolveDatastorePath: (repoDir) => join(repoDir, ".swamp"),
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => failing,
    storage: () => remote.storage!(),
    replicaTarget: () => remote.replicaTarget!(),
    replicaPaths: () => remote.replicaPaths!(),
  };
}

const BUCKET_CONFIG: CustomDatastoreConfig = {
  type: "@test/bucket",
  config: {},
  datastorePath: "/unused",
  format: 3,
};

Deno.test("holdV3Writer: a datastore whose storage cannot be reached while the lease is taken fails with the storage-unreachable code (swamp-club#3802)", async () => {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir, { recursive: true });
    try {
      const location = bindV3BucketDatastore(
        repoDir,
        { ...BUCKET_CONFIG },
        await failingControlPlaneProvider(() =>
          new Error("S3 putObjectConditional failed key=_control/writer/x", {
            cause: Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET",
            }),
          })
        ),
        { platform: { os: "linux", arch: "x86_64" } },
      );
      const error = await assertRejects(
        () => holdV3Writer(location, repoDir),
        V3StorageUnreachableError,
      );
      assertEquals(error.code, V3_STORAGE_UNREACHABLE_CODE);
      assertStringIncludes(error.message, "nothing was changed");
      assertStringIncludes(error.message, "putObjectConditional");
    } finally {
      resetV3BucketBindingsForTesting();
    }
  });
});

Deno.test("holdV3Writer: a storage failure that is not a network failure keeps its own error (swamp-club#3802)", async () => {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir, { recursive: true });
    try {
      const location = bindV3BucketDatastore(
        repoDir,
        { ...BUCKET_CONFIG },
        await failingControlPlaneProvider(() =>
          new Error("HTTP 403 forbidden")
        ),
        { platform: { os: "linux", arch: "x86_64" } },
      );
      const error = await assertRejects(
        () => holdV3Writer(location, repoDir),
        Error,
        "HTTP 403 forbidden",
      );
      assert(!(error instanceof V3StorageUnreachableError));
    } finally {
      resetV3BucketBindingsForTesting();
    }
  });
});

Deno.test({
  name:
    "holdV3Writer: a lease release that fails after the hold's restore failed never replaces the error getting ready failed with (swamp-club#3802)",
  // Litestream replication needs a Unix user id.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const repoDir = join(dir, "repo");
      await Deno.mkdir(repoDir, { recursive: true });
      const remote = createInMemoryRemote({
        controlPlane: true,
        storage: true,
        replicaTarget: {
          type: "s3",
          bucket: "team-bucket",
          prefix: "",
          region: "us-east-1",
        },
        replicaPaths: true,
      });
      const store = remote.datastoreControlPlaneStore!();
      await store.put(
        "datastore-format",
        new TextEncoder().encode('{"format":3,"minReaderFormat":3}'),
      );
      let releases = 0;
      const cut = new Proxy(store, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          if (property !== "putIfAbsent") return value.bind(target);
          return (key: string, ...rest: unknown[]) => {
            if (key.includes("released")) {
              releases++;
              return Promise.reject(
                new Error(`S3 putObjectConditional failed key=${key}`, {
                  cause: Object.assign(new Error("read ECONNRESET"), {
                    code: "ECONNRESET",
                  }),
                }),
              );
            }
            if (key.startsWith("writer/")) {
              return value.apply(target, [key, ...rest]);
            }
            return Promise.reject(new Error("HTTP 412 lineage refused"));
          };
        },
      });
      try {
        const location = bindV3BucketDatastore(
          repoDir,
          { ...BUCKET_CONFIG },
          {
            createLock: () => {
              throw new Error("not used");
            },
            createVerifier: () => {
              throw new Error("not used");
            },
            resolveDatastorePath: (repo) => join(repo, ".swamp"),
            datastoreWideLease: true,
            datastoreControlPlaneStore: () => cut,
            storage: () => remote.storage!(),
            replicaTarget: () => remote.replicaTarget!(),
            replicaPaths: () => remote.replicaPaths!(),
          },
          { platform: { os: "linux", arch: "x86_64" } },
        );
        const error = await assertRejects(() =>
          holdV3Writer(location, repoDir)
        );
        assertEquals(releases, 1, "the release was attempted");
        assert(error instanceof Error, String(error));
        assertStringIncludes(error.message, "HTTP 412 lineage refused");
        assert(
          !error.message.includes("putObjectConditional failed"),
          error.message,
        );
      } finally {
        resetV3BucketBindingsForTesting();
      }
    });
  },
});

async function holdCutOffWhileRecordingLineage(
  ownerCheck: V3OwnerCheck,
): Promise<void> {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir, { recursive: true });
    const remote = createInMemoryRemote({
      controlPlane: true,
      storage: true,
      replicaTarget: {
        type: "s3",
        bucket: "team-bucket",
        prefix: "",
        region: "us-east-1",
      },
      replicaPaths: true,
    });
    const store = remote.datastoreControlPlaneStore!();
    await store.put(
      "datastore-format",
      new TextEncoder().encode('{"format":3,"minReaderFormat":3}'),
    );
    const cut = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property !== "putIfAbsent") return value.bind(target);
        return (key: string, ...rest: unknown[]) =>
          key.startsWith("lineage/")
            ? Promise.reject(
              new Error(`S3 putObjectConditional failed key=${key}`, {
                cause: Object.assign(new Error("read ECONNRESET"), {
                  code: "ECONNRESET",
                }),
              }),
            )
            : value.apply(target, [key, ...rest]);
      },
    });
    try {
      const location = bindV3BucketDatastore(
        repoDir,
        { ...BUCKET_CONFIG },
        {
          createLock: () => {
            throw new Error("not used");
          },
          createVerifier: () => {
            throw new Error("not used");
          },
          resolveDatastorePath: (repo) => join(repo, ".swamp"),
          datastoreWideLease: true,
          datastoreControlPlaneStore: () => cut,
          storage: () => remote.storage!(),
          replicaTarget: () => remote.replicaTarget!(),
          replicaPaths: () => remote.replicaPaths!(),
        },
        { platform: { os: "linux", arch: "x86_64" } },
      );
      await assertRejects(
        () => holdV3Writer(location, repoDir, { ownerCheck }),
        V3ReplicationError,
        "replication lineage of this writer could not be recorded",
      );
      assertEquals(
        v3CommandCommits(),
        ownerCheck.as === "serve" ? { committed: true } : {
          committed: false,
          datastorePath: location.path,
        },
      );
      await closeV3Datastores();
      assertEquals(v3CommandCommits(), { committed: true });
    } finally {
      resetV3BucketBindingsForTesting();
    }
  });
}

Deno.test({
  name:
    "holdV3Writer: a hold cut off from the storage while it records its replication lineage has committed nothing, and v3CommandCommits says so until the close (swamp-club#3882)",
  // Litestream replication needs a Unix user id.
  ignore: Deno.build.os === "windows",
  fn: () => holdCutOffWhileRecordingLineage({ as: "writer" }),
});

Deno.test({
  name:
    "holdV3Writer: serve's hold records no command mark, so v3CommandCommits never reads serve as a command that committed nothing",
  // Litestream replication needs a Unix user id.
  ignore: Deno.build.os === "windows",
  fn: () =>
    holdCutOffWhileRecordingLineage({ as: "serve", address: undefined }),
});

Deno.test("collectChunksQuietly: a failure unrelated to the stop still warns during shutdown (swamp-club#4327)", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["datastore", "v3"],
        lowestLevel: "debug",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const datastorePath = `/fake-${crypto.randomUUID()}`;
    const stop = new AbortController();
    stop.abort();
    await collectChunksQuietly(
      {
        datastorePath,
        collectChunks: () => Promise.reject(new Error("permission denied")),
      } as unknown as V3Datastore,
      60_000,
      0,
      stop.signal,
    );
    assertEquals(
      records.filter((record) =>
        record.message.map(String).join("").includes(datastorePath)
      ).map((record) => record.level),
      ["warning"],
    );
  } finally {
    await reset();
  }
});

Deno.test("closeV3Datastores: a lineage collection still running never holds the close past serve's deadline, or at all once the storage is unreachable", async () => {
  let finish = () => {};
  const hanging = new Promise<void>((done) => {
    finish = done;
  });
  trackV3LineageCollectionForTesting(hanging);
  try {
    await closeV3Datastores({ storageUnreachable: true });
    setV3ClosingDeadline({ remaining: () => 20 });
    try {
      await closeV3Datastores();
    } finally {
      setV3ClosingDeadline(undefined);
    }
  } finally {
    finish();
    await hanging;
  }
});

function lazyCheckout(
  owed = 0,
  runPartitions: readonly string[] = [],
): {
  path: string;
  lazy: ReturnType<typeof fakeLazyHydration>;
  registration: Disposable;
} {
  const path = join(Deno.cwd(), `lazy-${crypto.randomUUID()}`);
  const lazy = fakeLazyHydration({ owed });
  return {
    path,
    lazy,
    registration: registerV3LazyCheckoutForTesting(crypto.randomUUID(), {
      path,
      namespace: "team",
      lazy,
      runPartitionsOf: () => runPartitions,
    }),
  };
}

Deno.test("catchUpV3AfterBehaviorLock: hydrates the locked behavior's partition in the lazy checkouts of that datastore only", async () => {
  const locked = lazyCheckout();
  const other = lazyCheckout();
  using _locked = locked.registration;
  using _other = other.registration;
  const modelId = crypto.randomUUID();

  await catchUpV3AfterBehaviorLock(locked.path, "test/model", modelId);

  assertEquals(locked.lazy.calls.partitions, [{
    namespace: "team",
    partition: PartitionKey.forModel("test/model", modelId).toString(),
  }]);
  assertEquals(other.lazy.calls.partitions, []);
});

Deno.test("hydrateV3BehaviorPartition and hydrateV3RunPartitions: an offline or failing hydrate never fails the lock (swamp-club#5108)", async () => {
  const locked = lazyCheckout(1, ["run-partition"]);
  using _locked = locked.registration;
  locked.lazy.hydrateOwedPartition = () =>
    Promise.reject(new Error("serve unreachable"));
  await hydrateV3BehaviorPartition(
    locked.path,
    "test/model",
    crypto.randomUUID(),
  );
  await hydrateV3RunPartitions(locked.path, "run-1");
});

Deno.test("hydrateV3BehaviorPartition and hydrateV3RunPartitions: a lock stops writing owed files once its budget ends, leaving the rest to their reads (swamp-club#5219)", async () => {
  const locked = lazyCheckout(0, ["run-partition"]);
  using _locked = locked.registration;
  const signals: AbortSignal[] = [];
  let release = () => {};
  const released = new Promise<void>((resolve) => release = resolve);
  // a partition far larger than any budget: done only when told to stop
  locked.lazy.hydrateOwedPartition = (_namespace, _partition, signal) => {
    signals.push(signal);
    return new Promise<number>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      released.then(() => resolve(0));
    });
  };
  const locks = [
    hydrateV3BehaviorPartition(
      locked.path,
      "test/model",
      crypto.randomUUID(),
      20,
    ),
    hydrateV3RunPartitions(locked.path, "run-1", 20),
  ];
  try {
    await waitFor(
      () => signals.length === 2 && signals.every((s) => s.aborted),
      "both locks' budgets to end",
      { timeoutMs: 10_000 },
    );
  } finally {
    release();
  }
  await Promise.all(locks);
  for (const signal of signals) {
    assertEquals((signal.reason as DOMException).name, "TimeoutError");
  }
  assertEquals(
    LOCK_HYDRATE_BUDGET_MS <= 5_000,
    true,
    "a short budget by default",
  );
});

Deno.test("hydrateV3BehaviorPartition: a lock named for a behavior, not its id, hydrates nothing", async () => {
  const locked = lazyCheckout();
  using _locked = locked.registration;
  await hydrateV3BehaviorPartition(locked.path, "test/model", "by-name");
  assertEquals(locked.lazy.calls.partitions, []);
});

Deno.test("catchUpV3AfterRunLock: hydrates each of the run's partitions", async () => {
  const locked = lazyCheckout(0, ["run/one", "run/two"]);
  using _locked = locked.registration;
  await catchUpV3AfterRunLock(locked.path, crypto.randomUUID());
  assertEquals(locked.lazy.calls.partitions.map((p) => p.partition), [
    "run/one",
    "run/two",
  ]);
});

Deno.test("drainAllV3Owed: drains every file the lazy checkouts owe", async () => {
  const first = lazyCheckout(3);
  const second = lazyCheckout(2);
  using _first = first.registration;
  using _second = second.registration;
  assertEquals(await drainAllV3Owed(new AbortController().signal), {
    hydrated: 5,
    left: 0,
  });
  assertEquals(first.lazy.owedCount() + second.lazy.owedCount(), 0);
});

Deno.test("v3DatastoreFor: a checkout opened without lazy model files still drains the files it owed before (swamp-club#5108)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    const repoDir = join(dir, "repo");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    v3DatastoreFor(repoDir, config);
    await closeV3Datastores();
    const statePath = join(readModelStateDir(repoDir), READ_MODEL_STATE_FILE);
    const state = ReadModelState.open(statePath);
    try {
      state.oweFiles([{
        namespace: "",
        recordKey:
          "data/test/model/00000000-0000-4000-8000-000000000001/x/1/raw",
        owner: "model:test/model:00000000-0000-4000-8000-000000000001",
        mark: 1,
        content: { inline: btoa("x") },
      }]);
    } finally {
      state.close();
    }
    v3DatastoreFor(repoDir, config);
    try {
      await drainAllV3Owed(AbortSignal.timeout(30_000));
    } finally {
      await closeV3Datastores();
    }
    const after = ReadModelState.open(statePath);
    try {
      assertEquals(after.owedCount(), 0);
    } finally {
      after.close();
    }
  });
});

Deno.test("ensureV3CopyCurrent: a follower's join restore that moved the read model without the lease owes the take nothing, so the take rebuilds nothing (swamp-club#5196)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    let next: V3CopyRefresh = {};
    using _refresh = setV3CopyRefreshForTesting(() => Promise.resolve(next));
    setV3ReplicationForTesting({ privateRoot: join(dir, "priv") });
    try {
      await withMockedEnv({
        [V3_REPLICA_ENV]: JSON.stringify({
          type: "file",
          path: join(dir, "replica"),
        }),
      }, async () => {
        try {
          await ensureV3CopyCurrent(repoDir, config, "read");
          const handle = v3DatastoreFor(repoDir, config);
          const repairs: string[] = [];
          handle.replayEveryCommit = () => {
            repairs.push("replay");
            return Promise.resolve();
          };
          handle.recoverInterruptedWriter = () => {
            repairs.push("rebuild");
            return Promise.resolve([]);
          };
          handle.catchUp = () => Promise.resolve();

          // another serve leads, so this follower's restore cannot take the lease
          const leader = await plantV3WriterLease(datastorePath, {
            pid: Deno.ppid,
          });
          next = {
            restored: { exactTxid: true, truncated: 0, readModelMoved: true },
          };
          await refreshV3FollowerCopy(repoDir, config);
          assertEquals(repairs, ["replay"]);
          assertEquals(holdsV3WriterLock(datastorePath), false);

          // the take: the lease, then a refresh that restores nothing
          await leader.release();
          const release = await tryAcquireV3WriterLock(datastorePath);
          assert(release !== undefined, "the lease is free once released");
          try {
            next = {};
            await withCapturedSpans(async (spans) => {
              await ensureV3CopyCurrent(repoDir, config, "write");
              assertEquals(
                spans.filter((span) =>
                  span.name === "swamp.datastore.v3.copy.rebuild"
                ).length,
                0,
              );
            });
            assertEquals(repairs, ["replay"]);
          } finally {
            await release();
          }
        } finally {
          await closeV3Datastores().catch(() => {});
        }
      });
    } finally {
      setV3ReplicationForTesting(undefined);
    }
  });
});

function droppedTail(
  partition: string,
  keys: readonly string[],
  minCursor: number,
): DroppedTail {
  return {
    restoredMax: minCursor - 1,
    copyMax: minCursor + 1,
    partitions: [{ namespace: "", partition, keys, names: [], minCursor }],
  };
}

Deno.test("ensureV3CopyCurrent: a restore that dropped only a tail repairs the partitions it wrote; one that moved the read model otherwise, or a repair owed without partitions, rebuilds whole (swamp-club#5196)", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    let next: V3CopyRefresh = {};
    using _refresh = setV3CopyRefreshForTesting(() => Promise.resolve(next));
    setV3ReplicationForTesting({ privateRoot: join(dir, "priv") });
    const moved = (tail?: DroppedTail): V3CopyRefresh => ({
      restored: {
        exactTxid: true,
        truncated: 0,
        readModelMoved: true,
        ...(tail !== undefined ? { droppedTail: tail } : {}),
      },
    });
    try {
      await withMockedEnv({
        [V3_REPLICA_ENV]: JSON.stringify({
          type: "file",
          path: join(dir, "replica"),
        }),
      }, async () => {
        try {
          await ensureV3CopyCurrent(repoDir, config, "read");
          const handle = v3DatastoreFor(repoDir, config);
          const repairs: (string | DroppedCommitsRepair)[] = [];
          handle.replayEveryCommit = () => {
            repairs.push("replay");
            return Promise.resolve();
          };
          handle.recoverInterruptedWriter = () => {
            repairs.push("rebuild");
            return Promise.resolve([]);
          };
          handle.repairDroppedCommits = (repair) => {
            repairs.push(repair);
            return Promise.resolve("partitions" as const);
          };
          handle.catchUp = () => Promise.resolve();
          const scopes: unknown[] = [];
          const writeRefresh = async (refresh: V3CopyRefresh) => {
            next = refresh;
            await withCapturedSpans(async (spans) => {
              await ensureV3CopyCurrent(repoDir, config, "write");
              for (const span of spans) {
                if (span.name !== "swamp.datastore.v3.copy.rebuild") continue;
                scopes.push([
                  span.attributes["swamp.datastore.v3.copy.rebuild.scope"],
                  span.attributes["swamp.datastore.v3.copy.rebuild.partitions"],
                ]);
              }
            });
          };

          const tail = droppedTail("model/a", ["k1"], 5);
          const release = await tryAcquireV3WriterLock(datastorePath);
          assert(release !== undefined);
          try {
            await writeRefresh(moved(tail));
            await writeRefresh(moved());
          } finally {
            await release();
          }
          assertEquals(repairs, [
            {
              partitions: tail.partitions,
              applied: { restoredMax: 4, copyMax: 6 },
            },
            "rebuild",
          ]);
          assertEquals(scopes, [["partitions", 1], ["full", 0]]);

          // a reader's owed partitions, merged across its restores
          repairs.length = 0;
          scopes.length = 0;
          const leader = await plantV3WriterLease(datastorePath, {
            pid: Deno.ppid,
          });
          next = moved(droppedTail("model/a", ["k1"], 5));
          await refreshV3FollowerCopy(repoDir, config);
          next = moved(droppedTail("model/a", ["k2"], 3));
          await refreshV3FollowerCopy(repoDir, config);
          assertEquals(repairs, ["replay", "replay"]);
          await leader.release();
          const taken = await tryAcquireV3WriterLock(datastorePath);
          assert(taken !== undefined);
          try {
            await writeRefresh({});
          } finally {
            await taken();
          }
          assertEquals(repairs, ["replay", "replay", {
            partitions: [{
              namespace: "",
              partition: "model/a",
              keys: ["k1", "k2"],
              names: [],
            }],
          }]);
          assertEquals(scopes, [["partitions", 1]]);

          // a later restore that moved more than a tail clears what was owed
          repairs.length = 0;
          scopes.length = 0;
          const again = await plantV3WriterLease(datastorePath, {
            pid: Deno.ppid,
          });
          next = moved(droppedTail("model/a", ["k1"], 5));
          await refreshV3FollowerCopy(repoDir, config);
          next = moved();
          await refreshV3FollowerCopy(repoDir, config);
          await again.release();
          const last = await tryAcquireV3WriterLock(datastorePath);
          assert(last !== undefined);
          try {
            await writeRefresh({});
            await writeRefresh({});
          } finally {
            await last();
          }
          assertEquals(repairs, ["replay", "replay"]);
          assertEquals(scopes, []);
        } finally {
          await closeV3Datastores().catch(() => {});
        }
      });
    } finally {
      setV3ReplicationForTesting(undefined);
    }
  });
});

// after claim(), the faked restore lands an owner in the copy, as restoring a claimed lineage would
async function withReplicatingCopy(
  fn: (ctx: {
    readonly repoDir: string;
    readonly config: { type: "filesystem"; path: string };
    readonly refreshes: () => number;
    readonly claim: () => void;
    readonly refuseRefresh: (error: Error) => void;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const config = { type: "filesystem" as const, path: datastorePath };
    const repoDir = join(dir, "repo");
    let refreshes = 0;
    let claimed = false;
    let refusal: Error | undefined;
    using _refresh = setV3CopyRefreshForTesting(async (_copy, options) => {
      refreshes++;
      // the claim check's refresh never reads a copy it could not bring current
      if (options.mode === "read" && options.mustBeCurrent !== true) {
        return {};
      }
      if (refusal !== undefined) throw refusal;
      if (claimed) {
        const copy = v3CommitsDbPath(datastorePath, repoDir);
        await SqliteCommitStore.open(copy).close();
        const db = new DatabaseSync(copy);
        try {
          db.exec(
            "INSERT OR REPLACE INTO datastore_owner (id, address, claimed_at, claimed_at_cursor) VALUES (1, 'https://swamp.example.com', '2026-11-30T00:00:00.000Z', 0)",
          );
        } finally {
          db.close();
        }
      }
      return {};
    });
    setV3ReplicationForTesting({ privateRoot: join(dir, "priv") });
    try {
      await withMockedEnv({
        [V3_REPLICA_ENV]: JSON.stringify({
          type: "file",
          path: join(dir, "replica"),
        }),
      }, async () => {
        try {
          await fn({
            repoDir,
            config,
            refreshes: () => refreshes,
            claim: () => {
              claimed = true;
            },
            refuseRefresh: (error) => {
              refusal = error;
            },
          });
        } finally {
          await closeV3Datastores().catch(() => {});
        }
      });
    } finally {
      setV3ReplicationForTesting(undefined);
    }
  });
}

Deno.test("v3DirectControlPlaneAt: on a replicating datastore a store kept across a claim asks the lineage again and refuses every later write", async () => {
  await withReplicatingCopy(async ({ repoDir, config, claim }) => {
    const store = v3DirectControlPlaneAt(repoDir, config);
    const bytes = new TextEncoder().encode("x");
    await store.put("kept", bytes);

    claim();
    await assertRejects(() => store.put("late", bytes), DatastoreClaimedError);
    await assertRejects(
      () => store.putIfAbsent("late", bytes),
      DatastoreClaimedError,
    );
    await assertRejects(() => store.delete("kept"), DatastoreClaimedError);
    assertEquals(await store.get("late"), null);
    assert(await store.get("kept") !== null, "the refused delete removed it");
  });
});

Deno.test("v3DirectControlPlaneAt: a copy made current before a claim landed is asked again before its first write", async () => {
  await withReplicatingCopy(async ({ repoDir, config, claim }) => {
    // as a command's open makes its copy current before it writes
    await ensureV3CopyCurrent(repoDir, config, "read");
    claim();
    await assertRejects(
      () =>
        v3DirectControlPlaneAt(repoDir, config).put(
          "first",
          new TextEncoder().encode("x"),
        ),
      DatastoreClaimedError,
    );
  });
});

Deno.test("v3DirectControlPlaneAt: a process holding the writer lock does not ask the lineage again for a control-plane write", async () => {
  await withReplicatingCopy(async ({ repoDir, config, refreshes }) => {
    await ensureV3CopyCurrent(repoDir, config, "read");
    const before = refreshes();
    const release = await acquireV3WriterLock(config.path);
    try {
      await v3DirectControlPlaneAt(repoDir, config).put(
        "held",
        new TextEncoder().encode("x"),
      );
      assertEquals(refreshes(), before);
    } finally {
      await release();
    }
  });
});

Deno.test("v3DirectControlPlaneAt: a process whose writer lease was lost asks the lineage again, so a claim made by the new holder is seen", async () => {
  await withReplicatingCopy(async ({ repoDir, config, claim }) => {
    await ensureV3CopyCurrent(repoDir, config, "read");
    const release = await acquireV3WriterLock(config.path);
    try {
      const handle = v3WriterLockHandle(config.path);
      assert(await handle.forceRelease((await handle.inspect())!.nonce!));
      await assertRejects(
        () => checkV3WriterLease(config.path),
        WriterFencedError,
      );
      assert(holdsV3WriterLock(config.path), "the lost hold is still held");
      claim();
      await assertRejects(
        () =>
          v3DirectControlPlaneAt(repoDir, config).put(
            "after-loss",
            new TextEncoder().encode("x"),
          ),
        DatastoreClaimedError,
      );
    } finally {
      await release().catch(() => {});
    }
  });
});

Deno.test("v3DirectControlPlaneAt: a refresh that refuses reaches the caller as it is, its code and message not wrapped again", async () => {
  await withReplicatingCopy(async ({ repoDir, config, refuseRefresh }) => {
    const refused = new UserError(
      "the copy must be restored. Nothing was changed; run the command again.",
      "v3_restore_failed",
    );
    refuseRefresh(refused);
    const error = await assertRejects(() =>
      v3DirectControlPlaneAt(repoDir, config).put(
        "x",
        new TextEncoder().encode("x"),
      )
    );
    assertEquals(error, refused);
  });
});

Deno.test("liveWriterOfCheckout: names another live process recorded as writing this checkout, with no lease to read; nothing for another checkout, an unjudgeable process or no record (swamp-club#6155)", async () => {
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    await Deno.mkdir(join(datastorePath, "_control"), { recursive: true });
    assertEquals(await liveWriterOfCheckout(repoDir, datastorePath), undefined);
    const kernel = await thisKernelIdentity();
    await plantSidecar(datastorePath, repoDir, {
      pid: Deno.ppid,
      process: kernel,
      fence: 1,
    });
    assertEquals(await v3WriterLeaseHolder(datastorePath), null);
    assertEquals(await liveWriterOfCheckout(repoDir, datastorePath), Deno.ppid);
    const other = join(dir, "other");
    await Deno.mkdir(other);
    assertEquals(await liveWriterOfCheckout(other, datastorePath), undefined);
    await plantSidecar(datastorePath, repoDir, {
      pid: 4242,
      process: { ...kernel, host: `${kernel.host}#pid:[4026532999]` },
      fence: 1,
    });
    assertEquals(await liveWriterOfCheckout(repoDir, datastorePath), undefined);
  });
});

Deno.test("v3RepositoryFactoryConfig: a solo checkout another live process writes refuses a serve view and keeps its view and files (swamp-club#6155)", async () => {
  await withUncaughtCheckout(async ({ dir, datastorePath, repoDir }) => {
    await commitFromElsewhere(dir, datastorePath);
    await v3RepositoryFactoryConfig(repoDir, config(datastorePath));
    await closeV3Datastores();
    assertEquals(await caughtUp(repoDir), true);
    const viewFile = join(readModelStateDir(repoDir), CHECKOUT_VIEW_FILE);
    const recorded = await Deno.readTextFile(viewFile);
    assertEquals(JSON.parse(recorded).view.datastore, resolve(datastorePath));
    await Deno.mkdir(join(datastorePath, "_control"), { recursive: true });
    await plantSidecar(datastorePath, repoDir, {
      pid: Deno.ppid,
      process: await thisKernelIdentity(),
      fence: 1,
    });
    const handle = openV3Datastore({ repoDir, datastorePath });
    try {
      await assertRejects(
        () =>
          alignCheckoutView(
            repoDir,
            handle,
            {
              kind: "serve",
              root: join(repoDir, ".swamp", "_datastore_v3_copies", "serve-1"),
              copy: "c".repeat(32),
              caller: "a".repeat(64),
              serverUrl: "http://127.0.0.1:1",
            },
            {
              holdsWriterLock: true,
              liveWriterOf: (path) => liveWriterOfCheckout(repoDir, path),
            },
          ),
        ServeOwnCheckoutError,
      );
    } finally {
      await handle.close();
    }
    assertEquals(await Deno.readTextFile(viewFile), recorded);
    assertEquals(await caughtUp(repoDir), true);
  });
});

function followerHandle() {
  const syncs: { signal?: AbortSignal; batch?: number }[] = [];
  let calls = 0;
  let release: () => void = () => {};
  const handle = {
    datastorePath: "/fake",
    storage: {},
    readModel: {
      syncUnsyncedFiles: (
        options: { signal?: AbortSignal; batch?: number },
      ) => {
        syncs.push(options);
        return new Promise<number>((resolve, reject) => {
          release = () => resolve(0);
          options.signal?.addEventListener(
            "abort",
            () => reject(options.signal!.reason),
          );
        });
      },
    },
    compactIfDue: () => {
      calls++;
      return Promise.resolve(undefined);
    },
    collectChunks: () => {
      calls++;
      return Promise.resolve({ deleted: 0, damaged: [] });
    },
  } as unknown as V3Datastore;
  return { handle, syncs, leaderCalls: () => calls, finish: () => release() };
}

Deno.test("V3MaintenanceTimer.startFollowing: syncs at once and every interval in small batches, and never compacts or sweeps (swamp-club#6449)", async () => {
  const fake = followerHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 1);
  timer.startFollowing(() => fake.handle);
  timer.startFollowing(() => fake.handle);
  assertEquals(fake.syncs.length, 1);
  assertEquals(fake.syncs[0].batch, FOLLOWER_SYNC_BATCH);
  fake.finish();
  await waitFor(() => fake.syncs.length === 2, "the interval's sync");
  await timer.stop();
  assertEquals(fake.leaderCalls(), 0);
});

Deno.test("V3MaintenanceTimer.startFollowing: each sync asks for the open handle, and one with none open waits for the next (swamp-club#6449)", async () => {
  const first = followerHandle();
  const second = followerHandle();
  const open: { handle?: V3Datastore } = {};
  const timer = new V3MaintenanceTimer(first.handle, 1);
  timer.startFollowing(() => open.handle);
  assertEquals(first.syncs.length, 0);
  open.handle = second.handle;
  await waitFor(() => second.syncs.length === 1, "a sync of the new handle");
  assertEquals(first.syncs.length, 0);
  await timer.stop();
});

Deno.test("V3MaintenanceTimer.stop: aborts a follower's sync in flight (swamp-club#6449)", async () => {
  const fake = followerHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.startFollowing(() => fake.handle);
  await timer.stop();
  assert(fake.syncs[0].signal?.aborted);
});

Deno.test("V3MaintenanceTimer.start: a promotion ends the follower's timer, maintains the handle it is given, and startFollowing then does nothing (swamp-club#6449)", async () => {
  const followed = followerHandle();
  const leads = fakeHandle();
  const timer = new V3MaintenanceTimer(followed.handle, 1);
  timer.startFollowing(() => followed.handle);
  followed.finish();
  await timer.runExclusive(() => Promise.resolve());
  const before = followed.syncs.length;
  timer.start(leads.handle);
  timer.startFollowing(() => followed.handle);
  await waitFor(() => leads.calls() === 1, "the leader's compaction");
  leads.finish();
  await timer.stop();
  assertEquals(followed.syncs.length, before);
  assertEquals(followed.leaderCalls(), 0);
});

Deno.test("V3MaintenanceTimer.compactNow: refused on a node that only follows (swamp-club#6449)", async () => {
  const fake = followerHandle();
  const timer = new V3MaintenanceTimer(fake.handle, 60_000);
  timer.startFollowing(() => fake.handle);
  try {
    await assertRejects(
      () => timer.compactNow(1_000, new AbortController().signal),
      V3MaintenanceNotLeadingError,
    );
  } finally {
    await timer.stop();
  }
});

Deno.test("holdV3Writer: a queued command is refused once it sees that a serve stays, and a timeout the user set still counts", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const at = { type: "filesystem" as const, path: datastorePath };
    const release = await acquireV3WriterLock(datastorePath, {
      role: "serve",
      ttlMs: 900,
    });
    const refusal = () =>
      new ProcessRuntime(`other-${crypto.randomUUID()}`).run(async () => {
        // the whole-command hold a bucket writer takes, which waits in the queue
        using _wholeCommand = wholeCommandHoldForTesting();
        using recorded = recordV3LeaseWaitsForTesting();
        const error = await assertRejects(
          () => holdV3Writer(at, join(dir, "repo")),
          V3WriterBusyError,
        );
        assertStringIncludes(error.message, "swamp serve");
        return {
          asked: recorded.waits.reduce((sum, ms) => sum + ms, 0),
          waitedMs: error.cause instanceof LockTimeoutError
            ? error.cause.waitedMs
            : 0,
        };
      });
    try {
      // the waits it asked for, which a slow computer does not lengthen
      const { asked } = await refusal();
      assert(asked > 0 && asked < 15_000, `asked to wait ${asked} ms`);
      await withMockedEnv({ SWAMP_LOCK_TIMEOUT_MS: "6000" }, async () => {
        assert((await refusal()).waitedMs >= 6_000);
      });
    } finally {
      await release();
      await closeV3Datastores();
    }
  });
});
