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
  assertStrictEquals,
} from "@std/assert";
import {
  CommitRejectedError,
  Partition,
} from "../../domain/datastore_v3/partition.ts";
import { createIntent } from "../../domain/datastore_v3/intent.ts";
import { SOLO_NAMESPACE } from "../../domain/data/namespace.ts";
import { MAX_COMMIT_OPS } from "../../domain/datastore_v3/commit.ts";
import {
  leaseOp,
  MAX_INLINE_BYTES,
  type PutOp,
  putOp,
  tombstoneOp,
} from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import {
  DATA_ID,
  dataKey,
  MemoryStorage,
  modelCommit,
  modelIntent,
  modelPartition,
  readAll,
  savePut,
  streamOf,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import {
  type ContentSource,
  PartitionsRefusedError,
  type TypedChange,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  unitOfWorkBinding,
  unitWrites,
  versionFloors,
} from "../persistence/unit_of_work_binding.ts";
import {
  checkpointFrom,
  commitLogParentFor,
  createCommitLogUnitOfWork,
  type LostWrites,
  partitionLockCountForTesting,
  PathOnlyChangeRefusedError,
  WriteAfterRefusalError,
} from "./commit_log_unit_of_work.ts";
import {
  AT,
  contextHook,
  MemorySink,
  OutboxMemorySink,
  RUN_ID,
  runIntent,
  runPartition,
  runPut,
  unitOptions,
  WORKFLOW_ID,
  WRITER,
} from "./commit_log_test_helpers.ts";
import {
  removedUnrecordedSince,
  tombstonedSince,
} from "./record_last_change.ts";
import { ServeCommitRejectedError } from "./serve_upstream_errors.ts";
import type { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";

function memory(): MemoryStorage {
  return new MemoryStorage({ maxChunkBytes: 32 * 1024 });
}

const MODEL = modelPartition();

function bytesOf(length: number, seed = 7): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + seed) % 251;
  return bytes;
}

async function contentOf(
  op: PutOp,
  storage: MemoryStorage,
): Promise<Uint8Array> {
  if ("inline" in op.content) {
    return Uint8Array.from(atob(op.content.inline), (c) => c.charCodeAt(0));
  }
  return await readAll(
    new ChunkStore(storage).read(
      SOLO_NAMESPACE,
      op.content.blob,
      new AbortController().signal,
    ),
  );
}

function pendingPut(
  name: string,
  content: ContentSource,
) {
  return {
    partition: MODEL,
    put: {
      intent: modelIntent({ kind: "data.save", name, version: 1 }),
      key: dataKey(name, 1),
      content,
    },
  };
}

Deno.test("createCommitLogUnitOfWork: commit lands one commit with the staged ops in order", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { fence: 3 }),
  );
  const a = await savePut("a", 1);
  const b = await savePut("b", 1);
  await uow.stageOp({ partition: MODEL, op: a });
  await uow.stageOp({ partition: MODEL, op: versionOp("a", 1) });
  await uow.stageOp({ partition: MODEL, op: b });
  await uow.commit();
  assertEquals(sink.landed.length, 1);
  const [commit] = sink.landed;
  assertEquals(commit.seq, 1);
  assertEquals(commit.namespace, "");
  assertEquals(commit.writer, WRITER);
  assertEquals(commit.fence, 3);
  assertEquals(commit.at, AT.toISOString());
  assertEquals(commit.ops.map((op) => op.kind), ["put", "data-version", "put"]);
  assertStrictEquals(commit.ops[0], a);
  assertEquals(uow.stagedOps().length, 3);
  assertEquals(uow.staged(), []);
});

Deno.test("createCommitLogUnitOfWork: the run partition commits last, the others in first-touched order", async () => {
  const sink = new MemorySink();
  const other = partitionOf({
    kind: "config",
    definitionKind: "workflow",
    name: "deploy",
  });
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: runPartition(), op: await runPut("r1") });
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.stageOp({
    partition: other,
    op: tombstoneOp({
      intent: createIntent({
        kind: "definition.delete",
        definition: { kind: "workflow", name: "deploy" },
      }),
      key: dataKey("x", 1),
    }),
  });
  await uow.stageOp({ partition: runPartition(), op: await runPut("r2") });
  await uow.commit();
  assertEquals(sink.appendCalls, [
    MODEL.toString(),
    other.toString(),
    runPartition().toString(),
  ]);
  assertEquals(sink.commitsOf(runPartition())[0].ops.length, 2);
});

Deno.test("createCommitLogUnitOfWork: each partition's commit gets its own txnId", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await uow.commit();
  const [first, second] = sink.landed;
  assert(first.txnId !== second.txnId);
});

Deno.test("createCommitLogUnitOfWork: small content is inlined, larger content is stored as chunks first", async () => {
  const sink = new MemorySink();
  const options = unitOptions(sink, memory());
  const small = bytesOf(MAX_INLINE_BYTES);
  const large = bytesOf(MAX_INLINE_BYTES + 1);
  sink.beforeAppend = async (commit) => {
    for (const op of commit.ops) {
      if (op.kind === "put" && "blob" in op.content) {
        const parts = op.content.blob.parts ??
          [{ sha256: op.content.blob.sha256 }];
        const present = await options.storage.has(
          "_default",
          parts.map((part) => part.sha256),
          new AbortController().signal,
        );
        assertEquals(present.size, parts.length);
      }
    }
  };
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("small", small));
  await uow.stageOp(pendingPut("large", large));
  await uow.commit();
  const [inline, chunked] = sink.landed[0].ops as PutOp[];
  assert("inline" in inline.content);
  assert("blob" in chunked.content);
  assertEquals(await contentOf(inline, options.storage), small);
  assertEquals(await contentOf(chunked, options.storage), large);
});

Deno.test("createCommitLogUnitOfWork: streamed content above the chunk size lands as the same blob as the equal bytes", async () => {
  const content = bytesOf(100 * 1024);
  const fromBytes = new MemorySink();
  const fromStream = new MemorySink();
  const a = unitOptions(fromBytes, memory());
  const b = unitOptions(fromStream, memory());
  const bytesUnit = createCommitLogUnitOfWork(contextHook(), a);
  await bytesUnit.stageOp(pendingPut("x", content));
  await bytesUnit.commit();
  const streamUnit = createCommitLogUnitOfWork(contextHook(), b);
  await streamUnit.stageOp(
    pendingPut("x", () => streamOf(content, [5, 7000, 3])),
  );
  await streamUnit.commit();
  const left = fromBytes.landed[0].ops[0] as PutOp;
  const right = fromStream.landed[0].ops[0] as PutOp;
  assert("blob" in left.content && "blob" in right.content);
  assert(left.content.blob.equals(right.content.blob));
  assert((right.content.blob.parts?.length ?? 0) > 1);
  assertEquals(await contentOf(right, b.storage), content);
});

Deno.test("createCommitLogUnitOfWork: streamed content within the inline limit is inlined", async () => {
  const sink = new MemorySink();
  const options = unitOptions(sink, memory());
  const content = bytesOf(MAX_INLINE_BYTES);
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("x", () => streamOf(content, [100, 100])));
  await uow.commit();
  const op = sink.landed[0].ops[0] as PutOp;
  assert("inline" in op.content);
  assertEquals(await contentOf(op, options.storage), content);
  assertEquals(options.storage.puts(), 0);
});

class FlakyStorage extends MemoryStorage {
  failNextPut = false;
  override put(
    namespace: string,
    sha256: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) {
    if (this.failNextPut) {
      this.failNextPut = false;
      return Promise.reject(new Error("bucket unreachable"));
    }
    return super.put(namespace, sha256, bytes, signal);
  }
}

Deno.test("createCommitLogUnitOfWork: an upload that fails partway is retried from a fresh stream and lands once", async () => {
  const sink = new MemorySink();
  const storage = new FlakyStorage({ maxChunkBytes: 32 * 1024 });
  const options = unitOptions(sink, storage);
  const content = bytesOf(100 * 1024);
  let opened = 0;
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("x", () => {
    opened++;
    return streamOf(content, [4096]);
  }));
  storage.failNextPut = true;
  await assertRejects(() => uow.checkpoint(), Error, "bucket unreachable");
  assertEquals(sink.landed, []);
  await uow.commit();
  assertEquals(opened, 2);
  assertEquals(sink.landed.length, 1);
  assertEquals(
    await contentOf(sink.landed[0].ops[0] as PutOp, storage),
    content,
  );
});

Deno.test("createCommitLogUnitOfWork: a source that throws surfaces unchanged and stays pending", async () => {
  const sink = new MemorySink();
  const failure = new Error("file gone");
  let fail = true;
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp(pendingPut("x", () => {
    if (fail) throw failure;
    return streamOf(bytesOf(10));
  }));
  const error = await assertRejects(() => uow.checkpoint());
  assertStrictEquals(error, failure);
  fail = false;
  await uow.commit();
  assertEquals(sink.landed.length, 1);
});

Deno.test("createCommitLogUnitOfWork: a retry after an append that landed but failed reports duplicate and lands once", async () => {
  const sink = new MemorySink();
  let fail = true;
  sink.afterAppend = () => {
    if (fail) {
      fail = false;
      throw new Error("connection lost after commit");
    }
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), Error, "connection lost");
  assertEquals(sink.landed.length, 1);
  await uow.commit();
  assertEquals(sink.landed.length, 1);
  assertEquals(sink.appendCalls.length, 2);
});

Deno.test("createCommitLogUnitOfWork: a failed head read releases the partition lock and keeps the group pending", async () => {
  const sink = new MemorySink();
  let fail = true;
  sink.beforeHead = () => {
    if (fail) {
      fail = false;
      throw new Error("store closed");
    }
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), Error, "store closed");
  assertEquals(partitionLockCountForTesting(sink), 0);
  await uow.commit();
  assertEquals(sink.landed.length, 1);
  assertEquals(partitionLockCountForTesting(sink), 0);
});

Deno.test("createCommitLogUnitOfWork: a refusal surfaces unchanged and later partitions are not appended", async () => {
  const sink = new MemorySink();
  await sink.append(
    modelCommit(1, [await savePut("seed", 1)], { fence: 5 }),
  );
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { fence: 3 }),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  const error = await assertRejects(() => uow.commit(), CommitRejectedError);
  assertEquals(error.reason, "stale-fence");
  assertEquals(sink.appendCalls, [MODEL.toString(), MODEL.toString()]);
  assertEquals(sink.commitsOf(runPartition()), []);
});

Deno.test("createCommitLogUnitOfWork: partitions committed before a failure stay committed", async () => {
  const sink = new MemorySink();
  sink.beforeAppend = (commit) => {
    if (commit.partition.equals(runPartition())) throw new Error("disk full");
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.commit(), Error, "disk full");
  assertEquals(sink.commitsOf(MODEL).length, 1);
  assertEquals(sink.commitsOf(runPartition()), []);
});

Deno.test("createCommitLogUnitOfWork: abandon discards, and stores no content", async () => {
  const sink = new MemorySink();
  const options = unitOptions(sink, memory());
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("large", bytesOf(MAX_INLINE_BYTES * 4)));
  await uow.abandon();
  assertEquals(sink.appendCalls, []);
  assertEquals(options.storage.puts(), 0);
  await assertRejects(() => uow.commit(), Error, "already abandoned");
});

