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

import { waitFor } from "@swamp-club/swamp-testing";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import { OUTBOX_RETRY_BOUND_MS } from "../../domain/datastore_v3/commit_outbox.ts";
import {
  COMMIT_PARTLY_COMMITTED_CODE,
  COMMIT_UNREACHABLE_CODE,
  CommitUnreachableError,
  MayLandLaterError,
  PartitionsRefusedError,
  RUN_PARTLY_COMMITTED_CODE,
  RunPartlyCommittedError,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import type { DatastoreStorage } from "../../domain/datastore/datastore_storage.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import { createIntent } from "../../domain/datastore_v3/intent.ts";
import { putOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import {
  dataKey,
  MemoryStorage,
  modelCommit,
  modelIntent,
  modelPartition,
  savePut,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { MemorySink } from "./commit_log_test_helpers.ts";
import {
  commandMayHaveLanded,
  resetCommandLandedForTesting,
} from "./command_landed.ts";
import {
  CommitQueuedOfflineError,
  createCommitLogUnitOfWork,
} from "./commit_log_unit_of_work.ts";
import { FileSystemStorage } from "../persistence/fs_datastore_storage.ts";
import {
  AT,
  contextHook,
  OutboxMemorySink,
  RUN_ID,
  runPartition,
  runPut,
  unitOptions,
  WORKFLOW_ID,
} from "./commit_log_test_helpers.ts";

const MODEL = modelPartition();

function memory(): MemoryStorage {
  return new MemoryStorage({ maxChunkBytes: 32 * 1024 });
}

function bytesOf(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) % 251;
  return bytes;
}

function removals(sink: OutboxMemorySink): string[] {
  return sink.events.filter((event) =>
    event.startsWith("settle:") || event.startsWith("discard:")
  );
}

function blobChange(name: string) {
  return {
    partition: MODEL,
    put: {
      intent: modelIntent({ kind: "data.save", name, version: 1 }),
      key: dataKey(name, 1),
      content: bytesOf(100 * 1024),
    },
  };
}

function refused(): Error {
  return new Error("S3 headObject failed key=_blobs/x", {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), {
      code: "ECONNREFUSED",
    }),
  });
}

function failingWhen(
  storage: MemoryStorage,
  down: { on: boolean },
  failure: () => Error,
): DatastoreStorage {
  const calls = new Set(["has", "put", "get", "touch", "statChunks"]);
  return new Proxy(storage, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (typeof property !== "string" || !calls.has(property)) {
        return value.bind(target);
      }
      return (...args: unknown[]) =>
        down.on ? Promise.reject(failure()) : value.apply(target, args);
    },
  });
}

Deno.test("commit-log unit with an outbox: a commit that cannot reach the storage is given up and says so, with nothing prepared (swamp-club#3759)", async () => {
  const sink = new OutboxMemorySink();
  const down = { on: true };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, failingWhen(memory(), down, refused)),
  );
  await uow.stageOp(blobChange("a"));
  const error = await assertRejects(
    () => uow.commit(),
    CommitUnreachableError,
  );
  assertEquals(error.code, COMMIT_UNREACHABLE_CODE);
  assert(error.cause instanceof Error, String(error.cause));
  assert(error.message.includes("S3 headObject failed"), error.message);
  assertEquals(sink.entries.size, 0, "nothing can land later");
  assertEquals(sink.landed.length, 0, "nothing was appended");
});

Deno.test("commit-log unit with an outbox: a run whose checkpoint landed and whose end cannot reach the storage says its run is partly committed (swamp-club#3802)", async () => {
  const sink = new OutboxMemorySink();
  const down = { on: false };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, failingWhen(memory(), down, refused)),
  );
  await uow.stageOp({ partition: runPartition(), op: await runPut("running") });
  await uow.checkpoint();
  down.on = true;
  await uow.stageOp(blobChange("a"));
  await uow.stageOp({
    partition: runPartition(),
    op: await runPut("succeeded"),
  });
  const error = await assertRejects(
    () => uow.commit(),
    RunPartlyCommittedError,
  );
  assertEquals(error.code, RUN_PARTLY_COMMITTED_CODE);
  assertEquals(error.runs, [{ workflowId: WORKFLOW_ID, runId: RUN_ID }]);
  assert(error.cause instanceof Error, String(error.cause));
  assert(
    error.message.includes(
      `swamp workflow recover ${WORKFLOW_ID} --run ${RUN_ID}`,
    ),
    error.message,
  );
  assert(!error.message.includes("nothing this command"), error.message);
  assertEquals(sink.entries.size, 0, "nothing can land later");
});

const OTHER_RUN_ID = "55555555-5555-4555-8555-555555555555";

