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
import {
  type CompactionRetention,
  DEFAULT_COMPACTION_POLICY,
} from "../../domain/datastore_v3/compaction_policy.ts";
import type { CompactionPacing } from "../../domain/datastore_v3/commit_store.ts";
import { Commit } from "../../domain/datastore_v3/commit.ts";
import { dataVersionOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { initializeV3Datastore, type V3Datastore } from "./v3_datastore.ts";
import type {
  SqliteCommitStore,
  SqliteCompactHistoryOptions,
} from "./sqlite_commit_store.ts";
import {
  closeV3Datastores,
  SERVE_BACKLOG_CHECK_INTERVAL_MS,
  SERVE_BACKLOG_COMPACTION_BUDGET_MS,
  SERVE_BACKLOG_COMPACTION_PACING,
  SERVE_BASE_READ_QUIET_MS,
  SERVE_BASE_READ_SKIP_CAP_MS,
  SERVE_COMPACTION_TIMEOUT_MS,
  serveBacklogSlackCommits,
  v3DatastoreFor,
  V3MaintenanceBusyError,
  type V3MaintenanceOptions,
  type V3MaintenanceScheduler,
  V3MaintenanceTimer,
  v3WritesCurrentCopy,
} from "./v3_repo_context.ts";
import { acquireV3WriterLock } from "./v3_writer_lock.ts";

const HOUR = 60 * 60 * 1000;
const CHECK = SERVE_BACKLOG_CHECK_INTERVAL_MS;
const RETAIN = DEFAULT_COMPACTION_POLICY.retainCommits;
const SLACK = serveBacklogSlackCommits();
const THRESHOLD = RETAIN + SLACK;

function untilOrAborted(work: Promise<void>, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
    work.then(resolve);
  });
}

/** a commit log by count: compaction folds all but the newest RETAIN */
function backlogHandle(datastorePath = `/fake-${crypto.randomUUID()}`) {
  const state = {
    point: 0,
    head: 0,
    statusReads: 0,
    compactions: 0,
    sweeps: 0,
    syncs: 0,
  };
  const signals: AbortSignal[] = [];
  const pacings: (CompactionPacing | undefined)[] = [];
  let hold: Promise<void> | undefined;
  let releaseHold = () => {};
  let syncGate: Promise<void> | undefined;
  const handle = {
    datastorePath,
    storage: {},
    readModel: {
      syncUnsyncedFiles: async () => {
        state.syncs++;
        await syncGate;
        return 0;
      },
    },
    commitStore: {
      compactionStatus: (retention: CompactionRetention) => {
        state.statusReads++;
        const commits = Math.max(
          0,
          state.head - state.point - retention.commits,
        );
        return Promise.resolve({
          point: state.point,
          through: commits > 0 ? state.point + commits : undefined,
          commits,
        });
      },
    },
    compactIfDue: async (signal: AbortSignal, pacing?: CompactionPacing) => {
      state.compactions++;
      signals.push(signal);
      pacings.push(pacing);
      if (hold !== undefined) await untilOrAborted(hold, signal);
      const commits = state.head - state.point - RETAIN;
      if (commits < DEFAULT_COMPACTION_POLICY.minCommits) return undefined;
      state.point += commits;
      return {
        point: state.point,
        compacted: commits,
        batches: 1,
        released: 0,
        partitions: 1,
      };
    },
    collectChunks: () => {
      state.sweeps++;
      return Promise.resolve({ deleted: 0, damaged: [] });
    },
  } as unknown as V3Datastore;
  return {
    handle,
    state,
    signals,
    pacings,
    tail: () => state.head - state.point,
    holdCompactions: () => {
      hold = new Promise<void>((resolve) => releaseHold = resolve);
    },
    releaseCompactions: () => {
      hold = undefined;
      releaseHold();
    },
    holdSync: () => {
      let release = () => {};
      syncGate = new Promise<void>((resolve) => release = resolve);
      return () => {
        syncGate = undefined;
        release();
      };
    },
  };
}