Deno.test("createCommitLogUnitOfWork: abandon after a failed checkpoint appends nothing", async () => {
  const sink = new MemorySink();
  let fail = true;
  sink.beforeAppend = () => {
    if (fail) throw new Error("disk full");
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), Error, "disk full");
  fail = false;
  await uow.abandon();
  assertEquals(sink.landed, []);
  assertEquals(sink.appendCalls.length, 1);
});

Deno.test("createCommitLogUnitOfWork: checkpoint commits what is staged and keeps the unit open", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.checkpoint();
  assertEquals(sink.landed.map((commit) => commit.seq), [1]);
  await uow.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await uow.commit();
  assertEquals(sink.landed.map((commit) => commit.seq), [1, 2]);
  await assertRejects(() => uow.checkpoint(), Error, "after the unit");
});

Deno.test("createCommitLogUnitOfWork: a child's commit rolls its changes up into the root, which commits them", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await root.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await child.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await child.commit();
  assertEquals(sink.appendCalls, []);
  await root.commit();
  assertEquals(sink.landed.length, 1);
  assertEquals(sink.landed[0].ops.length, 2);
});

Deno.test("createCommitLogUnitOfWork: a child's abandon discards its changes, and the root's survive", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await root.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await child.stageOp({ partition: runPartition(), op: await runPut("r") });
  await child.abandon();
  await root.commit();
  assertEquals(sink.appendCalls, [MODEL.toString()]);
});

Deno.test("createCommitLogUnitOfWork: checkpoint on a child throws; its root commits", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await assertRejects(() => child.checkpoint(), Error, "its root commits");
});

Deno.test("checkpointFrom: commits what an open child and its ancestors staged, and the child stays open (swamp-club#3587)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  const grandchild = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: child }),
  );
  await root.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await child.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await grandchild.stageOp({
    partition: runPartition(),
    op: await runPut("r"),
  });
  assertEquals(await checkpointFrom(grandchild), true);
  assertEquals(sink.appendCalls, [
    MODEL.toString(),
    runPartition().toString(),
  ]);
  await grandchild.stageOp({ partition: MODEL, op: await savePut("c", 1) });
  await grandchild.commit();
  await child.commit();
  await root.commit();
  assertEquals(sink.commitsOf(MODEL).map((commit) => commit.ops.length), [
    2,
    1,
  ]);
});

Deno.test("checkpointFrom: a later abandon of the child discards only what it staged after (swamp-club#3587)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await child.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await checkpointFrom(child);
  await child.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  const later = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await later.stageOp({ partition: MODEL, op: await savePut("c", 1) });
  await checkpointFrom(later);
  await child.abandon();
  await later.commit();
  await root.commit();
  const keys = sink.commitsOf(MODEL).flatMap((commit) =>
    commit.ops.map((op) => "key" in op ? op.key.toString() : op.kind)
  );
  assertEquals(keys, [dataKey("a", 1).toString(), dataKey("c", 1).toString()]);
});

Deno.test("checkpointFrom: an ended child goes on from its nearest open ancestor; an ended root or another unit commits nothing (swamp-club#3587)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await child.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await child.commit();
  assertEquals(await checkpointFrom(child), true);
  assertEquals(sink.landed.length, 1);
  const open = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await open.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await root.commit();
  assertEquals(await checkpointFrom(child), false);
  assertEquals(await checkpointFrom(root), false);
  assertEquals(await checkpointFrom(open), false);
  const other = {
    stage: () => Promise.resolve(),
    commit: () => Promise.resolve(),
    abandon: () => Promise.resolve(),
    staged: () => [],
  };
  assertEquals(await checkpointFrom(other), false);
  assertEquals(sink.landed.length, 1);
});

Deno.test("checkpointFrom: a put the child stages while the root appends what it handed over skips that stream, not a wedged checkpoint (swamp-club#3587)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reading!: () => void;
  const started = new Promise<void>((resolve) => {
    reading = resolve;
  });
  await child.stageOp(pendingPut("a", async () => {
    reading();
    await opened;
    throw new Deno.errors.NotFound("raw was pruned");
  }));
  const checkpoint = checkpointFrom(child);
  await started;
  await child.stageOp({
    partition: MODEL,
    op: tombstoneOp({
      intent: modelIntent({ kind: "data.gc", name: "a", version: 1 }),
      key: dataKey("a", 1),
    }),
  });
  release();
  assertEquals(await checkpoint, true);
  await child.commit();
  await root.commit();
  assertEquals(
    sink.commitsOf(MODEL).map((commit) => commit.ops.map((op) => op.kind)),
    [["tombstone"]],
  );
});

Deno.test("createCommitLogUnitOfWork: a unit over another hook is a root, not a child", () => {
  const sink = new MemorySink();
  const root = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  assertStrictEquals(commitLogParentFor(contextHook(), root), undefined);
});

Deno.test("createCommitLogUnitOfWork: a child that takes the root past MAX_COMMIT_OPS commits as several commits (swamp-club#3250)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  const op = tombstoneOp({
    intent: modelIntent({ kind: "data.delete", name: "a" }),
    key: dataKey("a", 1),
  });
  for (let i = 0; i < MAX_COMMIT_OPS - 2; i++) {
    await root.stageOp({ partition: MODEL, op });
  }
  for (let i = 0; i < 5; i++) await child.stageOp({ partition: MODEL, op });
  await child.commit();
  assertEquals(root.stagedOps().length, MAX_COMMIT_OPS + 3);
  await root.commit();
  assertEquals(
    sink.commitsOf(MODEL).map((commit) => commit.ops.length),
    [MAX_COMMIT_OPS, 3],
  );
  assertEquals(new Set(sink.commitsOf(MODEL).map((c) => c.txnId)).size, 2);
});

Deno.test("createCommitLogUnitOfWork: a child's batch is never split when it is handed up", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  const op = tombstoneOp({
    intent: modelIntent({ kind: "data.delete", name: "a" }),
    key: dataKey("a", 1),
  });
  for (let i = 0; i < MAX_COMMIT_OPS - 2; i++) {
    await root.stageOp({ partition: MODEL, op });
  }
  await child.stageOps([
    { partition: MODEL, op },
    { partition: MODEL, op },
    { partition: MODEL, op },
  ]);
  await child.commit();
  await root.commit();
  assertEquals(
    sink.commitsOf(MODEL).map((commit) => commit.ops.length),
    [MAX_COMMIT_OPS - 2, 3],
  );
});

async function refusingModel() {
  const sink = new MemorySink();
  await sink.append(
    modelCommit(1, [await savePut("seed", 1)], { fence: 5 }),
  );
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { fence: 3 }),
  );
  await uow.stageOps([
    { partition: MODEL, op: await savePut("a", 1) },
    { partition: MODEL, op: versionOp("a", 1) },
  ]);
  return { sink, uow };
}

const AUTO_ID = "55555555-5555-4555-8555-555555555555";
const AUTO = partitionOf({ kind: "definition", id: AUTO_ID });

function autoPut(): Promise<PutOp> {
  return putOp({
    intent: createIntent({
      kind: "auto-definition.save",
      autoDefinition: { id: AUTO_ID },
    }),
    key: RecordKey.create(`auto-definitions/${AUTO_ID}.yaml`),
    inline: btoa("auto"),
  });
}

Deno.test("createCommitLogUnitOfWork: a refused partition holds the run records back for the unit's life, until acknowledged (swamp-club#3257)", async () => {
  const { sink, uow } = await refusingModel();
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  const error = await assertRejects(
    () => uow.checkpoint(),
    PartitionsRefusedError,
  );
  assert(error instanceof CommitRejectedError);
  assertEquals(error.reason, "stale-fence");
  assertEquals(
    error.refusals.map((r) => [r.partition.toString(), r.reason, r.versions]),
    [[MODEL.toString(), "stale-fence", [{ dataId: DATA_ID, version: 1 }]]],
  );
  assertEquals(error.heldRuns.map(String), [runPartition().toString()]);
  await uow.stageOp({ partition: runPartition(), op: await runPut("r2") });
  const again = await assertRejects(
    () => uow.checkpoint(),
    PartitionsRefusedError,
  );
  assertEquals(again.refusals.map((r) => r.partition.toString()), [
    MODEL.toString(),
  ]);
  assertEquals(sink.commitsOf(runPartition()), []);
  uow.acknowledgeRefusals();
  await uow.commit();
  assertEquals(sink.commitsOf(runPartition()).length, 2);
  assertEquals(sink.commitsOf(MODEL).length, 1);
});

Deno.test("createCommitLogUnitOfWork: after a refusal the flush still commits the other partitions (swamp-club#3257)", async () => {
  const { sink, uow } = await refusingModel();
  await uow.stageOp({ partition: AUTO, op: await autoPut() });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  assertEquals(sink.commitsOf(AUTO).length, 1);
});

Deno.test("createCommitLogUnitOfWork: a root that commits without acknowledging throws the refusal and commits no run record (swamp-club#3257)", async () => {
  const { sink, uow } = await refusingModel();
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  const error = await assertRejects(
    () => uow.commit(),
    PartitionsRefusedError,
  );
  assertEquals(error.heldRuns.map(String), [runPartition().toString()]);
  assertEquals(sink.commitsOf(runPartition()), []);
});

Deno.test("createCommitLogUnitOfWork: a re-save of a held run supersedes the held record, and the run's other changes commit with it (swamp-club#3257)", async () => {
  const { sink, uow } = await refusingModel();
  const key = RecordKey.create(
    `workflow-runs/${WORKFLOW_ID}/workflow-run-${RUN_ID}.yaml`,
  );
  const runRecord = (source: ContentSource) => ({
    partition: runPartition(),
    put: { intent: runIntent(), key, content: source },
  });
  const held = countedStream(new TextEncoder().encode("names refused data"));
  await uow.stageOp(runRecord(held));
  await uow.stageOp({
    partition: runPartition(),
    op: await runPut("snapshot"),
  });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  await uow.stageOp(runRecord(new TextEncoder().encode("step failed")));
  uow.acknowledgeRefusals();
  await uow.commit();
  assertEquals(held.opened, 0);
  assertEquals(
    sink.commitsOf(runPartition()).flatMap((commit) =>
      commit.ops.map((op) => op.kind === "put" ? op.key.toString() : op.kind)
    ),
    [
      `workflow-runs/${WORKFLOW_ID}/${RUN_ID}.yaml`,
      key.toString(),
    ],
  );
});

Deno.test("createCommitLogUnitOfWork: acknowledging another partition's refusals keeps this one's, so the root still holds its run records (swamp-club#4578)", async () => {
  const { sink, uow } = await refusingModel();
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  uow.acknowledgeRefusals([AUTO]);
  const error = await assertRejects(
    () => uow.commit(),
    PartitionsRefusedError,
  );
  assertEquals(error.refusals.map((r) => r.partition.toString()), [
    MODEL.toString(),
  ]);
  assertEquals(sink.commitsOf(runPartition()), []);
});

Deno.test("createCommitLogUnitOfWork: acknowledging the refused partition by name releases the run records (swamp-club#4578)", async () => {
  const { sink, uow } = await refusingModel();
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  uow.acknowledgeRefusals([AUTO, MODEL]);
  await uow.commit();
  assertEquals(sink.commitsOf(runPartition()).length, 1);
});