function otherRunChange(text: string) {
  return putOp({
    intent: createIntent({
      kind: "run.update",
      run: { workflowId: WORKFLOW_ID, runId: OTHER_RUN_ID },
    }),
    key: RecordKey.create(
      `workflow-runs/${WORKFLOW_ID}/${OTHER_RUN_ID}.yaml`,
    ),
    inline: btoa(text),
  }).then((op) => ({
    partition: partitionOf({
      kind: "run",
      workflowId: WORKFLOW_ID,
      runId: OTHER_RUN_ID,
    }),
    op,
  }));
}

Deno.test("commit-log unit with an outbox: a run whose saves all landed is not named as left running (swamp-club#3802)", async () => {
  const sink = new OutboxMemorySink();
  const down = { on: false };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, failingWhen(memory(), down, refused)),
  );
  await uow.stageOp(await otherRunChange("suspended"));
  await uow.stageOp({ partition: runPartition(), op: await runPut("running") });
  await uow.checkpoint();
  down.on = true;
  await uow.stageOp(blobChange("a"));
  await uow.stageOp({ partition: runPartition(), op: await runPut("done") });
  const error = await assertRejects(
    () => uow.commit(),
    RunPartlyCommittedError,
  );
  assertEquals(error.runs, [{ workflowId: WORKFLOW_ID, runId: RUN_ID }]);
});

Deno.test("commit-log unit with an outbox: a unit whose data landed but no run record says part of its changes were committed, with its own code (swamp-club#3802)", async () => {
  const sink = new OutboxMemorySink();
  const down = { on: false };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, failingWhen(memory(), down, refused)),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("early", 1) });
  await uow.checkpoint();
  down.on = true;
  await uow.stageOp(blobChange("a"));
  await uow.stageOp({ partition: runPartition(), op: await runPut("done") });
  const error = await assertRejects(
    () => uow.commit(),
    CommitUnreachableError,
  );
  assert(!(error instanceof RunPartlyCommittedError));
  assertEquals(error.code, COMMIT_PARTLY_COMMITTED_CODE);
  assert(!error.message.includes("Run it again"), error.message);
  assert(
    error.message.includes("part of what this command changed was committed"),
    error.message,
  );
  assert(!error.message.includes("nothing this command"), error.message);
});

Deno.test("commit-log unit with an outbox: a storage failure that is not a network failure keeps its own error (swamp-club#3759)", async () => {
  const sink = new OutboxMemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(
      sink,
      failingWhen(memory(), { on: true }, () => new Error("HTTP 403")),
    ),
  );
  await uow.stageOp(blobChange("a"));
  const error = await assertRejects(() => uow.commit(), Error, "HTTP 403");
  assert(!(error instanceof CommitUnreachableError));
});

Deno.test("commit-log unit with an outbox: a commit that cannot reach the storage and cannot record its give-up says the change may land (swamp-club#3759)", async () => {
  const sink = new OutboxMemorySink();
  const down = { on: false };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, failingWhen(memory(), down, refused)),
  );
  await uow.stageOp(blobChange("a"));
  sink.beforeAppend = () => {
    throw new Error("disk full");
  };
  await assertRejects(() => uow.checkpoint(), Error, "disk full");
  assertEquals(sink.entries.size, 1);
  down.on = true;
  sink.beforeRemove = () => {
    throw new Error("outbox locked");
  };
  const error = await assertRejects(() => uow.commit(), MayLandLaterError);
  assert(!(error instanceof CommitUnreachableError));
});

Deno.test("commit-log unit with an outbox: prepares each commit with its base before appending, and settles it once landed", async () => {
  const sink = new OutboxMemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { fence: 3 }),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.checkpoint();
  await uow.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await uow.commit();
  const [first, second] = sink.landed;
  assertEquals(sink.events, [
    `prepare:${first.txnId}`,
    `append:${first.txnId}`,
    `settle:${first.txnId}`,
    `prepare:${second.txnId}`,
    `append:${second.txnId}`,
    `settle:${second.txnId}`,
  ]);
  assertEquals(sink.entries.size, 0);
});

Deno.test("commit-log unit with an outbox: the base is the head read under the partition lock, and a seq-gap rebuild prepares again", async () => {
  const sink = new OutboxMemorySink();
  const bases: { seq: number; txnId: string | undefined }[] = [];
  const prepare = sink.outbox.prepare;
  Object.assign(sink.outbox, {
    prepare: (preparation: Parameters<typeof prepare>[0]) => {
      bases.push(preparation.base);
      return prepare(preparation);
    },
  });
  let raced = false;
  sink.beforeAppend = async () => {
    if (raced) return;
    raced = true;
    await sink.append(
      modelCommit(1, [await savePut("z", 1)], { txnId: "other" }),
    );
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.commit();
  assertEquals(bases, [
    { seq: 0, txnId: undefined },
    { seq: 1, txnId: "other" },
  ]);
  assertEquals(sink.entries.size, 0);
});

Deno.test("commit-log unit with an outbox: a failed append keeps the entry while the unit is open; a failed commit discards it", async () => {
  const sink = new OutboxMemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  sink.beforeAppend = () => {
    throw new Error("disk full");
  };
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), Error, "disk full");
  assertEquals(sink.entries.size, 1, "durable while the unit may retry");
  const [txnId] = [...sink.entries.keys()];
  await assertRejects(() => uow.commit(), Error, "disk full");
  assertEquals(sink.entries.size, 0, "the failure was reported");
  // Durable: a discard a power cut undid could be landed by a recovery.
  assertEquals(removals(sink), [`discard:${txnId}`]);
});