function fakeScheduler() {
  const armed = new Map<unknown, { run: () => void; delayMs: number }>();
  let next = 0;
  const scheduler: V3MaintenanceScheduler = {
    set: (run, delayMs) => {
      armed.set(++next, { run, delayMs });
      return next;
    },
    clear: (id) => {
      armed.delete(id);
    },
  };
  return {
    scheduler,
    delays: () => [...armed.values()].map((entry) => entry.delayMs),
    fire: () => {
      const first = [...armed][0];
      assert(first !== undefined, "a pass is armed");
      armed.delete(first[0]);
      first[1].run();
    },
  };
}

type Scheduled = ReturnType<typeof fakeScheduler>;

function rearmed(scheduled: Scheduled): Promise<void> {
  return waitFor(
    () => scheduled.delays().length === 1,
    "the next pass to be armed",
    { intervalMs: 1 },
  );
}

async function runPass(scheduled: Scheduled): Promise<void> {
  scheduled.fire();
  await rearmed(scheduled);
}

function leadingTimer(
  fake: ReturnType<typeof backlogHandle>,
  scheduled: Scheduled,
  clock: { now: number },
  options: V3MaintenanceOptions = {},
): V3MaintenanceTimer {
  return new V3MaintenanceTimer(fake.handle, HOUR, {
    scheduler: scheduled.scheduler,
    now: () => clock.now,
    writesCurrentCopy: () => true,
    baseServedAt: () => undefined,
    ...options,
  });
}

Deno.test("V3MaintenanceTimer: the backlog constants are not configurable, and K is 0.4 of the retained window", () => {
  assertEquals(SERVE_BACKLOG_CHECK_INTERVAL_MS, 60_000);
  assertEquals(SERVE_BACKLOG_COMPACTION_BUDGET_MS, 15_000);
  assertEquals(SERVE_COMPACTION_TIMEOUT_MS, 60_000);
  assertEquals(SERVE_BASE_READ_QUIET_MS, 30_000);
  assertEquals(SERVE_BASE_READ_SKIP_CAP_MS, 10 * 60 * 1000);
  assertEquals(SLACK, 1_000);
  assertEquals(
    serveBacklogSlackCommits({
      ...DEFAULT_COMPACTION_POLICY,
      retainCommits: 100,
    }),
    40,
  );
});

Deno.test("V3MaintenanceTimer: backlog checks keep the tail within retain + K + one interval's writes over three hours", async () => {
  const fake = backlogHandle();
  const scheduled = fakeScheduler();
  const clock = { now: 0 };
  const timer = leadingTimer(fake, scheduled, clock);
  const perCheck = 700;
  timer.start();
  try {
    for (let pass = 0; pass < 180; pass++) {
      fake.state.head += perCheck;
      assert(
        fake.tail() <= THRESHOLD + perCheck,
        `before pass ${pass} the tail is ${fake.tail()}`,
      );
      await runPass(scheduled);
      clock.now += CHECK;
    }
  } finally {
    await timer.stop();
  }
  assertEquals(fake.state.sweeps, 2, "the full pass still runs hourly");
});

Deno.test("V3MaintenanceTimer: the hourly full pass waits out other work rather than being skipped, and follows a check that overlaps the hour", async () => {
  const fake = backlogHandle();
  const scheduled = fakeScheduler();
  const clock = { now: 0 };
  const timer = leadingTimer(fake, scheduled, clock);
  timer.start();
  try {
    await runPass(scheduled);
    assertEquals(fake.state.syncs, 1, "the boot sync");

    let release!: () => void;
    const retention = timer.runExclusive(
      () => new Promise<void>((resolve) => release = resolve),
    );
    clock.now = HOUR;
    scheduled.fire();
    await Promise.resolve();
    assertEquals(fake.state.sweeps, 0, "it waits for the retention run");
    release();
    await retention;
    await rearmed(scheduled);
    assertEquals(fake.state.sweeps, 1, "then runs the full pass");
    assertEquals(fake.state.syncs, 2);

    fake.state.head = fake.state.point + THRESHOLD;
    fake.holdCompactions();
    clock.now = 2 * HOUR - 1_000;
    scheduled.fire();
    await waitFor(() => fake.state.compactions === 2, "the backlog check");
    clock.now = 2 * HOUR + 30_000;
    fake.releaseCompactions();
    await rearmed(scheduled);
    assertEquals(fake.state.sweeps, 1, "the check was a backlog check");
    await runPass(scheduled);
    assertEquals(fake.state.sweeps, 2, "the next pass is the full one");
  } finally {
    await timer.stop();
  }
});