Deno.test("createCommitLogUnitOfWork: an unacknowledged refusal is reported with every later one, and every flush throws until acknowledged (swamp-club#3257)", async () => {
  const { sink, uow } = await refusingModel();
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  await uow.stageOp({ partition: AUTO, op: await autoPut() });
  const again = await assertRejects(
    () => uow.checkpoint(),
    PartitionsRefusedError,
  );
  assertEquals(sink.commitsOf(AUTO).length, 1);
  assertEquals(again.refusals.map((r) => r.partition.toString()), [
    MODEL.toString(),
  ]);
  await uow.stageOps([
    { partition: MODEL, op: await savePut("b", 1) },
    { partition: MODEL, op: versionOp("b", 1) },
  ]);
  const both = await assertRejects(
    () => uow.checkpoint(),
    PartitionsRefusedError,
  );
  assertEquals(both.refusals.length, 2);
  uow.acknowledgeRefusals();
  await uow.commit();
});

Deno.test("createCommitLogUnitOfWork: a transient failure after a refusal in the same flush surfaces the refusal, with the failure as its cause (swamp-club#3257)", async () => {
  const { sink, uow } = await refusingModel();
  await uow.stageOp({ partition: AUTO, op: await autoPut() });
  let fail = true;
  sink.beforeAppend = (commit) => {
    if (fail && commit.partition.equals(AUTO)) throw new Error("disk full");
  };
  const error = await assertRejects(
    () => uow.checkpoint(),
    PartitionsRefusedError,
  );
  assertEquals(error.refusals.map((r) => r.partition.toString()), [
    MODEL.toString(),
  ]);
  assert(error.cause instanceof Error);
  assertEquals(error.cause.message, "disk full");
  fail = false;
  uow.acknowledgeRefusals();
  await uow.commit();
  assertEquals(sink.commitsOf(AUTO).length, 1);
});

Deno.test("createCommitLogUnitOfWork: only a root acknowledges refusals, and abandon forgets them (swamp-club#3257)", async () => {
  const hook = contextHook();
  const sink = new MemorySink();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(hook, {
    ...unitOptions(sink, memory()),
    parent: root,
  });
  try {
    await assertRejects(
      () => Promise.resolve().then(() => child.acknowledgeRefusals()),
      Error,
      "child unit of work",
    );
  } finally {
    await child.abandon();
    await root.abandon();
  }
  const { uow } = await refusingModel();
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  await uow.abandon();
});

function raceNext(sink: MemorySink, n: number): void {
  let left = n;
  let inside = false;
  sink.beforeAppend = async () => {
    if (left === 0 || inside) return;
    left--;
    inside = true;
    try {
      const head = await sink.head("", MODEL);
      await sink.append(modelCommit(head.seq + 1, [await savePut("other", 1)], {
        txnId: crypto.randomUUID(),
      }));
    } finally {
      inside = false;
    }
  };
}

Deno.test("createCommitLogUnitOfWork: a seq gap is retried at the new head within the same flush", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  raceNext(sink, 1);
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL).map((commit) => commit.seq), [1, 2]);
});

Deno.test("createCommitLogUnitOfWork: a seq gap on every attempt keeps the partition pending for the next checkpoint", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  raceNext(sink, 2);
  const error = await assertRejects(
    () => uow.checkpoint(),
    CommitRejectedError,
  );
  assertEquals(error.reason, "seq-gap");
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL).map((commit) => commit.seq), [1, 2, 3]);
});

Deno.test("createCommitLogUnitOfWork: a failed commit ends the unit, so retrying means checkpointing first", async () => {
  const sink = new MemorySink();
  let fail = true;
  sink.beforeAppend = () => {
    if (fail) throw new Error("disk full");
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.commit(), Error, "disk full");
  fail = false;
  await assertRejects(() => uow.commit(), Error, "already committed");
  await assertRejects(() => uow.checkpoint(), Error, "after the unit");
  assertEquals(sink.landed, []);
});

Deno.test("createCommitLogUnitOfWork: a change staged on an ended child goes to its open root", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await child.commit();
  await child.stageOp({ partition: MODEL, op: await savePut("late", 1) });
  await root.commit();
  assertEquals(sink.landed[0].ops.length, 1);
});

Deno.test("createCommitLogUnitOfWork: a change staged on an abandoned child is refused, not rolled up", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await child.abandon();
  await assertRejects(
    async () =>
      child.stageOp({ partition: MODEL, op: await savePut("late", 1) }),
    Error,
    "already abandoned",
  );
  await root.commit();
  assertEquals(sink.appendCalls, []);
});

Deno.test("createCommitLogUnitOfWork: a pending put with a bad expect is refused where it is staged", async () => {
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(new MemorySink(), memory()),
  );
  const change = pendingPut("a", bytesOf(4));
  await assertRejects(() =>
    uow.stageOp({
      ...change,
      put: { ...change.put, expect: { sha256: "not-a-digest" } },
    })
  );
  assertEquals(uow.stagedOps(), []);
});

Deno.test("createCommitLogUnitOfWork: bytes are copied when staged, so reusing the buffer changes nothing", async () => {
  const sink = new MemorySink();
  const options = unitOptions(sink, memory());
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  const buffer = bytesOf(16);
  const original = buffer.slice();
  await uow.stageOp(pendingPut("a", buffer));
  buffer.fill(0);
  await uow.commit();
  assertEquals(
    await contentOf(sink.landed[0].ops[0] as PutOp, options.storage),
    original,
  );
});

Deno.test("createCommitLogUnitOfWork: a change staged on an ended root is refused", async () => {
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(new MemorySink(), memory()),
  );
  await uow.commit();
  await assertRejects(
    async () => uow.stageOp({ partition: MODEL, op: await savePut("late", 1) }),
    Error,
    "already committed",
  );
});

Deno.test("createCommitLogUnitOfWork: a path-only change is refused, naming it", async () => {
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(new MemorySink(), memory()),
  );
  const error = await assertRejects(
    () => uow.stage({ kind: "write", path: "/cache/data/a/raw" }),
    PathOnlyChangeRefusedError,
  );
  assertEquals(
    error.message,
    "A datastore write of /cache/data/a/raw was staged without its intent " +
      "and content; a v3 datastore commits only typed changes, so it was " +
      "refused",
  );
  assertEquals(uow.staged(), []);
});

Deno.test("createCommitLogUnitOfWork: a change for another partition is refused where it is staged", async () => {
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(new MemorySink(), memory()),
  );
  await assertRejects(
    async () =>
      uow.stageOp({ partition: runPartition(), op: await savePut("a", 1) }),
    Error,
    "was staged for partition",
  );
  await assertRejects(
    () =>
      uow.stageOp({
        partition: runPartition(),
        put: pendingPut("a", bytesOf(4)).put,
      }),
    Error,
    "was staged for partition",
  );
  assertEquals(uow.stagedOps(), []);
});

Deno.test("createCommitLogUnitOfWork: a lease op is refused", async () => {
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(new MemorySink(), memory()),
  );
  await assertRejects(
    () =>
      uow.stageOp({
        partition: MODEL,
        op: leaseOp({ holder: "a", fence: 1 }),
      }),
    Error,
    "lease machinery",
  );
});

Deno.test("createCommitLogUnitOfWork: a partition past MAX_COMMIT_OPS commits as several commits, split between batches (swamp-club#3250)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const op = tombstoneOp({
    intent: modelIntent({ kind: "data.delete", name: "a" }),
    key: dataKey("a", 1),
  });
  for (let i = 0; i < MAX_COMMIT_OPS; i++) {
    await uow.stageOp({ partition: MODEL, op });
  }
  await uow.stageOps([{ partition: MODEL, op }, { partition: MODEL, op }]);
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await uow.commit();
  assertEquals(
    sink.commitsOf(MODEL).map((commit) => commit.ops.length),
    [MAX_COMMIT_OPS, 2],
  );
  assertEquals(sink.landed.at(-1)?.partition.kind, "run");
});

Deno.test("createCommitLogUnitOfWork: one batch over MAX_COMMIT_OPS for a partition is refused at stage", async () => {
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(new MemorySink(), memory()),
  );
  const op = tombstoneOp({
    intent: modelIntent({ kind: "data.delete", name: "a" }),
    key: dataKey("a", 1),
  });
  await assertRejects(
    () =>
      uow.stageOps(
        Array.from({ length: MAX_COMMIT_OPS + 1 }, () => ({
          partition: MODEL,
          op,
        })),
      ),
    Error,
    "stage it as smaller batches",
  );
  assertEquals(uow.stagedOps(), []);
});

Deno.test("createCommitLogUnitOfWork: a refused split drops the splits formed with it, not later groups", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const op = tombstoneOp({
    intent: modelIntent({ kind: "data.delete", name: "a" }),
    key: dataKey("a", 1),
  });
  await sink.append(modelCommit(1, [await savePut("seed", 1)]));
  await uow.stageOp({
    partition: MODEL,
    op: await savePut("seed", 1, "again", "absent"),
  });
  for (let i = 0; i < MAX_COMMIT_OPS; i++) {
    await uow.stageOp({ partition: MODEL, op });
  }
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await assertRejects(() => uow.checkpoint(), CommitRejectedError);
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  assertEquals(sink.commitsOf(MODEL).length, 1);
  assertEquals(sink.commitsOf(runPartition()), []);
  await uow.stageOp({ partition: MODEL, op: await savePut("later", 1) });
  uow.acknowledgeRefusals();
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL).length, 2);
  assertEquals(sink.commitsOf(runPartition()).length, 1);
});

function countedStream(bytes: Uint8Array) {
  const source = Object.assign(
    () => {
      source.opened++;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
    { opened: 0 },
  );
  return source;
}

Deno.test("createCommitLogUnitOfWork: a stream put superseded by a later tombstone of its key is never read", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const source = countedStream(bytesOf(20_000));
  await uow.stageOp(pendingPut("a", source));
  await uow.stageOp({ partition: MODEL, op: versionOp("a", 1) });
  await uow.stageOp({
    partition: MODEL,
    op: tombstoneOp({
      intent: modelIntent({ kind: "data.gc", name: "a", version: 1 }),
      key: dataKey("a", 1),
    }),
  });
  await uow.commit();
  assertEquals(source.opened, 0);
  assertEquals(
    sink.landed[0].ops.map((op) => op.kind),
    ["data-version", "tombstone"],
  );
  assertEquals(uow.stagedOps().length, 3);
});

Deno.test("createCommitLogUnitOfWork: a stream put superseded by a later put of its key, or one in a later child, is never read", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const first = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  const source = countedStream(bytesOf(20_000));
  await first.stageOp(pendingPut("a", source));
  await first.commit();
  const second = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await second.stageOp(pendingPut("a", new TextEncoder().encode("small")));
  await second.commit();
  await root.commit();
  assertEquals(source.opened, 0);
  assertEquals(sink.landed[0].ops.length, 1);
});