Deno.test("commit-log unit with an outbox: a failed discard leaves the commit's own error to the caller", async () => {
  const sink = new OutboxMemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  sink.beforeAppend = () => {
    throw new Error("disk full");
  };
  sink.beforeRemove = () => {
    throw new Error("outbox locked");
  };
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.commit(), Error, "disk full");
});

Deno.test("commit-log unit with an outbox: abandon discards what it prepared", async () => {
  const sink = new OutboxMemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let fail = true;
  sink.beforeAppend = () => {
    if (fail) throw new Error("transient");
  };
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint());
  const [txnId] = [...sink.entries.keys()];
  fail = false;
  await uow.abandon();
  assertEquals(sink.entries.size, 0);
  assertEquals(sink.landed, []);
  assertEquals(removals(sink), [`discard:${txnId}`]);
});

Deno.test("commit-log unit with an outbox: a refusal discards the refused entry and the unit's run entries, and held runs are never prepared", async () => {
  const sink = new OutboxMemorySink();
  const options = unitOptions(sink, memory());
  let runFails = true;
  sink.beforeAppend = (commit) => {
    if (runFails && commit.partition.equals(runPartition())) {
      runFails = false;
      throw new Error("transient");
    }
  };
  const first = createCommitLogUnitOfWork(contextHook(), options);
  await first.stageOp({
    partition: MODEL,
    op: await savePut("a", 1, "a", "absent"),
  });
  await first.commit();
  const settled = removals(sink);
  assertEquals(settled.length, 1);
  assert(settled[0].startsWith("settle:"), "the landed commit settles");
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp({ partition: runPartition(), op: await runPut("r1") });
  await assertRejects(() => uow.checkpoint(), Error, "transient");
  const runTxn = [...sink.entries.keys()];
  assertEquals(runTxn.length, 1);
  await uow.stageOp({
    partition: MODEL,
    op: await savePut("a", 1, "again", "absent"),
  });
  await uow.stageOp({ partition: runPartition(), op: await runPut("r2") });
  const error = await assertRejects(
    () => uow.checkpoint(),
    PartitionsRefusedError,
  );
  assert(error.heldRuns.length > 0);
  assertEquals(sink.entries.size, 0, "no run entry outlives the refusal");
  const discarded = removals(sink).slice(1);
  assertEquals(discarded.length, 2, "the refused entry and the run entry");
  assert(
    discarded.every((event) => event.startsWith("discard:")),
    `a refusal discards durably, never settles: ${discarded}`,
  );
  assertEquals(
    sink.events.filter((event) => event.startsWith("prepare:")).length,
    3,
    "the first unit, the failed run and the refused model commit; the held run never",
  );
  uow.acknowledgeRefusals();
  await uow.abandon();
});

Deno.test("commit-log unit with an outbox: chunks are checked before the append only when a sweep may have overlapped", async () => {
  for (const overlap of [false, true]) {
    const sink = new OutboxMemorySink();
    const options = unitOptions(sink, memory());
    sink.sweepStates = [
      { epoch: 4, active: false },
      { epoch: overlap ? 5 : 4, active: false },
    ];
    let presentAtAppend: boolean | undefined;
    sink.beforeHead = () => options.storage.chunks.clear();
    sink.beforeAppend = () => {
      presentAtAppend = options.storage.chunks.size > 0;
    };
    const uow = createCommitLogUnitOfWork(contextHook(), options);
    await uow.stageOp(blobChange("x"));
    await uow.commit();
    assertEquals(presentAtAppend, overlap);
    assert(options.storage.chunks.size > 0);
  }
});

Deno.test("commit-log unit with an outbox: a retry older than the bound is refused before it is appended", async () => {
  const sink = new OutboxMemorySink();
  let now = AT.getTime();
  const options = unitOptions(sink, memory(), {
    clock: () => new Date(now),
  });
  let fail = true;
  sink.beforeAppend = () => {
    if (fail) throw new Error("transient");
  };
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), Error, "transient");
  fail = false;
  now += OUTBOX_RETRY_BOUND_MS + 1;
  const error = await assertRejects(
    () => uow.checkpoint(),
    PartitionsRefusedError,
  );
  assert(error instanceof CommitRejectedError);
  assertEquals(error.refusals[0].reason, "retry-expired");
  assertEquals(sink.landed, []);
  assertEquals(sink.entries.size, 0);
  uow.acknowledgeRefusals();
  await uow.commit();
});