Deno.test("V3MaintenanceTimer: the backlog check compacts at exactly retain + K commits, not one fewer", async () => {
  const fake = backlogHandle();
  const scheduled = fakeScheduler();
  const clock = { now: 0 };
  const timer = leadingTimer(fake, scheduled, clock);
  fake.state.head = THRESHOLD - 1;
  timer.start();
  try {
    await runPass(scheduled);
    assertEquals(fake.state.statusReads, 1);
    assertEquals(fake.state.compactions, 0, "one short of the threshold");
    fake.state.head++;
    clock.now += CHECK;
    await runPass(scheduled);
    assertEquals(fake.state.compactions, 1, "at the threshold");
    assertEquals(fake.tail(), RETAIN);
  } finally {
    await timer.stop();
  }
});

Deno.test("V3MaintenanceTimer: a backlog compaction ends at its budget, and checks follow one interval apart", async () => {
  const fake = backlogHandle();
  const scheduled = fakeScheduler();
  const clock = { now: 0 };
  const timer = leadingTimer(fake, scheduled, clock, { backlogBudgetMs: 5 });
  fake.state.head = THRESHOLD;
  fake.holdCompactions();
  timer.start();
  assertEquals(scheduled.delays(), [0], "the first check follows the boot");
  try {
    await runPass(scheduled);
    assertEquals(fake.state.compactions, 1);
    assert(fake.signals[0].aborted);
    assertEquals((fake.signals[0].reason as DOMException).name, "TimeoutError");
    assertEquals(fake.tail(), THRESHOLD, "nothing was folded");
    assertEquals(scheduled.delays(), [CHECK]);
  } finally {
    fake.releaseCompactions();
    await timer.stop();
  }
});

Deno.test("V3MaintenanceTimer: the backlog check holds off while a base was served in the quiet window, for at most the cap", async () => {
  const fake = backlogHandle();
  const scheduled = fakeScheduler();
  const clock = { now: 0 };
  let served: number | undefined = 0;
  const timer = leadingTimer(fake, scheduled, clock, {
    baseServedAt: () => served,
  });
  fake.state.head = THRESHOLD;
  timer.start();
  try {
    await runPass(scheduled);
    assertEquals(fake.state.compactions, 0, "a base page was just served");
    while (clock.now + CHECK < SERVE_BASE_READ_SKIP_CAP_MS) {
      clock.now += CHECK;
      served = clock.now - 1_000;
      await runPass(scheduled);
      assertEquals(fake.state.compactions, 0, `held off at ${clock.now}`);
    }
    clock.now = SERVE_BASE_READ_SKIP_CAP_MS;
    served = clock.now - 1_000;
    await runPass(scheduled);
    assertEquals(fake.state.compactions, 1, "the cap passed");

    fake.state.head += SLACK;
    clock.now += CHECK;
    served = clock.now - SERVE_BASE_READ_QUIET_MS;
    await runPass(scheduled);
    assertEquals(fake.state.compactions, 2, "no base read in the window");

    fake.state.head += SLACK;
    clock.now += CHECK;
    served = clock.now;
    await runPass(scheduled);
    assertEquals(fake.state.compactions, 2, "a new read holds it off again");
  } finally {
    await timer.stop();
  }
});