Deno.test("createCommitLogUnitOfWork: a put with an expect is never elided, nor one a later expect relies on", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const source = countedStream(new TextEncoder().encode("a"));
  await uow.stageOp(pendingPut("a", source));
  await uow.stageOp({
    partition: MODEL,
    op: tombstoneOp({
      intent: modelIntent({ kind: "data.delete", name: "a", version: 1 }),
      key: dataKey("a", 1),
      expect: "present",
    }),
  });
  await uow.commit();
  assertEquals(source.opened, 1);
  assertEquals(sink.landed[0].ops.map((op) => op.kind), ["put", "tombstone"]);
});

Deno.test("createCommitLogUnitOfWork: a retry reuses the content stored the first time", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const source = countedStream(bytesOf(20_000, 1));
  await uow.stageOp(pendingPut("a", source));
  let failures = 1;
  sink.beforeAppend = () => {
    if (failures-- > 0) throw new Error("append failed");
  };
  await assertRejects(() => uow.checkpoint(), Error, "append failed");
  assertEquals(source.opened, 1);
  await uow.commit();
  assertEquals(source.opened, 1);
  assertEquals(sink.commitsOf(MODEL).length, 1);
});

Deno.test("createCommitLogUnitOfWork: a pending put superseded before it is stored is elided, and its emptied group dropped", async () => {
  const sink = new MemorySink();
  const storage = new FlakyStorage({ maxChunkBytes: 32 * 1024 });
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, storage),
  );
  const source = countedStream(bytesOf(20_000, 4));
  await uow.stageOp(pendingPut("a", source));
  storage.failNextPut = true;
  await assertRejects(() => uow.checkpoint(), Error, "bucket unreachable");
  assertEquals(source.opened, 1);
  await uow.stageOp({
    partition: MODEL,
    op: tombstoneOp({
      intent: modelIntent({ kind: "data.gc", name: "a", version: 1 }),
      key: dataKey("a", 1),
    }),
  });
  await uow.commit();
  assertEquals(source.opened, 1);
  assertEquals(
    sink.commitsOf(MODEL).map((commit) => commit.ops.map((op) => op.kind)),
    [["tombstone"]],
  );
});

Deno.test("createCommitLogUnitOfWork: a put superseded while its group is being appended is skipped, not a wedged checkpoint", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reading!: () => void;
  const started = new Promise<void>((resolve) => {
    reading = resolve;
  });
  await uow.stageOp(pendingPut("a", async () => {
    reading();
    await opened;
    throw new Deno.errors.NotFound("raw was pruned");
  }));
  const checkpoint = uow.checkpoint();
  await started;
  await uow.stageOp({
    partition: MODEL,
    op: tombstoneOp({
      intent: modelIntent({ kind: "data.gc", name: "a", version: 1 }),
      key: dataKey("a", 1),
    }),
  });
  release();
  await checkpoint;
  await uow.commit();
  assertEquals(
    sink.commitsOf(MODEL).map((commit) => commit.ops.map((op) => op.kind)),
    [["tombstone"]],
  );
});

Deno.test("createCommitLogUnitOfWork: two units committing one partition at once take consecutive seqs", async () => {
  const sink = new MemorySink();
  const first = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const second = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await first.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await second.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await Promise.all([first.commit(), second.commit()]);
  assertEquals(sink.landed.map((commit) => commit.seq), [1, 2]);
  assertEquals(partitionLockCountForTesting(sink), 0);
});

Deno.test("createCommitLogUnitOfWork: binds the unit to its hook", () => {
  const hook = contextHook();
  const uow = createCommitLogUnitOfWork(
    hook,
    unitOptions(new MemorySink(), memory()),
  );
  assertStrictEquals(unitOfWorkBinding.boundHook(uow), hook);
});

Deno.test("createCommitLogUnitOfWork: an aborted signal rejects a commit that stores content", async () => {
  const controller = new AbortController();
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { signal: controller.signal }),
  );
  await uow.stageOp(pendingPut("x", bytesOf(MAX_INLINE_BYTES * 2)));
  controller.abort(new Error("timed out"));
  await assertRejects(() => uow.commit(), Error, "timed out");
  assertEquals(sink.appendCalls, []);
});

async function deleteChunksOf(
  commit: { ops: readonly unknown[] },
  storage: MemoryStorage,
): Promise<string[]> {
  const gone: string[] = [];
  for (const op of commit.ops as PutOp[]) {
    if (op.kind !== "put" || !("blob" in op.content)) continue;
    for (const sha256 of op.content.blob.chunkHashes()) {
      await storage.delete("_default", sha256, new AbortController().signal);
      gone.push(sha256);
    }
  }
  return gone;
}

Deno.test("createCommitLogUnitOfWork: chunks a sweep deleted after they were stored but before the commit landed are stored again once it lands", async () => {
  for (
    const source of [
      bytesOf(100 * 1024),
      () => streamOf(bytesOf(100 * 1024), [5, 7000]),
    ]
  ) {
    const sink = new MemorySink();
    const options = unitOptions(sink, memory());
    let deleted: string[] = [];
    // between the unit's has()/touch() and its append, a sweep deletes the
    // chunks after its re-check, so only the writer can restore them
    sink.beforeAppend = async (commit) => {
      deleted = await deleteChunksOf(commit, options.storage);
    };
    const uow = createCommitLogUnitOfWork(contextHook(), options);
    await uow.stageOp(pendingPut("x", source));
    await uow.commit();

    assert(deleted.length > 1);
    const present = await options.storage.has(
      "_default",
      deleted,
      new AbortController().signal,
    );
    assertEquals(present.size, deleted.length);
    assertEquals(
      await contentOf(sink.landed[0].ops[0] as PutOp, options.storage),
      bytesOf(100 * 1024),
    );
  }
});

Deno.test("createCommitLogUnitOfWork: a retried commit that lands as a duplicate also has its missing chunks stored again", async () => {
  const sink = new MemorySink();
  const options = unitOptions(sink, memory());
  let fail = true;
  sink.afterAppend = async (commit) => {
    if (!fail) return;
    fail = false;
    await deleteChunksOf(commit, options.storage);
    throw new Error("lost reply");
  };
  let retried = false;
  sink.beforeAppend = async (commit) => {
    if (fail) return;
    retried = true;
    await deleteChunksOf(commit, options.storage);
  };
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("x", bytesOf(100 * 1024)));
  await assertRejects(() => uow.checkpoint(), Error, "lost reply");
  await uow.commit();

  assert(retried);
  assertEquals(sink.landed.length, 1);
  assertEquals(
    await contentOf(sink.landed[0].ops[0] as PutOp, options.storage),
    bytesOf(100 * 1024),
  );
});

Deno.test("createCommitLogUnitOfWork: a source that changed cannot restore a deleted chunk; the landed commit stands, with a warning (swamp-club#3586)", async () => {
  const sink = new MemorySink();
  const options = unitOptions(sink, memory());
  let calls = 0;
  sink.beforeAppend = async (commit) => {
    await deleteChunksOf(commit, options.storage);
  };
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(
    pendingPut("x", () => streamOf(bytesOf(100 * 1024, ++calls))),
  );
  await uow.commit();
  assertEquals(sink.landed.length, 1);
});

class StagingMemoryStorage extends MemoryStorage {
  readonly synced: string[] = [];

  stageChunks(namespace: string) {
    const staged = new Map<string, Uint8Array>();
    return {
      put: (sha256: string, bytes: Uint8Array) => {
        staged.set(sha256, bytes.slice());
        return Promise.resolve();
      },
      commit: () => {
        for (const [sha256, bytes] of staged) {
          this.chunks.set(`${namespace}/${sha256}`, bytes);
        }
        staged.clear();
        return Promise.resolve();
      },
      discard: () => {
        staged.clear();
        return Promise.resolve();
      },
    };
  }

  syncChunkDirectories(_namespace: string, hashes: readonly string[]) {
    this.synced.push(...hashes);
    return Promise.resolve();
  }
}

Deno.test("createCommitLogUnitOfWork: a source that changed does not cost another blob's restored chunks; they are stored and synced (swamp-club#3617)", async () => {
  const sink = new MemorySink();
  const options = unitOptions(
    sink,
    new StagingMemoryStorage({ maxChunkBytes: 32 * 1024 }),
  );
  let deleted: string[] = [];
  sink.beforeAppend = async (commit) => {
    deleted = await deleteChunksOf(commit, options.storage);
    options.storage.synced.length = 0;
  };
  let calls = 0;
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("a", bytesOf(100 * 1024, 3)));
  await uow.stageOp(
    pendingPut("b", () => streamOf(bytesOf(100 * 1024, ++calls))),
  );
  await uow.commit();

  assertEquals(sink.landed.length, 1);
  const first = (sink.landed[0].ops[0] as PutOp).content;
  assert("blob" in first);
  const hashes = first.blob.chunkHashes();
  assert(hashes.every((sha256) => deleted.includes(sha256)));
  const present = await options.storage.has(
    "_default",
    hashes,
    new AbortController().signal,
  );
  assertEquals(present.size, hashes.length);
  assert(hashes.every((sha256) => options.storage.synced.includes(sha256)));
  assertEquals(
    await contentOf(sink.landed[0].ops[0] as PutOp, options.storage),
    bytesOf(100 * 1024, 3),
  );
});

Deno.test("createCommitLogUnitOfWork: a stored put superseded before a retry that finds its chunks missing is skipped, so its group lands (swamp-club#3617)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, new StagingMemoryStorage({ maxChunkBytes: 32 * 1024 })),
  );
  let aOpens = 0;
  await uow.stageOp(pendingPut("a", () => {
    if (aOpens++ > 0) throw new Deno.errors.NotFound("raw was pruned");
    return streamOf(bytesOf(100 * 1024, 5));
  }));
  let bOpens = 0;
  await uow.stageOp(pendingPut("b", () => {
    if (bOpens++ === 0) throw new Error("b unreadable");
    return streamOf(bytesOf(100 * 1024, 6));
  }));
  await assertRejects(() => uow.checkpoint(), Error, "b unreadable");
  await uow.stageOp({
    partition: MODEL,
    op: tombstoneOp({
      intent: modelIntent({ kind: "data.gc", name: "a", version: 1 }),
      key: dataKey("a", 1),
    }),
  });
  await uow.commit();
  assertEquals(aOpens, 1);
  const landed = sink.commitsOf(MODEL).flatMap((commit) =>
    commit.ops.map((op) => `${op.kind} ${"key" in op ? op.key : ""}`)
  );
  assertEquals(landed, [
    `put ${dataKey("b", 1)}`,
    `tombstone ${dataKey("a", 1)}`,
  ]);
});

Deno.test("createCommitLogUnitOfWork: an abort during the landed commit's chunk check ends it at once, instead of failing every remaining blob (swamp-club#3617)", async () => {
  const sink = new MemorySink();
  const controller = new AbortController();
  const options = unitOptions(sink, memory(), { signal: controller.signal });
  let checks = 0;
  const chunkStore = options.chunkStore;
  const missing = chunkStore.missing.bind(chunkStore);
  chunkStore.missing = (namespace, ref, signal) => {
    checks++;
    controller.abort(new Error("shutting down"));
    signal.throwIfAborted();
    return missing(namespace, ref, signal);
  };
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("a", bytesOf(100 * 1024, 1)));
  await uow.stageOp(pendingPut("b", bytesOf(100 * 1024, 2)));
  await uow.stageOp(pendingPut("c", bytesOf(100 * 1024, 3)));
  await uow.commit();
  assertEquals(sink.landed.length, 1);
  assertEquals(checks, 1);
});