Deno.test("commit-log unit with an outbox: abandon reports an expired checkpoint's unrecorded discard even after storage recovers (swamp-club#3685)", async () => {
  for (const storageRecovers of [false, true]) {
    const sink = new OutboxMemorySink();
    let now = AT.getTime();
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, memory(), { clock: () => new Date(now) }),
    );
    sink.beforeAppend = () => {
      throw new Error("transient append failure");
    };
    await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
    await assertRejects(
      () => uow.checkpoint(),
      Error,
      "transient append failure",
    );
    assertEquals(sink.entries.size, 1);

    const diskFull = new Error("database or disk is full");
    sink.outbox.abandon = () => Promise.reject(diskFull);
    sink.beforeRemove = () => {
      throw diskFull;
    };
    now += OUTBOX_RETRY_BOUND_MS + 1;
    const refusal = await assertRejects(
      () => uow.checkpoint(),
      PartitionsRefusedError,
    );
    assertEquals(refusal.refusals[0].reason, "retry-expired");
    if (storageRecovers) {
      sink.outbox.abandon = () => Promise.resolve();
      sink.beforeRemove = () => {};
    }

    const error = await assertRejects(() => uow.abandon(), MayLandLaterError);
    assert(error.cause instanceof CommitRejectedError);
    assertEquals(error.cause.reason, "retry-expired");
    assertEquals(error.reason, diskFull);
    assertEquals(sink.entries.size, 1);
    assertEquals(sink.landed, []);
  }
});

Deno.test("commit-log unit with an outbox: a writer that may overlap a sweep batch waits for it before its chunk check and its append (swamp-club#3586)", async () => {
  const sink = new OutboxMemorySink();
  const options = unitOptions(sink, memory());
  sink.sweepStates = [{ epoch: 4, active: true }, { epoch: 4, active: true }];
  // the batch in flight judged the chunks unreferenced before the prepare; run
  // to its end it deletes them, and its re-check, finding the entry, puts them
  // back
  let batchEnded = false;
  Object.assign(sink.outbox, {
    sweepBatch: () => {
      sink.events.push("batch");
      batchEnded = true;
      return Promise.resolve();
    },
  });
  let presentAtAppend: boolean | undefined;
  sink.beforeAppend = () => {
    if (!batchEnded) options.storage.chunks.clear();
    presentAtAppend = options.storage.chunks.size > 0;
  };
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(blobChange("x"));
  await uow.commit();
  assertEquals(presentAtAppend, true);
  const [commit] = sink.landed;
  assertEquals(sink.events.slice(0, 3), [
    `prepare:${commit.txnId}`,
    "batch",
    `append:${commit.txnId}`,
  ]);
});

Deno.test("commit-log unit with an outbox: the unit counts as open until its final flush and discards are done (swamp-club#3586)", async () => {
  for (const ending of ["commit", "abandon"] as const) {
    const sink = new OutboxMemorySink();
    const options = unitOptions(sink, memory(), {
      tracker: {
        opened: () => {},
        ended: () => sink.events.push("ended"),
        dropped: () => {},
      },
    });
    const uow = createCommitLogUnitOfWork(contextHook(), options);
    await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
    if (ending === "abandon") {
      sink.beforeAppend = () => {
        throw new Error("transient");
      };
      await assertRejects(() => uow.checkpoint(), Error, "transient");
      await uow.abandon();
    } else {
      await uow.commit();
    }
    assertEquals(sink.events.at(-1), "ended", ending);
    assertEquals(sink.events.filter((event) => event === "ended").length, 1);
  }
});

Deno.test("commit-log unit with an outbox: a retry refreshes the chunks it stored, and stores again what a sweep deleted, before it appends (swamp-club#3586)", async () => {
  const sink = new OutboxMemorySink();
  const options = unitOptions(sink, memory());
  let fail = true;
  let presentAtAppend: boolean | undefined;
  sink.beforeAppend = () => {
    if (fail) throw new Error("transient");
    presentAtAppend = options.storage.chunks.size > 0;
  };
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(blobChange("x"));
  await assertRejects(() => uow.checkpoint(), Error, "transient");
  options.storage.chunks.clear();
  fail = false;
  await uow.commit();
  assertEquals(presentAtAppend, true);
  assertEquals(sink.landed.length, 1);
});