Deno.test("V3MaintenanceTimer: a follower or a node without the writer lock runs no backlog check", async () => {
  const fake = backlogHandle();
  fake.state.head = 10 * THRESHOLD;
  const scheduled = fakeScheduler();
  const timer = leadingTimer(fake, scheduled, { now: 0 }, {
    writesCurrentCopy: () => false,
  });
  timer.start();
  await runPass(scheduled);
  await timer.stop();
  assertEquals(fake.state.statusReads, 0);
  assertEquals(fake.state.compactions, 0);

  const unopened = backlogHandle();
  unopened.state.head = 10 * THRESHOLD;
  const defaults = fakeScheduler();
  const gated = new V3MaintenanceTimer(unopened.handle, HOUR, {
    scheduler: defaults.scheduler,
  });
  gated.start();
  await runPass(defaults);
  await gated.stop();
  assertEquals(unopened.state.statusReads, 0, "a handle no lock is held for");

  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-backlog-" });
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const handle = v3DatastoreFor(join(dir, "repo"), {
      type: "filesystem",
      path: datastorePath,
    });
    assertEquals(v3WritesCurrentCopy(handle), false, "no writer lock");
    const release = await acquireV3WriterLock(datastorePath);
    try {
      assertEquals(v3WritesCurrentCopy(handle), true, "the writer lock held");
    } finally {
      await release();
    }
    assertEquals(v3WritesCurrentCopy(handle), false, "released");
  } finally {
    await closeV3Datastores().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("V3MaintenanceTimer: the first check follows the boot sync, and a promoted node's comes one interval later", async () => {
  const fake = backlogHandle();
  fake.state.head = THRESHOLD;
  const releaseSync = fake.holdSync();
  const scheduled = fakeScheduler();
  const timer = leadingTimer(fake, scheduled, { now: 0 });
  timer.start();
  try {
    assertEquals(scheduled.delays(), [0]);
    scheduled.fire();
    await Promise.resolve();
    assertEquals(fake.state.statusReads, 0, "it waits for the boot sync");
    releaseSync();
    await rearmed(scheduled);
    assertEquals(fake.state.compactions, 1);
  } finally {
    await timer.stop();
  }

  const promoted = backlogHandle();
  promoted.state.head = THRESHOLD;
  const later = fakeScheduler();
  const lead = leadingTimer(promoted, later, { now: 0 });
  lead.start({ promoted: true });
  try {
    assertEquals(later.delays(), [CHECK]);
    await lead.runExclusive(() => Promise.resolve());
    assertEquals(promoted.state.syncs, 1, "the sync still runs at once");
    assertEquals(promoted.state.statusReads, 0, "the check does not");
  } finally {
    await lead.stop();
  }
});

Deno.test("V3MaintenanceTimer.stop: mid-check it aborts the check and arms nothing, and a start after it runs one chain", async () => {
  const fake = backlogHandle();
  fake.state.head = THRESHOLD;
  fake.holdCompactions();
  const scheduled = fakeScheduler();
  const timer = leadingTimer(fake, scheduled, { now: 0 });
  timer.start();
  scheduled.fire();
  await waitFor(() => fake.state.compactions === 1, "the backlog check");
  await timer.stop();
  assert(fake.signals[0].aborted, "stop aborts the check's compaction");
  assertEquals(scheduled.delays(), [], "a stopped loop arms nothing");

  timer.start();
  scheduled.fire();
  await waitFor(() => fake.state.compactions === 2, "the next check");
  const stopping = timer.stop();
  timer.start();
  await stopping;
  assertEquals(scheduled.delays(), [0], "only the new generation is armed");
  fake.releaseCompactions();
  await runPass(scheduled);
  assertEquals(scheduled.delays().length, 1);
  await timer.stop();
  assertEquals(scheduled.delays(), []);
});

Deno.test("V3MaintenanceTimer: serve's own scheduler leaves no timer behind once stopped", async () => {
  const fake = backlogHandle();
  const timer = new V3MaintenanceTimer(fake.handle, HOUR, {
    writesCurrentCopy: () => true,
    baseServedAt: () => undefined,
  });
  timer.start();
  await waitFor(() => fake.state.statusReads === 1, "the boot check");
  await timer.stop();
});

Deno.test("V3MaintenanceTimer.compactNow: busy behind a backlog compaction says so", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-backlog-busy-" });
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const release = await acquireV3WriterLock(datastorePath);
    try {
      const fake = backlogHandle(datastorePath);
      fake.state.head = THRESHOLD;
      fake.holdCompactions();
      const scheduled = fakeScheduler();
      const timer = leadingTimer(fake, scheduled, { now: 0 });
      timer.start();
      try {
        scheduled.fire();
        await waitFor(() => fake.state.compactions === 1, "the backlog check");
        const busy = await assertRejects(
          () => timer.compactNow(60_000, new AbortController().signal, 10),
          V3MaintenanceBusyError,
        );
        assert(
          busy.message.includes("backlog compaction"),
          busy.message,
        );
        fake.releaseCompactions();
        await rearmed(scheduled);

        let done!: () => void;
        const other = timer.runExclusive(
          () => new Promise<void>((resolve) => done = resolve),
        );
        const maintenance = await assertRejects(
          () => timer.compactNow(60_000, new AbortController().signal, 10),
          V3MaintenanceBusyError,
        );
        assert(
          maintenance.message.includes("datastore maintenance"),
          maintenance.message,
        );
        done();
        await other;
      } finally {
        await timer.stop();
      }
    } finally {
      await release();
    }
  } finally {
    await closeV3Datastores().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("V3MaintenanceTimer: the backlog check paces its fold, and the hourly pass keeps the store's own batch and slice", async () => {
  assertEquals(SERVE_BACKLOG_COMPACTION_PACING, {
    batchSize: 50,
    sliceMs: 10,
    pauseMs: 20,
  });
  const fake = backlogHandle();
  const scheduled = fakeScheduler();
  const clock = { now: 0 };
  const timer = leadingTimer(fake, scheduled, clock);
  fake.state.head = THRESHOLD;
  timer.start();
  try {
    await runPass(scheduled);
    fake.state.head += THRESHOLD;
    clock.now = HOUR;
    await runPass(scheduled);
  } finally {
    await timer.stop();
  }
  assertEquals(fake.state.sweeps, 1, "the second pass was the full one");
  assertEquals(fake.pacings, [SERVE_BACKLOG_COMPACTION_PACING, undefined]);
});

const PACED_TYPE = ModelType.create("@swamp/aws-ec2");

function seededCommit(namespace: string, id: string, seq: number): Commit {
  return Commit.create({
    seq,
    partition: partitionOf({ kind: "model", type: PACED_TYPE, id }),
    namespace,
    txnId: crypto.randomUUID(),
    writer: { host: "host-a", pid: 4242, instance: "cli-1" },
    at: "2020-01-01T00:00:00.000Z",
    ops: [
      dataVersionOp({
        key: RecordKey.create(
          `data/${PACED_TYPE.normalized}/${id}/seeded/${seq}/metadata.yaml`,
        ),
        metadata: {
          name: "seeded",
          id: crypto.randomUUID(),
          version: seq,
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource" },
          ownerDefinition: { ownerType: "manual", ownerRef: "test" },
          createdAt: "2020-01-01T00:00:00.000Z",
        },
      }),
    ],
  });
}

async function withRealHandle(
  fn: (handle: V3Datastore) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-backlog-pacing-" });
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    await fn(v3DatastoreFor(join(dir, "repo"), {
      type: "filesystem",
      path: datastorePath,
    }));
  } finally {
    await closeV3Datastores().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function seedCommits(
  handle: V3Datastore,
  id: string,
  from: number,
  count: number,
): Promise<void> {
  const appends: Promise<unknown>[] = [];
  for (let seq = from; seq < from + count; seq++) {
    appends.push(
      handle.commitStore.append(seededCommit(handle.namespace, id, seq)),
    );
  }
  await Promise.all(appends);
}

/**
 * commits a run had folded when an append issued inside its first batch, or
 * on a timer just after that batch, landed
 */
async function foldedBeforeAppend(
  pacing: CompactionPacing | undefined,
  issue: "inside" | "after",
): Promise<number> {
  let folded = 0;
  let landed: number | undefined;
  await withRealHandle(async (handle) => {
    const id = crypto.randomUUID();
    await seedCommits(handle, id, 1, 600);
    const store = handle.commitStore;
    const lateId = crypto.randomUUID();
    let landing: Promise<void> | undefined;
    const append = () => {
      landing ??= store.append(seededCommit(handle.namespace, lateId, 1))
        .then(() => {
          landed = folded;
        });
    };
    const options: SqliteCompactHistoryOptions = {
      ...pacing,
      onBatch: (totals) => {
        if (issue === "after" && totals.batches === 1) setTimeout(append, 0);
        folded = totals.compacted;
      },
      beforeCommit: () => {
        if (issue === "inside") append();
      },
    };
    const report = await (store as SqliteCommitStore).compactHistory(
      600,
      options,
    );
    await waitFor(() => landing !== undefined, "the append to be issued");
    await landing;
    assertEquals(report.compacted, 600);
  });
  assert(landed !== undefined);
  return landed;
}

Deno.test("SqliteCommitStore.compactHistory: under the backlog pacing an append waits one 50-commit batch; unpaced, one 250-commit batch", async () => {
  assertEquals(
    await foldedBeforeAppend(SERVE_BACKLOG_COMPACTION_PACING, "inside"),
    SERVE_BACKLOG_COMPACTION_PACING.batchSize,
  );
  assertEquals(await foldedBeforeAppend(undefined, "inside"), 250);
});

Deno.test("SqliteCommitStore.compactHistory: the backlog pacing's pause lets an append its caller had pending go before the next batch", async () => {
  assertEquals(
    await foldedBeforeAppend(SERVE_BACKLOG_COMPACTION_PACING, "after"),
    SERVE_BACKLOG_COMPACTION_PACING.batchSize,
  );
  assert(
    await foldedBeforeAppend(
      { ...SERVE_BACKLOG_COMPACTION_PACING, pauseMs: 0 },
      "after",
    ) > SERVE_BACKLOG_COMPACTION_PACING.batchSize!,
    "without the pause the next batch goes first",
  );
});

Deno.test("V3Datastore.compactIfDue: hands the pacing to the store and folds the same commits; without one the store keeps its defaults", async () => {
  await withRealHandle(async (handle) => {
    const store = handle.commitStore as SqliteCommitStore;
    const seen: CompactionPacing[] = [];
    const compactHistory = store.compactHistory.bind(store);
    store.compactHistory = (through, options = {}) => {
      seen.push({
        batchSize: options.batchSize,
        sliceMs: options.sliceMs,
        pauseMs: options.pauseMs,
      });
      return compactHistory(through, options);
    };
    const id = crypto.randomUUID();
    await seedCommits(handle, id, 1, THRESHOLD);
    const paced = await handle.compactIfDue(
      new AbortController().signal,
      SERVE_BACKLOG_COMPACTION_PACING,
    );
    assertEquals(paced?.compacted, SLACK);
    await seedCommits(handle, id, THRESHOLD + 1, SLACK);
    const unpaced = await handle.compactIfDue(new AbortController().signal);
    assertEquals(unpaced?.compacted, SLACK);
    assertEquals(seen, [
      SERVE_BACKLOG_COMPACTION_PACING,
      { batchSize: undefined, sliceMs: undefined, pauseMs: undefined },
    ]);
  });
});