Deno.test("createCommitLogUnitOfWork: a commit whose chunks are all present checks them once and stores nothing again", async () => {
  const sink = new MemorySink();
  const storage = memory();
  const options = unitOptions(sink, storage);
  const uow = createCommitLogUnitOfWork(contextHook(), options);
  await uow.stageOp(pendingPut("x", bytesOf(100 * 1024)));
  await uow.stageOp(pendingPut("small", bytesOf(10)));
  const putsBefore = storage.puts();
  await uow.commit();
  const hasCalls = storage.calls.filter((c) => c.startsWith("has "));
  const parts = (sink.landed[0].ops[0] as PutOp).content;
  assert("blob" in parts);
  assertEquals(hasCalls.length, parts.blob.chunkHashes().length + 1);
  assertEquals(storage.puts() - putsBefore, parts.blob.chunkHashes().length);
});

function recordingTracker() {
  const seen = {
    open: 0,
    dropped: [] as number[],
    versionDirs: [] as string[][],
    sentTxnIds: [] as string[][],
  };
  return {
    seen,
    tracker: {
      opened: () => {
        seen.open++;
      },
      ended: () => {
        seen.open--;
      },
      dropped: (
        openedAt: number,
        versionDirs: readonly string[],
        sentTxnIds: readonly string[],
      ) => {
        seen.dropped.push(openedAt);
        seen.versionDirs.push([...versionDirs]);
        seen.sentTxnIds.push([...sentTxnIds]);
      },
    },
  };
}

for (const reason of ["version-live", "version-reused"] as const) {
  Deno.test(`createCommitLogUnitOfWork: a ${reason} refusal reports dropped work at the root's open time (swamp-club#3553)`, async () => {
    const sink = new MemorySink();
    sink.beforeAppend = () => {
      throw new CommitRejectedError(reason, `refused (${reason})`);
    };
    const { seen, tracker } = recordingTracker();
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, memory(), { tracker }),
    );
    assertEquals(seen.open, 1);
    await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
    await assertRejects(() => uow.commit(), PartitionsRefusedError);
    assert(seen.dropped.length > 0);
    assertEquals(new Set(seen.dropped), new Set([AT.getTime()]));
    assertEquals(seen.open, 0);
  });
}

Deno.test("createCommitLogUnitOfWork: a dropped root reports the txnIds it sent, its landed checkpoint and its refused commit included, once each (swamp-club#4257)", async () => {
  const sink = new MemorySink();
  const { seen, tracker } = recordingTracker();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { tracker }),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.checkpoint();
  assertEquals(sink.landed.length, 1);
  const refused: string[] = [];
  sink.beforeAppend = (commit) => {
    refused.push(commit.txnId);
    throw new CommitRejectedError("stale-fence", "refused");
  };
  await uow.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await assertRejects(() => uow.commit(), PartitionsRefusedError);
  assert(seen.sentTxnIds.length > 0);
  for (const sent of seen.sentTxnIds) {
    assertEquals(new Set(sent).size, sent.length);
    assertEquals(
      new Set(sent),
      new Set([sink.landed[0].txnId, ...refused]),
    );
  }
});

Deno.test("createCommitLogUnitOfWork: a refusal that drops one partition reports only that partition's sent txnIds (swamp-club#4257)", async () => {
  const sink = new MemorySink();
  const { seen, tracker } = recordingTracker();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { tracker }),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.stageOp({ partition: AUTO, op: await autoPut() });
  await uow.checkpoint();
  const [modelCheckpoint] = sink.commitsOf(MODEL);
  const [autoCheckpoint] = sink.commitsOf(AUTO);
  const refused: string[] = [];
  sink.beforeAppend = (commit) => {
    if (!commit.partition.equals(MODEL)) return;
    refused.push(commit.txnId);
    throw new CommitRejectedError("stale-fence", "refused");
  };
  await uow.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await uow.stageOp({ partition: AUTO, op: await autoPut() });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  assertEquals(sink.commitsOf(AUTO).length, 2);
  assertEquals(seen.sentTxnIds.length, 1);
  assertEquals(
    new Set(seen.sentTxnIds[0]),
    new Set([modelCheckpoint.txnId, ...refused]),
  );
  assert(!seen.sentTxnIds[0].includes(autoCheckpoint.txnId));
  await uow.abandon();
  assert(seen.sentTxnIds.at(-1)!.includes(autoCheckpoint.txnId));
});

Deno.test("createCommitLogUnitOfWork: a root refused after a child's commit rolled up into it reports dropped work (swamp-club#3553)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const { seen, tracker } = recordingTracker();
  const root = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root, tracker }),
  );
  await child.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await child.commit();
  assertEquals(seen.dropped, []);
  sink.beforeAppend = () => {
    throw new Error("the writer lease was lost");
  };
  await assertRejects(() => root.commit(), Error, "lease was lost");
  assertEquals(seen.dropped, [AT.getTime()]);
  assertEquals(seen.open, 0);
});

Deno.test("createCommitLogUnitOfWork: an abandon reports dropped work only when a repository wrote into the unit (swamp-club#3553)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const { seen, tracker } = recordingTracker();
  const untouched = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  await untouched.abandon();
  assertEquals(seen.dropped, []);

  const written = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  unitWrites.signal(written);
  await written.abandon();
  assertEquals(seen.dropped.length, 1);

  const staged = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  await staged.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await staged.abandon();
  assertEquals(seen.dropped.length, 2);
  assertEquals(seen.open, 0);
});

Deno.test("createCommitLogUnitOfWork: a change refused on an abandoned child reports dropped work; a clean commit reports none (swamp-club#3553)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const { seen, tracker } = recordingTracker();
  const root = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root, tracker }),
  );
  await child.abandon();
  assertEquals(seen.dropped, []);
  await assertRejects(
    async () =>
      child.stageOp({ partition: MODEL, op: await savePut("late", 1) }),
    Error,
    "already abandoned",
  );
  assertEquals(seen.dropped, [AT.getTime()]);

  const clean = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  await clean.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await clean.commit();
  await root.commit();
  assertEquals(seen.dropped.length, 1);
  assertEquals(seen.open, 0);
});

Deno.test("createCommitLogUnitOfWork: a dropped unit reports the version directories it and its committed children created, and creating one touches it (swamp-club#3736)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const { seen, tracker } = recordingTracker();
  const root = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root, tracker }),
  );
  versionFloors.of(root)!.allocated("data/t/m/a/1");
  versionFloors.of(child)!.allocated("data/t/m/b/1");
  await child.commit();
  assertEquals(seen.dropped, []);
  await root.abandon();
  assertEquals(seen.versionDirs, [["data/t/m/a/1", "data/t/m/b/1"]]);

  const allocatedOnly = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  versionFloors.of(allocatedOnly)!.allocated("data/t/m/c/1");
  await allocatedOnly.abandon();
  assertEquals(seen.versionDirs.at(-1), ["data/t/m/c/1"]);

  const parent = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  const abandoned = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent, tracker }),
  );
  versionFloors.of(abandoned)!.allocated("data/t/m/d/1");
  await abandoned.abandon();
  assertEquals(seen.versionDirs.at(-1), ["data/t/m/d/1"]);
  const drops = seen.dropped.length;
  await parent.commit();
  assertEquals(seen.dropped.length, drops);
  assertEquals(seen.open, 0);
});

function withdrawablePut(
  name: string,
  text: string,
  withdrawn: () => boolean,
) {
  const change = pendingPut(name, new TextEncoder().encode(text));
  return { ...change, put: { ...change.put, withdrawn } };
}

function landedTexts(sink: MemorySink): string[] {
  return sink.commitsOf(MODEL).flatMap((commit) =>
    commit.ops.flatMap((op) =>
      op.kind === "put" && "inline" in op.content
        ? [atob(op.content.inline)]
        : []
    )
  );
}

Deno.test("createCommitLogUnitOfWork: a put answering withdrawn lands nothing, and the partitions beside it still commit (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp(withdrawablePut("a", "old", () => true));
  await uow.stageOp({ partition: runPartition(), op: await runPut("r1") });
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL), []);
  assertEquals(sink.commitsOf(runPartition()).length, 1);
  assertEquals(partitionLockCountForTesting(sink), 0);
});

Deno.test("createCommitLogUnitOfWork: a put not withdrawn lands, and the question is asked before its store and again under the partition's lock (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const locksWhenAsked: number[] = [];
  await uow.stageOp(withdrawablePut("a", "kept", () => {
    locksWhenAsked.push(partitionLockCountForTesting(sink));
    return false;
  }));
  await uow.commit();
  assertEquals(landedTexts(sink), ["kept"]);
  assertEquals(locksWhenAsked, [0, 1]);
});

Deno.test("createCommitLogUnitOfWork: a put withdrawn while its content was being stored lands nothing (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let withdrawn = false;
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held: ContentSource = () =>
    ReadableStream.from(
      (async function* () {
        yield new TextEncoder().encode("read before the new owner wrote");
        read.resolve();
        await release.promise;
      })(),
    );
  const change = pendingPut("a", held);
  await uow.stageOp({
    ...change,
    put: { ...change.put, withdrawn: () => withdrawn },
  });
  const checkpoint = uow.checkpoint();
  await read.promise;
  withdrawn = true;
  release.resolve();
  await checkpoint;
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL), []);
});

Deno.test("createCommitLogUnitOfWork: a retry withdrawn since its failed attempt does not replay the op it kept (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let withdrawn = false;
  await uow.stageOp(withdrawablePut("a", "stale", () => withdrawn));
  sink.beforeAppend = () => {
    throw new Error("connection lost");
  };
  await assertRejects(() => uow.checkpoint(), Error, "connection lost");
  sink.beforeAppend = () => {};
  withdrawn = true;
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL), []);
});

Deno.test("createCommitLogUnitOfWork: a seq-gap rebuild asks again, so the writer that moved the head can withdraw the put (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let withdrawn = false;
  await uow.stageOp(withdrawablePut("a", "stale", () => withdrawn));
  let raced = false;
  sink.beforeAppend = async () => {
    if (raced) return;
    raced = true;
    withdrawn = true;
    await sink.append(
      modelCommit(1, [await savePut("owner", 1)], { txnId: "owner" }),
    );
  };
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL).map((commit) => commit.txnId), ["owner"]);
});

Deno.test("createCommitLogUnitOfWork: only the withdrawn put of a group is dropped (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp(withdrawablePut("a", "dropped", () => true));
  await uow.stageOp(withdrawablePut("b", "kept", () => false));
  await uow.commit();
  assertEquals(landedTexts(sink), ["kept"]);
});

Deno.test("createCommitLogUnitOfWork: a put promoted from a child unit keeps its withdrawn predicate (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await child.stageOp(withdrawablePut("a", "stale", () => true));
  assertEquals(await checkpointFrom(child), true);
  await child.commit();
  await root.commit();
  assertEquals(sink.commitsOf(MODEL), []);
});