Deno.test("commit-log unit with an outbox: a refusal in the unit's own commit whose give-up cannot be recorded says the change may land (swamp-club#3586)", async () => {
  for (const ending of ["commit", "checkpoint then commit"] as const) {
    const sink = new OutboxMemorySink();
    const options = unitOptions(sink, memory());
    const first = createCommitLogUnitOfWork(contextHook(), options);
    await first.stageOp({
      partition: MODEL,
      op: await savePut("a", 1, "a", "absent"),
    });
    await first.commit();
    Object.assign(sink.outbox, {
      abandon: () => Promise.reject(new Error("database or disk is full")),
    });
    sink.beforeRemove = () => {
      throw new Error("database or disk is full");
    };
    const uow = createCommitLogUnitOfWork(contextHook(), options);
    await uow.stageOp({
      partition: MODEL,
      op: await savePut("a", 1, "again", "absent"),
    });
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    if (ending === "checkpoint then commit") {
      await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
      uow.acknowledgeRefusals();
    }
    const error = await assertRejects(() => uow.commit(), MayLandLaterError);
    assert(error.message.includes("disk is full"), ending);
  }
});

class SyncingStorage extends MemoryStorage {
  failSync = false;

  constructor(readonly events: string[]) {
    super({ maxChunkBytes: 32 * 1024 });
  }

  syncChunkDirectories(
    _namespace: string,
    hashes: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    if (this.failSync) return Promise.reject(new Error("fsync failed"));
    this.events.push(`sync:${[...hashes].sort().join(",")}`);
    return Promise.resolve();
  }
}

async function syncEventOf(content: Uint8Array): Promise<string> {
  const { parts } = await new ChunkStore(memory()).refOf(
    content,
    new AbortController().signal,
  );
  return `sync:${[...new Set(parts.map((p) => p.sha256))].sort().join(",")}`;
}

Deno.test("commit-log unit with an outbox: one chunk directory barrier covers the group's chunks, a dedupe hit's included, before the prepare (swamp-club#3617)", async () => {
  const sink = new OutboxMemorySink();
  const storage = new SyncingStorage(sink.events);
  const options = unitOptions(sink, storage);
  const sync = await syncEventOf(bytesOf(100 * 1024));

  const first = createCommitLogUnitOfWork(contextHook(), options);
  await first.stageOp(blobChange("x"));
  await first.commit();
  const [landed] = sink.landed;
  assertEquals(sink.events, [
    sync,
    `prepare:${landed.txnId}`,
    `append:${landed.txnId}`,
    `settle:${landed.txnId}`,
  ]);

  sink.events.length = 0;
  const puts = storage.puts();
  const second = createCommitLogUnitOfWork(contextHook(), options);
  await second.stageOp(blobChange("y"));
  await second.commit();
  assertEquals(storage.puts(), puts);
  assertEquals(sink.events.slice(0, 2), [
    sync,
    `prepare:${sink.landed[1].txnId}`,
  ]);
});

Deno.test("commit-log unit without an outbox: the chunk directory barrier runs before the append (swamp-club#3617)", async () => {
  const sink = new MemorySink();
  const events: string[] = [];
  sink.beforeAppend = (commit) => {
    events.push(`append:${commit.txnId}`);
  };
  const options = unitOptions(sink, new SyncingStorage(events));
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(blobChange("x"));
  await uow.commit();
  assertEquals(events, [
    await syncEventOf(bytesOf(100 * 1024)),
    `append:${sink.landed[0].txnId}`,
  ]);
});

Deno.test("commit-log unit with an outbox: a group whose content is all inline has no chunk directory barrier (swamp-club#3617)", async () => {
  const sink = new OutboxMemorySink();
  const options = unitOptions(sink, new SyncingStorage(sink.events));
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.commit();
  assertEquals(sink.events.filter((e) => e.startsWith("sync:")), []);
  assertEquals(sink.landed.length, 1);
});

Deno.test("commit-log unit with an outbox: a failed chunk directory barrier prepares and appends nothing, and the next unit syncs the chunks again (swamp-club#3617)", async () => {
  const sink = new OutboxMemorySink();
  const storage = new SyncingStorage(sink.events);
  const options = unitOptions(sink, storage);
  storage.failSync = true;
  const failed = createCommitLogUnitOfWork(contextHook(), options);
  await failed.stageOp(blobChange("x"));
  await assertRejects(() => failed.commit(), Error, "fsync failed");
  assertEquals(sink.events, []);
  assertEquals(sink.landed, []);
  assertEquals(sink.entries.size, 0);

  storage.failSync = false;
  const next = createCommitLogUnitOfWork(contextHook(), options);
  await next.stageOp(blobChange("x"));
  await next.commit();
  assertEquals(sink.events[0], await syncEventOf(bytesOf(100 * 1024)));
  assertEquals(sink.events[1], `prepare:${sink.landed[0].txnId}`);
});