Deno.test("createCommitLogUnitOfWork: a put already withdrawn never reads its source, so a source that would fail cannot fail the commit (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let reads = 0;
  const failing: ContentSource = () => {
    reads++;
    throw new Error("the source now holds another owner's bytes");
  };
  const change = pendingPut("a", failing);
  await uow.stageOp({
    ...change,
    put: { ...change.put, withdrawn: () => true },
  });
  await uow.commit();
  assertEquals(reads, 0);
  assertEquals(sink.commitsOf(MODEL), []);
});

Deno.test("createCommitLogUnitOfWork: the question is asked after the head read, so an owner landing during that read cannot be built over (swamp-club#4171)", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let withdrawn = false;
  await uow.stageOp(withdrawablePut("a", "stale", () => withdrawn));
  sink.beforeHead = () => {
    withdrawn = true;
  };
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL), []);
});

/** the sink's landed commits read back as a commit store's history */
function removalHistory(sink: MemorySink) {
  return {
    head: (namespace: string, partition: PartitionKey) =>
      sink.head(namespace, partition),
    readPartition: (
      _namespace: string,
      partition: PartitionKey,
      fromSeq: number,
      limit: number,
    ) =>
      Promise.resolve(
        sink.landed
          .filter((commit) =>
            commit.partition.equals(partition) && commit.seq >= fromSeq
          )
          .slice(0, limit)
          .map((commit) => ({ cursor: commit.seq, commit })),
      ),
  };
}

function removalLookup(sink: MemorySink) {
  const history = removalHistory(sink);
  return {
    tombstonedSince: (partition: PartitionKey, key: string, sinceMs: number) =>
      tombstonedSince(history, "", partition, key, sinceMs),
  };
}

function unrecordedLookup(sink: MemorySink) {
  const history = {
    ...removalHistory(sink),
    readPartitionBase: () =>
      Promise.resolve({ compactedSeq: 0, names: new Map() }),
  };
  return {
    removedUnrecordedSince: (
      partition: PartitionKey,
      versionDirs: readonly string[],
      sinceMs: number,
    ) => removedUnrecordedSince(history, "", partition, versionDirs, sinceMs),
  };
}

function metadataKey(name: string, version: number): RecordKey {
  return RecordKey.create(
    dataKey(name, version).toString().replace(/raw$/, "metadata.yaml"),
  );
}

/** a version as a repository stages it: streamed content, metadata, record */
async function stageVersion(
  uow: { stageOp(change: TypedChange): Promise<void> },
  name: string,
  version: number,
  content: ContentSource,
): Promise<void> {
  const intent = modelIntent({ kind: "data.save", name, version });
  await uow.stageOp({
    partition: MODEL,
    put: { intent, key: dataKey(name, version), content },
  });
  await uow.stageOp({
    partition: MODEL,
    put: {
      intent,
      key: metadataKey(name, version),
      content: new TextEncoder().encode(`name: ${name}`),
    },
  });
  await uow.stageOp({ partition: MODEL, op: versionOp(name, version) });
}

/** another writer's gc of the version, as retention commits it */
async function removeVersionElsewhere(
  sink: MemorySink,
  name: string,
  version: number,
  at: Date = AT,
): Promise<void> {
  const other = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { clock: () => at }),
  );
  const intent = modelIntent({ kind: "data.gc", name, version });
  for (const key of [dataKey(name, version), metadataKey(name, version)]) {
    await other.stageOp({ partition: MODEL, op: tombstoneOp({ intent, key }) });
  }
  await other.commit();
}

function prunable(bytes: Uint8Array): {
  source: ContentSource;
  prune(): void;
} {
  let pruned = false;
  return {
    source: () => {
      if (pruned) throw new Deno.errors.NotFound("raw was pruned");
      return streamOf(bytes);
    },
    prune: () => {
      pruned = true;
    },
  };
}

Deno.test("createCommitLogUnitOfWork: a staged version another writer removed is left out, and the rest of the unit commits (swamp-club#5874)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), removalLookup(sink)),
  );
  const raw = prunable(bytesOf(20_000));
  await stageVersion(run, "a", 1, raw.source);
  await run.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  raw.prune();
  await removeVersionElsewhere(sink, "a", 1);
  await run.commit();
  const last = sink.landed[sink.landed.length - 1];
  assertEquals(
    last.ops.map((op) => "key" in op ? op.key.toString() : op.kind),
    [dataKey("b", 1).toString()],
  );
});

Deno.test("createCommitLogUnitOfWork: a failed checkpoint over a removed staged version lands on retry (swamp-club#5874)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), removalLookup(sink)),
  );
  const raw = prunable(bytesOf(20_000));
  await stageVersion(run, "a", 1, raw.source);
  await run.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  raw.prune();
  await assertRejects(() => run.checkpoint(), Deno.errors.NotFound);
  await removeVersionElsewhere(sink, "a", 1);
  await run.checkpoint();
  await run.commit();
  assertEquals(
    sink.commitsOf(MODEL).flatMap((commit) =>
      commit.ops.filter((op) => op.kind === "put").map((op) =>
        op.key.toString()
      )
    ),
    [dataKey("b", 1).toString()],
  );
});

Deno.test("createCommitLogUnitOfWork: a removal is found behind more than a page of later commits (swamp-club#5874)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), removalLookup(sink)),
  );
  const raw = prunable(bytesOf(20_000));
  await stageVersion(run, "a", 1, raw.source);
  raw.prune();
  await removeVersionElsewhere(sink, "a", 1);
  const later = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  for (let version = 1; version <= 250; version++) {
    await later.stageOp({ partition: MODEL, op: await savePut("c", version) });
    await later.checkpoint();
  }
  await later.commit();
  const before = sink.landed.length;
  await run.commit();
  assertEquals(sink.landed.length, before);
});

Deno.test("createCommitLogUnitOfWork: a staged version whose content is missing with no removal committed still fails", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), removalLookup(sink)),
  );
  const raw = prunable(bytesOf(20_000));
  await stageVersion(run, "a", 1, raw.source);
  raw.prune();
  await assertRejects(() => run.commit(), Deno.errors.NotFound);
});

Deno.test("createCommitLogUnitOfWork: a removal committed long before the unit opened is not taken as its version's", async () => {
  const sink = new MemorySink();
  await removeVersionElsewhere(
    sink,
    "a",
    1,
    new Date(AT.getTime() - 60 * 60 * 1000),
  );
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), removalLookup(sink)),
  );
  const raw = prunable(bytesOf(20_000));
  await stageVersion(run, "a", 1, raw.source);
  raw.prune();
  await assertRejects(() => run.commit(), Deno.errors.NotFound);
});

Deno.test("createCommitLogUnitOfWork: a version directory another unit tree allocated is held until that tree's root ends (swamp-club#5874)", async () => {
  const sink = new MemorySink();
  const hook = contextHook();
  const writer = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: writer }),
  );
  const other = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const elsewhere = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(new MemorySink(), memory()),
  );
  versionFloors.of(child)!.allocated("data/t/m/a/1");
  const held = (uow: typeof writer) =>
    versionFloors.of(uow)!.allocatedElsewhere!("data/t/m/a/1");

  assertEquals(held(other), true);
  assertEquals(held(writer), false);
  assertEquals(held(child), false);
  assertEquals(held(elsewhere), false);
  await child.commit();
  assertEquals(held(other), true);
  await writer.commit();
  assertEquals(held(other), false);
  await other.abandon();
  await elsewhere.abandon();
});

Deno.test("createCommitLogUnitOfWork: a retry that drops every op of a removed version discards the entry its first attempt prepared (swamp-club#5874)", async () => {
  const sink = new OutboxMemorySink();
  const storage = memory();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, storage, removalLookup(sink)),
  );
  const raw = prunable(bytesOf(20_000));
  await stageVersion(run, "a", 1, raw.source);
  let failures = 1;
  sink.beforeAppend = () => {
    if (failures-- > 0) throw new Error("append failed");
  };
  await assertRejects(() => run.checkpoint(), Error, "append failed");
  assertEquals(sink.entries.size, 1);
  raw.prune();
  storage.chunks.clear();
  await removeVersionElsewhere(sink, "a", 1);
  await run.commit();
  assertEquals(sink.entries.size, 0);
  assertEquals(
    sink.commitsOf(MODEL).flatMap((commit) => commit.ops.map((op) => op.kind)),
    ["tombstone", "tombstone"],
  );
});

Deno.test("createCommitLogUnitOfWork: a sink that cannot batch commits G partitions with work linear in G, one append each", async () => {
  const sink = new MemorySink();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  const count = 600;
  const partitions: PartitionKey[] = [];
  for (let i = 0; i < count; i++) {
    const name = `deploy-${i}`;
    const partition = partitionOf({
      kind: "config",
      definitionKind: "workflow",
      name,
    });
    partitions.push(partition);
    await uow.stageOp({
      partition,
      op: tombstoneOp({
        intent: createIntent({
          kind: "definition.delete",
          definition: { kind: "workflow", name },
        }),
        key: dataKey(name, 1),
      }),
    });
  }
  const prototype = Object.getPrototypeOf(partitions[0]) as {
    equals: (other: PartitionKey) => boolean;
  };
  const equals = prototype.equals;
  let compared = 0;
  prototype.equals = function (this: PartitionKey, other: PartitionKey) {
    compared++;
    return equals.call(this, other);
  };
  try {
    await uow.commit();
  } finally {
    prototype.equals = equals;
  }
  assertEquals(
    sink.appendCalls,
    partitions.map((partition) => partition.toString()),
  );
  assert(compared <= 10 * count, `${compared} partition comparisons`);
});

function failingOnce(sink: MemorySink): void {
  let failures = 1;
  sink.beforeAppend = () => {
    if (failures-- > 0) throw new Error("append failed");
  };
}

function liveVersions(sink: MemorySink, name: string): readonly number[] {
  return sink.partitions.get(MODEL.toString())?.versions(name) ?? [];
}

function removalOps(name: string, version: number) {
  const intent = modelIntent({ kind: "data.gc", name, version });
  return [dataKey(name, version), metadataKey(name, version)].map((key) =>
    tombstoneOp({ intent, key })
  );
}

function landedPutKeys(sink: MemorySink): string[] {
  return sink.commitsOf(MODEL).flatMap((commit) =>
    commit.ops.filter((op) => op.kind === "put").map((op) => op.key.toString())
  );
}

Deno.test("createCommitLogUnitOfWork: a version another writer removed before the unit committed it is left out, and the rest commits (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("small"));
  await run.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await removeVersionElsewhere(sink, "a", 1);
  await run.commit();
  assertEquals(liveVersions(sink, "a"), []);
  assertEquals(landedPutKeys(sink), [dataKey("b", 1).toString()]);
});

Deno.test("createCommitLogUnitOfWork: after a failed checkpoint, an inline version another writer removed is left out (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("small"));
  await run.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  failingOnce(sink);
  await assertRejects(() => run.checkpoint(), Error, "append failed");
  await removeVersionElsewhere(sink, "a", 1);
  await run.commit();
  assertEquals(liveVersions(sink, "a"), []);
  assertEquals(landedPutKeys(sink), [dataKey("b", 1).toString()]);
});

Deno.test("createCommitLogUnitOfWork: after a failed checkpoint, a version whose content that attempt stored is left out once another writer removes it (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  const raw = prunable(bytesOf(MAX_INLINE_BYTES * 4));
  await stageVersion(run, "a", 1, raw.source);
  await run.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  failingOnce(sink);
  await assertRejects(() => run.checkpoint(), Error, "append failed");
  raw.prune();
  await removeVersionElsewhere(sink, "a", 1);
  await run.commit();
  assertEquals(liveVersions(sink, "a"), []);
  assertEquals(landedPutKeys(sink), [dataKey("b", 1).toString()]);
});

Deno.test("createCommitLogUnitOfWork: a removal landing between the head read and the append is refused on the rebuilt commit, which lands without it (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("small"));
  await run.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  let removedOnce = false;
  sink.beforeAppend = () => {
    if (removedOnce) return;
    removedOnce = true;
    // committed straight to the partition: another unit would wait on the
    // partition lock this append holds
    const partition = sink.partitions.get(MODEL.toString()) ??
      Partition.empty(MODEL);
    sink.partitions.set(MODEL.toString(), partition);
    const removal = modelCommit(partition.seq + 1, removalOps("a", 1), {
      txnId: crypto.randomUUID(),
      at: AT.toISOString(),
    });
    partition.append(removal);
    sink.landed.push(removal);
  };
  await run.commit();
  assert(removedOnce);
  assertEquals(liveVersions(sink, "a"), []);
  assertEquals(landedPutKeys(sink), [dataKey("b", 1).toString()]);
});

Deno.test("createCommitLogUnitOfWork: a refusal from serve naming a removed version leaves that version out (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("small"));
  await run.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  await removeVersionElsewhere(sink, "a", 1);
  let refusals = 1;
  sink.beforeAppend = () => {
    if (refusals-- > 0) {
      throw new ServeCommitRejectedError(
        "version-reused",
        "commit_version-reused",
        "Data a version 1 was removed; it is never recorded again",
        metadataKey("a", 1),
      );
    }
  };
  await run.commit();
  assertEquals(landedPutKeys(sink), [dataKey("b", 1).toString()]);
});

Deno.test("createCommitLogUnitOfWork: a version-reused refusal naming a version the commit does not hold still refuses the partition", async () => {
  const sink = new MemorySink();
  sink.beforeAppend = () => {
    throw new CommitRejectedError(
      "version-reused",
      "refused",
      metadataKey("other", 7),
    );
  };
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("small"));
  await assertRejects(() => run.commit(), PartitionsRefusedError);
});

Deno.test("createCommitLogUnitOfWork: a retry whose only ops were a version another writer removed discards the entry its first attempt prepared (swamp-club#5940)", async () => {
  const sink = new OutboxMemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("small"));
  failingOnce(sink);
  await assertRejects(() => run.checkpoint(), Error, "append failed");
  assertEquals(sink.entries.size, 1);
  await removeVersionElsewhere(sink, "a", 1);
  await run.commit();
  assertEquals(sink.entries.size, 0);
  assertEquals(
    sink.commitsOf(MODEL).flatMap((commit) => commit.ops.map((op) => op.kind)),
    ["tombstone", "tombstone"],
  );
});

Deno.test("createCommitLogUnitOfWork: a latest marker naming a version another writer removed goes with it, and one naming a kept version stays (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  const latestKey = (name: string) =>
    RecordKey.create(
      dataKey(name, 1).toString().replace(/\/1\/raw$/, "/latest"),
    );
  for (const name of ["a", "b"]) {
    await stageVersion(run, name, 2, new TextEncoder().encode("small"));
    await run.stageOp({
      partition: MODEL,
      op: await putOp({
        intent: modelIntent({ kind: "data.save", name, version: 2 }),
        key: latestKey(name),
        inline: btoa("2"),
      }),
    });
  }
  await removeVersionElsewhere(sink, "a", 2);
  await run.commit();
  const puts = landedPutKeys(sink);
  assertEquals(puts.includes(latestKey("a").toString()), false);
  assertEquals(puts.includes(latestKey("b").toString()), true);
  assertEquals(liveVersions(sink, "a"), []);
  assertEquals(liveVersions(sink, "b"), [2]);
});

Deno.test("createCommitLogUnitOfWork: a version whose number another writer recorded and removed still refuses the partition (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  // another writer recorded a@1 and removed it: this unit reused the number
  const other = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await stageVersion(other, "a", 1, new TextEncoder().encode("theirs"));
  await other.commit();
  await removeVersionElsewhere(sink, "a", 1);
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("ours"));
  await assertRejects(() => run.commit(), PartitionsRefusedError);
});

Deno.test("createCommitLogUnitOfWork: a rename whose version was removed is refused whole, not landed in half (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  const intent = modelIntent({ kind: "data.rename", name: "b", to: "a" });
  await run.stageOps([
    {
      partition: MODEL,
      put: {
        intent,
        key: dataKey("a", 1),
        content: new TextEncoder().encode("renamed"),
      },
    },
    { partition: MODEL, op: versionOp("a", 1) },
    { partition: MODEL, op: versionOp("b", 1) },
  ]);
  await removeVersionElsewhere(sink, "a", 1);
  await assertRejects(() => run.commit(), PartitionsRefusedError);
  assertEquals(liveVersions(sink, "b"), []);
});

Deno.test("createCommitLogUnitOfWork: a removal lookup that fails keeps the refusal", async () => {
  const sink = new MemorySink();
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), {
      removedUnrecordedSince: () => Promise.reject(new Error("lookup failed")),
    }),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("small"));
  await removeVersionElsewhere(sink, "a", 1);
  await assertRejects(() => run.commit(), PartitionsRefusedError);
});

Deno.test("createCommitLogUnitOfWork: a version another writer recorded with no raw put, then removed, still refuses a unit that reused its number (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  // a superseded stream put commits no raw; its metadata and record still do
  const other = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await other.stageOp({
    partition: MODEL,
    put: {
      intent: modelIntent({ kind: "data.save", name: "a", version: 1 }),
      key: metadataKey("a", 1),
      content: new TextEncoder().encode("name: a"),
    },
  });
  await other.stageOp({ partition: MODEL, op: versionOp("a", 1) });
  await other.commit();
  await removeVersionElsewhere(sink, "a", 1);
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), unrecordedLookup(sink)),
  );
  await stageVersion(run, "a", 1, new TextEncoder().encode("ours"));
  await assertRejects(() => run.commit(), PartitionsRefusedError);
});

Deno.test("createCommitLogUnitOfWork: every version another writer removed is left out after one lookup, and the rest commits (swamp-club#5940)", async () => {
  const sink = new MemorySink();
  const lookup = unrecordedLookup(sink);
  let asked = 0;
  const run = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), {
      removedUnrecordedSince: (partition, versionDirs, sinceMs) => {
        asked++;
        return lookup.removedUnrecordedSince(partition, versionDirs, sinceMs);
      },
    }),
  );
  for (const name of ["a", "b", "c"]) {
    await stageVersion(run, name, 1, new TextEncoder().encode(name));
  }
  await run.stageOp({ partition: MODEL, op: await savePut("d", 1) });
  for (const name of ["a", "b", "c"]) {
    await removeVersionElsewhere(sink, name, 1);
  }
  await run.commit();
  assertEquals(asked, 1);
  for (const name of ["a", "b", "c"]) {
    assertEquals(liveVersions(sink, name), []);
  }
  assertEquals(landedPutKeys(sink), [dataKey("d", 1).toString()]);
});

async function latestOp(
  kind: "data.save" | "data.append" | "data.delete" | "data.gc" | "data.rename",
  name: string,
  version: number,
): Promise<PutOp> {
  return await putOp({
    intent: modelIntent(
      kind === "data.save" || kind === "data.append"
        ? { kind, name, version }
        : kind === "data.rename"
        ? { kind, name: "old", to: name }
        : { kind, name },
    ),
    key: RecordKey.create(
      dataKey(name, version).toString().replace(/\d+\/raw$/, "latest"),
    ),
    inline: btoa(String(version)),
  });
}

/** a sink that answers live versions, holding the given ones of `a` */
async function sinkHolding(...versions: number[]) {
  const sink = Object.assign(new MemorySink(), {
    liveVersions: (_ns: string, partition: PartitionKey, name: string) =>
      Promise.resolve(
        sink.partitions.get(partition.toString())?.versions(name) ?? [],
      ),
  });
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  for (const version of versions) {
    await uow.stageOp({ partition: MODEL, op: versionOp("a", version) });
  }
  await uow.commit();
  return sink;
}

function latestPuts(sink: MemorySink): string[] {
  return sink.commitsOf(MODEL).flatMap((commit) =>
    commit.ops.flatMap((op) =>
      op.kind === "put" && op.key.toString().endsWith("/latest") &&
        "inline" in op.content
        ? [atob(op.content.inline)]
        : []
    )
  );
}

for (const kind of ["data.save", "data.append"] as const) {
  Deno.test(`createCommitLogUnitOfWork: a late ${kind} lands its version but not a latest below a greater live one (swamp-club#6300)`, async () => {
    const sink = await sinkHolding(2);
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, memory()),
    );
    await uow.stageOps([
      {
        partition: MODEL,
        op: await savePut("a", 1, "late", undefined, kind),
      },
      { partition: MODEL, op: await latestOp(kind, "a", 1) },
    ]);
    await uow.commit();
    assertEquals(landedPutKeys(sink), [dataKey("a", 1).toString()]);
    assertEquals(latestPuts(sink), []);
  });
}

Deno.test("createCommitLogUnitOfWork: a commit holding only a late latest is dropped (swamp-club#6300)", async () => {
  const sink = await sinkHolding(2);
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({
    partition: MODEL,
    op: await latestOp("data.save", "a", 1),
  });
  await uow.commit();
  assertEquals(sink.landed.length, 1);
});

for (const kind of ["data.delete", "data.gc", "data.rename"] as const) {
  Deno.test(`createCommitLogUnitOfWork: a latest a ${kind} lowers lands below a greater live version (swamp-club#6300)`, async () => {
    const sink = await sinkHolding(1, 2);
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, memory()),
    );
    await uow.stageOp({ partition: MODEL, op: await latestOp(kind, "a", 1) });
    await uow.commit();
    assertEquals(latestPuts(sink), ["1"]);
  });
}

Deno.test("createCommitLogUnitOfWork: a save's latest lands once the greater version is removed, in its own commit or before (swamp-club#6300)", async () => {
  for (const together of [true, false]) {
    const sink = await sinkHolding(1, 2);
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, memory()),
    );
    for (const op of removalOps("a", 2)) {
      await uow.stageOp({ partition: MODEL, op });
    }
    if (!together) await uow.checkpoint();
    await uow.stageOp({
      partition: MODEL,
      op: await latestOp("data.save", "a", 1),
    });
    await uow.commit();
    assertEquals(latestPuts(sink), ["1"]);
  }
});

Deno.test("createCommitLogUnitOfWork: a greater version landing between the head read and the append drops the late latest on the rebuild (swamp-club#6300)", async () => {
  const sink = await sinkHolding();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOps([
    { partition: MODEL, op: await savePut("a", 1) },
    { partition: MODEL, op: await latestOp("data.save", "a", 1) },
  ]);
  let raced = false;
  sink.beforeAppend = () => {
    if (raced) return;
    raced = true;
    let partition = sink.partitions.get(MODEL.toString());
    if (partition === undefined) {
      partition = Partition.empty(MODEL);
      sink.partitions.set(MODEL.toString(), partition);
    }
    partition.append(modelCommit(1, [versionOp("a", 2)]));
  };
  await uow.commit();
  assertEquals(landedPutKeys(sink), [dataKey("a", 1).toString()]);
});