Deno.test("commit-log unit with an outbox: chunks stored again before or after the append get their own barrier (swamp-club#3617)", async () => {
  const sink = new OutboxMemorySink();
  const storage = new SyncingStorage(sink.events);
  const options = unitOptions(sink, storage);
  const sync = await syncEventOf(bytesOf(100 * 1024));
  sink.sweepStates = [
    { epoch: 4, active: false },
    { epoch: 5, active: false },
  ];
  sink.beforeHead = () => storage.chunks.clear();
  sink.afterAppend = () => storage.chunks.clear();
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(blobChange("x"));
  await uow.commit();
  const [landed] = sink.landed;
  assertEquals(sink.events, [
    sync,
    `prepare:${landed.txnId}`,
    sync,
    `append:${landed.txnId}`,
    sync,
    `settle:${landed.txnId}`,
  ]);
  assert(storage.chunks.size > 0);
});

function seededBytes(seed: number): Uint8Array {
  const bytes = new Uint8Array(100 * 1024);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) % 251;
  return bytes;
}

function seededChange(name: string, seed: number) {
  return {
    partition: MODEL,
    put: {
      intent: modelIntent({ kind: "data.save", name, version: 1 }),
      key: dataKey(name, 1),
      content: seededBytes(seed),
    },
  };
}

async function withRecordingFs(
  events: string[],
  fn: (
    storage: FileSystemStorage,
    chunkPath: (sha256: string) => string,
    hooks: { syncFile?: () => Promise<void> },
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-uow-barrier-" });
  const chunkPath = (sha256: string) =>
    join(dir, "_blobs", "_default", "sha256", sha256.slice(0, 2), sha256);
  const hooks: { syncFile?: () => Promise<void> } = {};
  const storage = new FileSystemStorage(dir, {
    syncFile: async (file) => {
      await hooks.syncFile?.();
      await file.sync();
    },
    syncDirectory: (path) => {
      events.push(`dir:${path}`);
      return Promise.resolve();
    },
    syncedAncestors: new Map(),
    durableChunks: new Map(),
  });
  try {
    await fn(storage, chunkPath, hooks);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function hashOf(bytes: Uint8Array): Promise<string> {
  return (await new ChunkStore(memory()).refOf(
    bytes,
    new AbortController().signal,
  )).sha256;
}

async function present(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test("commit-log unit with an outbox: a group's new chunks are synced together before any is renamed, then one directory barrier, then the prepare (swamp-club#3617)", async () => {
  const sink = new OutboxMemorySink();
  await withRecordingFs(sink.events, async (storage, chunkPath, hooks) => {
    const seeds = [1, 2, 3];
    const paths = await Promise.all(
      seeds.map(async (seed) => chunkPath(await hashOf(seededBytes(seed)))),
    );
    let entered = 0;
    hooks.syncFile = async () => {
      entered++;
      await waitFor(() => entered === seeds.length, "every file sync", {
        timeoutMs: 2_000,
        intervalMs: 1,
      });
      let renamed = 0;
      for (const path of paths) if (await present(path)) renamed++;
      sink.events.push(`file:${renamed}`);
    };
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, storage),
    );
    for (const seed of seeds) {
      await uow.stageOp(seededChange(`x${seed}`, seed));
    }
    await uow.commit();
    const [landed] = sink.landed;
    const prepareAt = sink.events.indexOf(`prepare:${landed.txnId}`);
    const before = sink.events.slice(0, prepareAt);
    assertEquals(before.filter((e) => e.startsWith("file:")), [
      "file:0",
      "file:0",
      "file:0",
    ]);
    const dirs = before.filter((e) => e.startsWith("dir:"));
    const shards = [...new Set(paths.map((path) => `dir:${dirname(path)}`))];
    for (const shard of shards) {
      assertEquals(dirs.filter((e) => e === shard).length, 1, shard);
    }
    assertEquals(
      before.findIndex((e) => e.startsWith("dir:")),
      seeds.length,
    );
    for (const path of paths) assert(await present(path));
  });
});

Deno.test("commit-log unit with an outbox: a dedupe hit on chunks this process made durable syncs no directory (swamp-club#3617)", async () => {
  const sink = new OutboxMemorySink();
  await withRecordingFs(sink.events, async (storage) => {
    const options = unitOptions(sink, storage);
    const first = createCommitLogUnitOfWork(contextHook(), options);
    await first.stageOp(seededChange("x", 1));
    await first.commit();
    assert(sink.events.some((e) => e.startsWith("dir:")));

    sink.events.length = 0;
    const second = createCommitLogUnitOfWork(contextHook(), options);
    await second.stageOp(seededChange("y", 1));
    await second.commit();
    assertEquals(sink.events, [
      `prepare:${sink.landed[1].txnId}`,
      `append:${sink.landed[1].txnId}`,
      `settle:${sink.landed[1].txnId}`,
    ]);
  });
});

Deno.test("commit-log unit with an outbox: a failed file sync prepares nothing and leaves none of the group's chunks in place (swamp-club#3617)", async () => {
  const sink = new OutboxMemorySink();
  await withRecordingFs(sink.events, async (storage, chunkPath, hooks) => {
    let syncs = 0;
    hooks.syncFile = () =>
      ++syncs === 2
        ? Promise.reject(new Error("disk gone"))
        : Promise.resolve();
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, storage),
    );
    await uow.stageOp(seededChange("x1", 1));
    await uow.stageOp(seededChange("x2", 2));
    await assertRejects(() => uow.commit(), Error, "disk gone");
    assertEquals(sink.landed, []);
    assertEquals(sink.events.filter((e) => e.startsWith("prepare:")), []);
    for (const seed of [1, 2]) {
      const path = chunkPath(await hashOf(seededBytes(seed)));
      assertEquals(await present(path), false, path);
      const left = await present(dirname(path))
        ? [...Deno.readDirSync(dirname(path))]
        : [];
      assertEquals(left, []);
    }
  });
});