async function runUnit(fails: () => boolean) {
  const sink = new MemorySink();
  sink.beforeAppend = () => {
    if (fails()) throw new Error("append failed");
  };
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(hook, unitOptions(sink, memory()));
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root }),
  );
  await child.stageOp({ partition: runPartition(), op: await runPut("r1") });
  return { root, child };
}

function runIdOf(partition: PartitionKey): string {
  const { identity } = partition;
  if (identity.kind !== "run") throw new Error("not a run partition");
  return identity.runId;
}

Deno.test("whenRunCommits: waits in a child until the root's checkpoint commits the run, and runs once", async () => {
  const { root, child } = await runUnit(() => false);
  let ran = 0;
  child.whenRunCommits(runIdOf(runPartition()).toUpperCase(), () => ran++);
  assertEquals(ran, 0);
  await child.commit();
  assertEquals(ran, 0);
  await root.checkpoint();
  assertEquals(ran, 1);
  root.whenRunCommits(runIdOf(runPartition()), () => ran++);
  assertEquals(ran, 2);
  await root.commit();
  assertEquals(ran, 2);
});

Deno.test("whenRunCommits: a checkpoint from an open child commits the run and releases what waited on it", async () => {
  const { root, child } = await runUnit(() => false);
  let ran = 0;
  child.whenRunCommits(runIdOf(runPartition()), () => ran++);
  assertEquals(await checkpointFrom(child), true);
  assertEquals(ran, 1);
  await child.commit();
  await root.commit();
  assertEquals(ran, 1);
});

Deno.test("whenRunCommits: a commit that fails and is tried again runs it once it lands", async () => {
  let failing = true;
  const { root, child } = await runUnit(() => failing);
  let ran = 0;
  child.whenRunCommits(runIdOf(runPartition()), () => ran++);
  await child.commit();
  await assertRejects(() => root.checkpoint(), Error, "append failed");
  assertEquals(ran, 0);
  failing = false;
  await root.commit();
  assertEquals(ran, 1);
});

for (const drop of ["failed commit", "abandoned root", "abandoned child"]) {
  Deno.test(`whenRunCommits: never runs after a ${drop}`, async () => {
    const { root, child } = await runUnit(() => drop === "failed commit");
    let ran = 0;
    const count = () => ran++;
    child.whenRunCommits(runIdOf(runPartition()), count);
    if (drop === "abandoned child") {
      await child.abandon();
      await root.commit();
    } else {
      await child.commit();
      if (drop === "abandoned root") await root.abandon();
      else await assertRejects(() => root.commit(), Error, "append failed");
      root.whenRunCommits(runIdOf(runPartition()), count);
    }
    assertEquals(ran, 0);
  });
}

Deno.test("whenRunCommits: a refused run record counts as dropped, and another run's commit does not count", async () => {
  const sink = new MemorySink();
  sink.beforeAppend = () => {
    throw new CommitRejectedError("version-live", "refused");
  };
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  await uow.stageOp({ partition: runPartition(), op: await runPut("r1") });
  let ran = 0;
  uow.whenRunCommits(runIdOf(runPartition()), () => ran++);
  await assertRejects(() => uow.checkpoint());
  assertEquals(ran, 0);
  uow.whenRunCommits(crypto.randomUUID(), () => ran += 10);
  assertEquals(ran, 10);
  await uow.abandon();
});

Deno.test("settlementOf: runs once, when a later checkpoint commits the partition (swamp-club#6300)", async () => {
  const sink = new MemorySink();
  failingOnce(sink);
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory()),
  );
  let released = 0;
  const release = () => {
    released++;
    return Promise.resolve();
  };
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), Error, "append failed");
  assertEquals(uow.settlementOf([MODEL], release), "unsettled");
  assertEquals(uow.keptFor(MODEL), true);
  assertEquals(released, 0);
  await uow.checkpoint();
  assertEquals(released, 1);
  assertEquals(uow.keptFor(MODEL), false);
  assertEquals(uow.settlementOf([MODEL], release), "settled");
  await uow.commit();
  assertEquals(released, 1);
});

Deno.test("settlementOf: another partition's failure or refusal does not count (swamp-club#6300)", async () => {
  const { uow } = await refusingModel();
  await uow.stageOp({ partition: AUTO, op: await autoPut() });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  const never = () => Promise.reject(new Error("ran"));
  assertEquals(uow.settlementOf([AUTO], never), "settled");
  assertEquals(uow.settlementOf([MODEL], never), "refused");
  await uow.abandon();
});

Deno.test("settlementOf: a refusal recorded before the given count does not count (swamp-club#6300)", async () => {
  const { uow } = await refusingModel();
  assertEquals(uow.refusalCount(), 0);
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  const never = () => Promise.reject(new Error("ran"));
  assertEquals(uow.refusalCount(), 1);
  assertEquals(uow.settlementOf([MODEL], never, 0), "refused");
  assertEquals(uow.settlementOf([MODEL], never, 1), "settled");
  await uow.abandon();
});

for (const end of ["abandon", "commit"] as const) {
  Deno.test(`settlementOf: runs once the root has ended without the partition landing, by ${end} (swamp-club#6300)`, async () => {
    const sink = new MemorySink();
    sink.beforeAppend = () => {
      throw new Error("append failed");
    };
    const ended: string[] = [];
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, memory(), {
        tracker: {
          opened: () => {},
          ended: () => ended.push("ended"),
          dropped: () => ended.push("dropped"),
        },
      }),
    );
    await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
    await assertRejects(() => uow.checkpoint(), Error, "append failed");
    uow.settlementOf([MODEL], () => {
      ended.push("released");
      return Promise.resolve();
    });
    if (end === "abandon") await uow.abandon();
    else await assertRejects(() => uow.commit(), Error, "append failed");
    assertEquals(ended, ["dropped", "ended", "released"]);
  });
}

/** the tracker of a checkout that holds what was dropped until `restored` */
function holdingTracker() {
  const lost: LostWrites[] = [];
  const checkout = { restored: false };
  return {
    lost,
    checkout,
    tracker: {
      opened: () => {},
      ended: () => {},
      dropped: (
        _openedAt: number,
        _versionDirs: readonly string[],
        _sentTxnIds: readonly string[],
        writes?: LostWrites,
      ) => {
        if (writes !== undefined) lost.push(writes);
      },
      holdsDropped: () => lost.length > 0 && !checkout.restored,
    },
  };
}

function refuseOnce(sink: MemorySink, during: () => Promise<void>) {
  let refused = false;
  sink.beforeAppend = async (commit) => {
    if (refused || !commit.partition.equals(MODEL)) return;
    refused = true;
    await during();
    throw new CommitRejectedError("version-live", "taken");
  };
}

Deno.test("createCommitLogUnitOfWork: a refusal names the keys it dropped, and what the unit wrote over them meanwhile goes with them (swamp-club#6304)", async () => {
  const sink = new MemorySink();
  const { lost, tracker } = holdingTracker();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { tracker }),
  );
  refuseOnce(sink, async () => {
    await uow.stageOp({ partition: MODEL, op: await savePut("a", 2) });
    await uow.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  });
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  assertEquals(lost.length, 1);
  assertEquals(lost[0].rootEnded, false);
  assertEquals(lost[0].versionDirs, []);
  assertEquals([...lost[0].keys], [[
    MODEL.toString(),
    [dataKey("a", 1).toString(), dataKey("a", 2).toString()],
  ]]);
  await assertRejects(() => uow.commit(), PartitionsRefusedError);
  assertEquals(
    sink.commitsOf(MODEL).flatMap((commit) =>
      commit.ops.map((op) => "key" in op ? op.key.toString() : op.kind)
    ),
    [dataKey("b", 1).toString()],
  );
});

Deno.test("createCommitLogUnitOfWork: a write of a refused name is refused, from a child too, until the checkout has it back (swamp-club#6304)", async () => {
  const sink = new MemorySink();
  const { checkout, tracker } = holdingTracker();
  const hook = contextHook();
  const root = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { tracker }),
  );
  refuseOnce(sink, () => Promise.resolve());
  await root.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => root.checkpoint(), PartitionsRefusedError);
  root.acknowledgeRefusals();
  const again = await savePut("a", 2);
  await assertRejects(
    () => root.stageOp({ partition: MODEL, op: again }),
    WriteAfterRefusalError,
  );
  const child = createCommitLogUnitOfWork(
    hook,
    unitOptions(sink, memory(), { parent: root, tracker }),
  );
  await assertRejects(
    () => child.stageOp({ partition: MODEL, op: again }),
    WriteAfterRefusalError,
  );
  await child.commit();
  await root.stageOp({ partition: MODEL, op: await savePut("b", 1) });
  checkout.restored = true;
  await root.stageOp({ partition: MODEL, op: again });
  await root.commit();
  assertEquals(
    sink.commitsOf(MODEL).flatMap((commit) => commit.ops.length),
    [2],
  );
});

Deno.test("createCommitLogUnitOfWork: an abandoned root names every key it staged and says it ended (swamp-club#6304)", async () => {
  const sink = new MemorySink();
  const { lost, tracker } = holdingTracker();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { tracker }),
  );
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
  await uow.abandon();
  assertEquals(lost.map((writes) => writes.rootEnded), [true]);
  assertEquals([...lost[0].keys], [[
    MODEL.toString(),
    [dataKey("a", 1).toString()],
  ]]);
});

Deno.test("createCommitLogUnitOfWork: a refusal drops only its own partition's part of a batch staged over it (swamp-club#6304)", async () => {
  const sink = new MemorySink();
  const { lost, tracker } = holdingTracker();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { tracker }),
  );
  refuseOnce(sink, async () => {
    await uow.stageOps([
      { partition: MODEL, op: await savePut("a", 2) },
      { partition: AUTO, op: await autoPut() },
    ]);
  });
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  uow.acknowledgeRefusals();
  await uow.commit();
  assertEquals([...lost[0].keys.keys()], [MODEL.toString()]);
  assertEquals(sink.commitsOf(MODEL), []);
  assertEquals(sink.commitsOf(AUTO).length, 1);
});

Deno.test("createCommitLogUnitOfWork: a direct append of a refused name is refused until the checkout has it back (swamp-club#6304)", async () => {
  const sink = new MemorySink();
  const { checkout, tracker } = holdingTracker();
  const uow = createCommitLogUnitOfWork(
    contextHook(),
    unitOptions(sink, memory(), { tracker }),
  );
  refuseOnce(sink, () => Promise.resolve());
  await uow.stageOp({ partition: MODEL, op: await savePut("a", 1) });
  await assertRejects(() => uow.checkpoint(), PartitionsRefusedError);
  uow.acknowledgeRefusals();
  const again = { partition: MODEL, op: await savePut("a", 2) };
  await assertRejects(() => uow.appendNow([again]), WriteAfterRefusalError);
  checkout.restored = true;
  await uow.appendNow([again]);
  await uow.commit();
  assertEquals(sink.commitsOf(MODEL).length, 1);
});