Deno.test("commit-log unit with an outbox: a commit the sink queues offline keeps its entry, marked, and the unit commits (swamp-club#4195)", async () => {
  const sink = new OutboxMemorySink();
  const queued: string[] = [];
  sink.outbox.queue = (keys) => {
    for (const key of keys) queued.push(key.txnId);
    return Promise.resolve();
  };
  sink.beforeAppend = (commit) => {
    throw new CommitQueuedOfflineError(commit.partition);
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.commit();
  const [txnId] = [...sink.entries.keys()];
  assertEquals(queued, [txnId]);
  assertEquals(removals(sink), []);
  assertEquals(sink.entries.size, 1);
});

Deno.test("commit-log unit with an outbox: a commit the sink will queue offline is prepared already marked offline, before it is appended (swamp-club#4195)", async () => {
  const sink = new OutboxMemorySink();
  const queuesOffline = sink as { queuesOffline?: () => Promise<boolean> };
  queuesOffline.queuesOffline = () => Promise.resolve(true);
  let atAppend: boolean | undefined;
  sink.outbox.queue = () => Promise.resolve();
  sink.beforeAppend = (commit) => {
    atAppend = sink.entries.get(commit.txnId)?.queuedOffline;
    throw new CommitQueuedOfflineError(commit.partition);
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.commit();
  assertEquals(atAppend, true);

  const online = new OutboxMemorySink();
  let pendingAtAppend: boolean | undefined;
  online.beforeAppend = (commit) => {
    pendingAtAppend = online.entries.get(commit.txnId)?.queuedOffline;
  };
  const onlineUow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(online, memory()),
  );
  await onlineUow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await onlineUow.commit();
  assertEquals(pendingAtAppend, undefined);
});

Deno.test("commit-log unit with an outbox: a commit that may have landed keeps its entry for the next recovery, and says it may land (swamp-club#4195)", async () => {
  const sink = new OutboxMemorySink();
  sink.outbox.landedSeq = () => Promise.reject(new Error("serve is down"));
  sink.beforeAppend = () => {
    throw new Error("the reply was lost");
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.commit(), MayLandLaterError);
  assertEquals(removals(sink), []);
  assertEquals(sink.entries.size, 1, "the entry was given up");
});

Deno.test("commit-log unit with an outbox: a retry withdrawn since its failed attempt discards the entry that attempt prepared, so no recovery lands it (swamp-club#4171)", async () => {
  const sink = new OutboxMemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let withdrawn = false;
  await uow.stageOp({
    partition: MODEL,
    put: {
      intent: modelIntent({ kind: "data.save", name: "a", version: 1 }),
      key: dataKey("a", 1),
      content: new TextEncoder().encode("stale"),
      withdrawn: () => withdrawn,
    },
  });
  sink.beforeAppend = () => {
    throw new Error("connection lost");
  };
  await assertRejects(() => uow.checkpoint(), Error, "connection lost");
  assertEquals(sink.entries.size, 1);

  sink.beforeAppend = () => {};
  withdrawn = true;
  await uow.commit();

  assertEquals(sink.entries.size, 0);
  assert(sink.events.some((event) => event.startsWith("discard:")));
  assertEquals(sink.landed, []);
});

Deno.test("commit-log unit with an outbox: a retry partly withdrawn since its failed attempt lands the rest and settles its entry (swamp-club#4171)", async () => {
  const sink = new OutboxMemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let withdrawn = false;
  const put = (name: string, guarded: boolean) => ({
    partition: MODEL,
    put: {
      intent: modelIntent({ kind: "data.save", name, version: 1 }),
      key: dataKey(name, 1),
      content: new TextEncoder().encode(name),
      ...(guarded ? { withdrawn: () => withdrawn } : {}),
    },
  });
  await uow.stageOp(put("dropped", true));
  await uow.stageOp(put("kept", false));
  sink.beforeAppend = () => {
    throw new Error("connection lost");
  };
  await assertRejects(() => uow.checkpoint(), Error, "connection lost");
  assertEquals(sink.entries.size, 1);

  sink.beforeAppend = () => {};
  withdrawn = true;
  await uow.commit();

  assertEquals(sink.landed.length, 1);
  assertEquals(
    sink.landed[0].ops.map((op) => op.kind === "put" ? op.key.toString() : ""),
    [dataKey("kept", 1).toString()],
  );
  assertEquals(sink.entries.size, 0);
});

Deno.test("commit-log unit with an outbox: a landing that cannot be read may have landed only when its group has effects", async () => {
  for (const run of [false, true]) {
    resetCommandLandedForTesting();
    try {
      const sink = new OutboxMemorySink();
      sink.outbox.landedSeq = () => Promise.reject(new Error("serve is down"));
      sink.beforeAppend = () => {
        throw new Error("the reply was lost");
      };
      const uow = createCommitLogUnitOfWork(
        contextHook(),
        unitOptions(sink, memory()),
      );
      await uow.stageOp(
        run
          ? { partition: runPartition(), op: await runPut("r") }
          : { partition: MODEL, op: await savePut("a", 1) },
      );
      await assertRejects(() => uow.commit(), MayLandLaterError);
      assertEquals(commandMayHaveLanded(), !run, run ? "run" : "data");
    } finally {
      resetCommandLandedForTesting();
    }
  }
});

Deno.test("commit-log unit with an outbox: a refused mixed group whose give-up cannot be recorded may have landed, through its data partition's intents", async () => {
  resetCommandLandedForTesting();
  try {
    const sink = new OutboxMemorySink();
    const options = unitOptions(sink, memory());
    const first = createCommitLogUnitOfWork(contextHook(), options);
    await first.stageOp({
      partition: MODEL,
      op: await savePut("a", 1, "a", "absent"),
    });
    await first.commit();
    resetCommandLandedForTesting();
    Object.assign(sink.outbox, {
      abandon: () => Promise.reject(new Error("database or disk is full")),
    });
    sink.beforeRemove = () => {
      throw new Error("database or disk is full");
    };
    const uow = createCommitLogUnitOfWork(contextHook(), options);
    await uow.stageOp({
      partition: MODEL,
      op: await savePut("a", 1, "again", "absent"),
    });
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    await assertRejects(() => uow.commit(), MayLandLaterError);
    assertEquals(commandMayHaveLanded(), true);
  } finally {
    resetCommandLandedForTesting();
  }
});

Deno.test("commit-log unit with an outbox: an end whose give-up cannot be recorded may have landed only for the groups it lost", async () => {
  for (const run of [false, true]) {
    resetCommandLandedForTesting();
    try {
      const sink = new OutboxMemorySink();
      const down = { on: false };
      const uow = createCommitLogUnitOfWork(
        contextHook(),
        unitOptions(sink, failingWhen(memory(), down, refused)),
      );
      await uow.stageOp(
        run
          ? { partition: runPartition(), op: await runPut("r") }
          : blobChange("a"),
      );
      sink.beforeAppend = () => {
        throw new Error("disk full");
      };
      await assertRejects(() => uow.checkpoint(), Error, "disk full");
      down.on = true;
      sink.beforeRemove = () => {
        throw new Error("outbox locked");
      };
      await assertRejects(() => uow.commit(), MayLandLaterError);
      assertEquals(commandMayHaveLanded(), !run, run ? "run" : "data");
    } finally {
      resetCommandLandedForTesting();
    }
  }
});

Deno.test("commit-log unit with an outbox: a create refused for its name is discarded with why, any other refusal without (swamp-club#6615)", async () => {
  for (const reason of ["name-taken", "expect-failed"] as const) {
    const sink = new OutboxMemorySink();
    const told: unknown[] = [];
    const discard = sink.outbox.discard;
    sink.outbox.discard = (keys, refusal) => {
      told.push(refusal);
      return discard(keys);
    };
    sink.beforeAppend = () => {
      throw new CommitRejectedError(reason, "refused");
    };
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, memory()),
    );
    await uow.stageOp({
      partition: MODEL,
      op: await savePut("a", 1, "a", "absent"),
    });
    await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
    assertEquals(
      told,
      [
        reason === "name-taken"
          ? { reason: "refused", code: "name-taken" }
          : undefined,
      ],
    );
    uow.acknowledgeRefusals();
    await uow.abandon();
  }
});
