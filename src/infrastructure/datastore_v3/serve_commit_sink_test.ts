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
import { ServeNotLeaderError } from "../../domain/datastore_v3/serve_leader.ts";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import { Commit } from "../../domain/datastore_v3/commit.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import {
  blobPut,
  dataKey,
  deleteVersion,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  modelPartition,
  savePut,
  sha256Of,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { createIntent, modelRef } from "../../domain/datastore_v3/intent.ts";
import { putOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  contextHook,
  runPartition,
  runPut,
  unitOptions,
} from "./commit_log_test_helpers.ts";
import { createCommitLogUnitOfWork } from "./commit_log_unit_of_work.ts";
import type { OutboxCommitSink } from "./outbox_commit_sink.ts";
import { ServeCatchUp } from "./serve_catch_up.ts";
import {
  clearServeUnreachableLatches,
  latchServeUnreachable,
  noteServeAnswered,
  serveUnreachableLatched,
} from "./serve_datastore_client.ts";
import {
  CARRIED_SEND_ATTEMPTS,
  CommitOutcomeUnknownError,
  createServeCommitSink,
  MAX_CARRIED_CHUNKS,
  MAX_INLINE_CARRIED_BYTES,
  MAY_LAND_RESENDS,
  PUT_AHEAD_CONCURRENCY,
  SERVE_SEQ_GAP_ATTEMPTS,
  type ServeCommitSink,
  type ServeCommitSinkOptions,
} from "./serve_commit_sink.ts";
import type { StreamedBody } from "./serve_chunk_upload.ts";
import {
  CachedServeStorage,
  ServeChunkStorage,
} from "./serve_datastore_storage.ts";
import {
  ServeChunksMissingError,
  ServeCommitMayLandError,
  ServeUnreachableError,
  ServeUpstreamDivergedError,
  ServeUpstreamError,
} from "./serve_upstream_errors.ts";
import type { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { ServeUpstreamState } from "./serve_upstream_state.ts";
import {
  commandMayHaveLanded,
  resetCommandLandedForTesting,
} from "./command_landed.ts";
import {
  type HeldServeLease,
  offerServeLeaseRelease,
  resetServeLeasesForTesting,
  serveLeaseReleasedByCommit,
} from "./serve_lease_registry.ts";
import {
  COMMIT_MAY_LAND_CODE,
  PartitionsRefusedError,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  FakeServe,
  removeTempDir,
  SERVE_FENCE,
  SERVE_PRINCIPAL,
  SERVE_WRITER,
  serveStamped,
} from "./serve_upstream_test_helpers.ts";
import { SqliteCommitOutbox } from "./sqlite_commit_outbox.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";

const MODEL = modelPartition();
const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

interface Checkout {
  readonly store: SqliteCommitStore;
  readonly state: ServeUpstreamState;
  readonly outbox: SqliteCommitOutbox;
  readonly serve: FakeServe;
  readonly catchUp: ServeCatchUp;
  readonly cache: CachedServeStorage;
  readonly sink: OutboxCommitSink;
}

async function withCheckout(
  fn: (c: Checkout) => Promise<void>,
  leaseOf?: (partition: PartitionKey) => HeldServeLease | undefined,
  dropUnconfirmedLease?: (partition: PartitionKey, leaseId: string) => void,
  // most tests pin how a send ends once its ride-out is spent
  takeoverRideOut: ServeCommitSinkOptions["takeoverRideOut"] = { budgetMs: 0 },
  leaseLeftMs?: () => number,
) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-sink-" });
  const store = SqliteCommitStore.open(join(dir, "commits.db"), {
    follower: true,
  });
  const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
  const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
  const serve = new FakeServe();
  const catchUp = new ServeCatchUp({
    client: serve,
    commitStore: store,
    state,
    copyDir: dir,
    namespace: "",
  });
  const cache = new CachedServeStorage(
    join(dir, "datastore"),
    new ServeChunkStorage(serve),
    NO_SYNC,
  );
  const lifetime = new AbortController();
  const sink = createServeCommitSink({
    client: serve,
    commitStore: store,
    catchUp,
    chunkCache: cache,
    outbox,
    signal: () => lifetime.signal,
    ...(leaseOf === undefined ? {} : { leaseOf }),
    ...(dropUnconfirmedLease === undefined ? {} : { dropUnconfirmedLease }),
    takeoverRideOut,
    ...(leaseLeftMs === undefined ? {} : { leaseLeftMs }),
  });
  try {
    await fn({ store, state, outbox, serve, catchUp, cache, sink });
  } finally {
    lifetime.abort();
    state.close();
    await outbox.close();
    await store.close();
    await removeTempDir(dir);
  }
}

function bytesOf(length: number, salt = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7 + salt) % 251;
  return bytes;
}

function blobChange(name: string, salt = 0) {
  return {
    partition: MODEL,
    put: {
      intent: modelIntent({ kind: "data.save", name, version: 1 }),
      key: dataKey(name, 1),
      content: bytesOf(100 * 1024, salt),
    },
  };
}

async function chunkedCommit(
  cache: CachedServeStorage,
  count: number,
  seq = 1,
): Promise<{ commit: Commit; hashes: string[] }> {
  const hashes: string[] = [];
  const signal = new AbortController().signal;
  for (let i = 0; i < count; i++) {
    const text = `chunk-${i}`;
    const sha256 = await sha256Of(text);
    await cache.put(
      "_default",
      sha256,
      new TextEncoder().encode(text),
      signal,
    );
    hashes.push(sha256);
  }
  const parts = await Promise.all(
    hashes.map((sha256, i) => ({ sha256, size: `chunk-${i}`.length })),
  );
  const blob = BlobRef.create({
    sha256: await sha256Of("whole"),
    size: parts.reduce((total, part) => total + part.size, 0),
    parts,
  });
  const commit = modelCommit(seq, [await blobPut("big", 1, blob)], {
    fence: 3,
    principal: "local-should-not-be-sent",
  });
  return { commit, hashes };
}

async function copyCommit(store: SqliteCommitStore, seq: number) {
  const [change] = await store.readPartition("", MODEL, seq, 1);
  assert(change !== undefined && change.commit.seq === seq, `seq ${seq}`);
  return change.commit;
}

async function otherWriter(serve: FakeServe, options = { hidden: false }) {
  const seq = serve.head(MODEL) + 1;
  serve.land(
    serveStamped(seq, [await savePut(`other${seq}`, 1)], MODEL),
    options,
  );
}

Deno.test("createServeCommitSink: a unit's commit lands at serve with serve's stamp in the copy, one chunks/has, and only the chunks serve lacks", async () => {
  await withCheckout(async ({ store, outbox, serve, cache, sink }) => {
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache, { fence: 3 }),
    );
    await uow.stageOp(blobChange("a"));
    await uow.commit();

    assertEquals(serve.posted.length, 1);
    const [posted] = serve.posted;
    // Serve stamps the principal, writer and fence: the envelope names none.
    assertEquals(Object.keys(posted.envelope).sort(), [
      "expectedSeq",
      "ops",
      "txnId",
    ]);
    assertEquals(posted.envelope.expectedSeq, 0);
    assertEquals(posted.chunks.length, 1, "the blob's one chunk is carried");
    assertEquals(serve.uploads, []);
    assertEquals(serve.requests.hasChunks, 1, "one chunks/has per commit");
    assertEquals(serve.requests.getChunk, 0);

    const local = await copyCommit(store, 1);
    assertEquals(local.txnId, posted.envelope.txnId);
    assertEquals(local.principal, SERVE_PRINCIPAL);
    assertEquals(local.fence, SERVE_FENCE);
    assertEquals(local.writer, SERVE_WRITER);
    assertEquals(await outbox.hasEntries(), false, "the entry was settled");
  });
});

Deno.test("createServeCommitSink: a second commit naming a chunk serve holds carries no chunk", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const first = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await first.stageOp(blobChange("a"));
    await first.commit();
    const second = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await second.stageOp(blobChange("b"));
    await second.commit();

    assertEquals(serve.posted.map((p) => p.chunks.length), [1, 0]);
    assertEquals(serve.posted[1].envelope.expectedSeq, 1);
    assertEquals(serve.requests.hasChunks, 2);
  });
});

Deno.test("createServeCommitSink: the envelope is expectedSeq, txnId and ops only, with the chunks serve lacks", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit, hashes } = await chunkedCommit(cache, 3);
    serve.chunks.set(hashes[1], new TextEncoder().encode("chunk-1"));

    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });

    const [posted] = serve.posted;
    assertEquals(posted.envelope, {
      expectedSeq: 0,
      txnId: commit.txnId,
      ops: commit.toJSON().ops,
    });
    assertEquals(posted.chunks, [hashes[0], hashes[2]]);
    assertEquals(serve.hasAsked, [hashes]);
  });
});

Deno.test("createServeCommitSink: more than 1024 missing chunks upload the extras with the commit's partition", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit, hashes } = await chunkedCommit(
      cache,
      MAX_CARRIED_CHUNKS + 6,
    );

    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });

    const [posted] = serve.posted;
    assertEquals(posted.chunks.length, MAX_CARRIED_CHUNKS);
    assertEquals(serve.uploads.length, 6);
    for (const upload of serve.uploads) {
      assertEquals(upload.partition, MODEL.toString(), "never without one");
    }
    assertEquals(
      new Set([...posted.chunks, ...serve.uploads.map((u) => u.sha256)]),
      new Set(hashes),
    );
  });
});

Deno.test("createServeCommitSink: a duplicate reply is a duplicate, and the copy holds serve's commit", async () => {
  await withCheckout(async ({ store, serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.land(serveStamped(1, commit.ops, MODEL, commit.txnId));

    assertEquals(await sink.append(commit), { kind: "duplicate", seq: 1 });
    assertEquals((await copyCommit(store, 1)).principal, "bob@example.com");
  });
});

Deno.test("createServeCommitSink: a stale seq records serve's head, catches the partition up, and refuses as a seq gap", async () => {
  await withCheckout(async ({ store, state, serve, catchUp, sink }) => {
    await otherWriter(serve);
    await otherWriter(serve, { hidden: true });
    const commit = modelCommit(1, [await savePut("a", 1)]);

    const error = await assertRejects(
      () => sink.append(commit),
      CommitRejectedError,
    );
    assertEquals(error.reason, "seq-gap");
    assertEquals(state.serveHead("", MODEL.toString()), 2);
    assertEquals((await store.head("", MODEL)).seq, 1, "the readable one");
    assertEquals(await catchUp.headOf("", MODEL), 2);
    assertEquals(await sink.head("", MODEL), {
      seq: 2,
      highestFence: SERVE_FENCE,
    });
    assertEquals(await sink.outbox!.headIdentity("", MODEL), {
      seq: 2,
      txnId: undefined,
    });
  });
});

Deno.test("createServeCommitSink: a unit rebuilds a stale commit on serve's new head with the same txnId", async () => {
  await withCheckout(async ({ store, serve, cache, sink }) => {
    await otherWriter(serve);
    await otherWriter(serve, { hidden: true });
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.commit();

    assertEquals(serve.posted.map((p) => p.envelope.expectedSeq), [0, 2]);
    assertEquals(
      serve.posted[0].envelope.txnId,
      serve.posted[1].envelope.txnId,
    );
    assertEquals(
      serve.commitAt(MODEL, 3)?.txnId,
      serve.posted[0].envelope.txnId,
    );
    const seqs = (await store.readPartition("", MODEL, 1, 10)).map((c) =>
      c.commit.seq
    );
    assertEquals(seqs, [1, 3], "the hidden commit stays a hole");
  });
});

Deno.test("createServeCommitSink: a busy partition that moves on every send still lands within the sink's seq-gap attempts", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    assertEquals(sink.seqGapAttempts, SERVE_SEQ_GAP_ATTEMPTS);
    let moves = 3;
    serve.beforePost = async () => {
      if (moves-- > 0) await otherWriter(serve);
    };
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.commit();

    assertEquals(serve.posted.length, 4);
    assertEquals(new Set(serve.posted.map((p) => p.envelope.txnId)).size, 1);
    assertEquals(
      serve.commitAt(MODEL, 4)?.txnId,
      serve.posted[0].envelope.txnId,
    );
  });
});

Deno.test("createServeCommitSink: chunks serve collected before the commit are resent once, without asking again", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit, hashes } = await chunkedCommit(cache, 2);
    for (const [i, hash] of hashes.entries()) {
      serve.chunks.set(hash, new TextEncoder().encode(`chunk-${i}`));
    }
    serve.postFaults.push({ kind: "collect", hashes: [hashes[1]] });

    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals(serve.posted.map((p) => p.chunks), [[], [hashes[1]]]);
    assertEquals(serve.requests.hasChunks, 1);
  });
});

Deno.test("createServeCommitSink: chunks missing a second time are the caller's", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit, hashes } = await chunkedCommit(cache, 2);
    for (const [i, hash] of hashes.entries()) {
      serve.chunks.set(hash, new TextEncoder().encode(`chunk-${i}`));
    }
    serve.postFaults.push(
      { kind: "collect", hashes: [hashes[0]] },
      { kind: "collect", hashes: [hashes[1]] },
    );

    await assertRejects(() => sink.append(commit), ServeChunksMissingError);
    assertEquals(serve.posted.length, 2);
  });
});

Deno.test("createServeCommitSink: a commit whose carried chunks serve keeps failing is uploaded at most CARRIED_SEND_ATTEMPTS times, then fails without sending", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit } = await chunkedCommit(cache, 2);
    serve.failsCarried = new ServeUpstreamError(
      500,
      "internal_error",
      "Internal error",
    );
    for (let attempt = 1; attempt <= CARRIED_SEND_ATTEMPTS + 2; attempt++) {
      const error = await assertRejects(() => sink.append(commit));
      assert(error instanceof ServeUpstreamError, `attempt ${attempt}`);
    }
    assertEquals(serve.requests.postCommit, CARRIED_SEND_ATTEMPTS);
  });
});

Deno.test("createServeCommitSink: a failure serve never answered does not count toward a commit's uploads", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit } = await chunkedCommit(cache, 2);
    for (let i = 0; i < CARRIED_SEND_ATTEMPTS; i++) {
      serve.postFaults.push({ kind: "never" });
    }
    for (let i = 0; i < CARRIED_SEND_ATTEMPTS; i++) {
      await assertRejects(() => sink.append(commit), ServeUnreachableError);
      clearServeUnreachableLatches();
    }
    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
  });
});

Deno.test("createServeCommitSink: a refusal serve answers below 500 does not count toward a commit's uploads", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit } = await chunkedCommit(cache, 2);
    serve.failsCarried = new ServeUpstreamError(401, "unauthorized", "no");
    for (let i = 0; i < CARRIED_SEND_ATTEMPTS + 1; i++) {
      await assertRejects(() => sink.append(commit), ServeUpstreamError);
    }
    assertEquals(serve.requests.postCommit, CARRIED_SEND_ATTEMPTS + 1);
  });
});

Deno.test("createServeCommitSink: a unit's checkpoints resend a failing chunk-carrying batch commit at most CARRIED_SEND_ATTEMPTS times", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    serve.failsCarried = new ServeUpstreamError(
      500,
      "internal_error",
      "Internal error",
    );
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    for (let flush = 1; flush <= CARRIED_SEND_ATTEMPTS + 3; flush++) {
      await assertRejects(() => uow.checkpoint());
    }
    const carrying = serve.posted.filter((posted) => posted.chunks.length > 0);
    assertEquals(carrying.length, CARRIED_SEND_ATTEMPTS);
    assertEquals(serve.head(runPartition()), 0);
  });
});

Deno.test("createServeCommitSink: a commit serve never received is not looked for at serve", async () => {
  await withCheckout(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "never" });

    const error = await assertRejects(
      () => sink.append(commit),
      ServeUnreachableError,
    );
    assertEquals(error.sent, "never");
    const reads = serve.requests.partitionCommits;
    assertEquals(
      await sink.outbox!.landedSeq!("", MODEL, commit.txnId),
      undefined,
    );
    assertEquals(serve.requests.partitionCommits, reads, "serve not asked");
  });
});

Deno.test("createServeCommitSink: a unit whose commit serve never received fails and keeps no outbox entry", async () => {
  await withCheckout(async ({ store, outbox, serve, cache, sink }) => {
    serve.postFaults.push({ kind: "never" });
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    const reads = serve.requests.partitionCommits;
    const error = await assertRejects(() => uow.commit());
    assert(
      error instanceof ServeUnreachableError ||
        error instanceof Error && error.cause instanceof ServeUnreachableError,
      String(error),
    );

    assertEquals(serve.requests.partitionCommits, reads, "serve not asked");
    assertEquals(serve.head(MODEL), 0);
    assertEquals((await store.head("", MODEL)).seq, 0);
    assertEquals(await outbox.hasEntries(), false);
  });
});

Deno.test("createServeCommitSink: a commit serve refused as not the leader before taking it is never looked for at serve, and its unit keeps no outbox entry; one a follower forwarded is (swamp-club#4677)", async () => {
  await withCheckout(async ({ outbox, serve, cache, sink }) => {
    serve.postFaults.push({ kind: "not-leader", inFlight: false });
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    const reads = serve.requests.partitionCommits;
    await assertRejects(() => uow.commit());
    assertEquals(serve.requests.partitionCommits, reads, "serve not asked");
    assertEquals(serve.head(MODEL), 0);
    assertEquals(await outbox.hasEntries(), false);
  });
  await withCheckout(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "not-leader", inFlight: true });
    await assertRejects(() => sink.append(commit), ServeNotLeaderError);
    assertEquals(await sink.outbox!.landedSeq!("", MODEL, commit.txnId), 1);
  });
});

Deno.test("createServeCommitSink: a commit that may have reached serve is found by catching up", async () => {
  await withCheckout(async ({ store, serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "maybe" });

    const error = await assertRejects(
      () => sink.append(commit),
      ServeUnreachableError,
    );
    assertEquals(error.sent, "maybe");
    assertEquals(await sink.outbox!.landedSeq!("", MODEL, commit.txnId), 1);
    assertEquals((await copyCommit(store, 1)).principal, SERVE_PRINCIPAL);
  });
});

Deno.test("createServeCommitSink: a commit serve could not confirm is re-sent under its txnId and lands at its first seq, appended once", async () => {
  await withCheckout(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "may-land" }, { kind: "may-land" });

    // serve answers the re-sent txnId as the commit it already landed
    assertEquals(await sink.append(commit), { kind: "duplicate", seq: 1 });
    assertEquals(serve.posted.length, 3);
    assertEquals(
      new Set(serve.posted.map((post) => post.envelope.txnId)).size,
      1,
    );
    assertEquals(serve.head(MODEL), 1);
  });
});

Deno.test("createServeCommitSink: a commit still unconfirmed after its re-sends fails as may-land, notes the command may have landed, and is never counted landed from a read-back", async () => {
  resetCommandLandedForTesting();
  try {
    await withCheckout(async ({ serve, sink }) => {
      const commit = modelCommit(1, [await savePut("a", 1)]);
      for (let i = 0; i <= MAY_LAND_RESENDS; i++) {
        serve.postFaults.push({ kind: "may-land" });
      }

      await assertRejects(() => sink.append(commit), ServeCommitMayLandError);
      assertEquals(serve.posted.length, MAY_LAND_RESENDS + 1);
      assertEquals(serve.head(MODEL), 1, "serve holds it, unconfirmed");
      assertEquals(commandMayHaveLanded(), true);
      await assertRejects(
        () => sink.outbox!.landedSeq!("", MODEL, commit.txnId),
        CommitOutcomeUnknownError,
      );
    });
  } finally {
    resetCommandLandedForTesting();
  }
});

Deno.test("createServeCommitSink: a unit whose reply was lost lands once its commit is found at serve", async () => {
  await withCheckout(async ({ store, outbox, serve, cache, sink }) => {
    serve.postFaults.push({ kind: "maybe" });
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.commit();

    assertEquals(serve.posted.length, 1, "not sent twice");
    assertEquals(serve.head(MODEL), 1);
    assertEquals((await copyCommit(store, 1)).principal, SERVE_PRINCIPAL);
    assertEquals(await outbox.hasEntries(), false);
    assertEquals(serve.requests.hasChunks, 1);
  });
});

Deno.test("createServeCommitSink: a landed commit whose catch-up fails records serve's head from the reply", async () => {
  await withCheckout(async ({ store, serve, catchUp, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.partitionFaults = 1;

    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals((await store.head("", MODEL)).seq, 0, "the copy is behind");
    assertEquals(await catchUp.headOf("", MODEL), 1);
  });
});

Deno.test("createServeCommitSink: headIdentity is the copy's, with its txnId, when the copy is at serve's head", async () => {
  await withCheckout(async ({ serve, catchUp, sink }) => {
    await otherWriter(serve);
    await catchUp.catchUp(new AbortController().signal);
    assertEquals(await sink.outbox!.headIdentity("", MODEL), {
      seq: 1,
      txnId: "other-1",
    });
  });
});

Deno.test("createServeCommitSink: a unit whose stale commit meets a serve behind the copy fails with the divergence and keeps no outbox entry", async () => {
  await withCheckout(async ({ store, outbox, serve, catchUp, cache, sink }) => {
    await otherWriter(serve);
    await otherWriter(serve);
    await catchUp.catchUp(new AbortController().signal);
    assertEquals((await store.head("", MODEL)).seq, 2);
    serve.logs.get(MODEL.toString())!.splice(1);

    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    const error = await assertRejects(
      () => uow.commit(),
      ServeUpstreamDivergedError,
    );
    assertEquals(error.divergence, { kind: "behind", serveHead: 1 });
    assertEquals(serve.head(MODEL), 1, "serve took nothing");
    assertEquals((await store.head("", MODEL)).seq, 2);
    assertEquals(await outbox.hasEntries(), false);
  });
});

Deno.test("createServeCommitSink: a commit that lands on a serve without the copy's head commit lands, and is warned about", async () => {
  await withCheckout(async ({ serve, catchUp, sink }) => {
    await otherWriter(serve);
    await otherWriter(serve);
    await catchUp.catchUp(new AbortController().signal);
    const log = serve.logs.get(MODEL.toString())!;
    const swapped = serveStamped(2, [await savePut("b2", 1)], MODEL, "b-2");
    log[1] = { ...log[1], txnId: swapped.txnId, json: swapped.toJSON() };

    const records: LogRecord[] = [];
    await configure({
      sinks: { capture: (record: LogRecord) => records.push(record) },
      loggers: [
        {
          category: ["datastore", "v3", "serve"],
          lowestLevel: "warning",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
      ],
      reset: true,
    });
    let result;
    try {
      result = await sink.append(modelCommit(3, [await savePut("a", 1)]));
    } finally {
      await reset();
    }

    assertEquals(result, { kind: "appended", seq: 3 });
    const warnings = records.map((r) => r.message.map(String).join(""));
    assertEquals(warnings.length, 1, warnings.join("\n"));
    assert(warnings[0].includes("saved to serve"), warnings[0]);
    assert(warnings[0].includes("commit 2 of partition"), warnings[0]);
  });
});

const LEASE: HeldServeLease = {
  leaseId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a99",
  fence: 3,
  floor: [{ name: "vpc", highWater: 7 }],
};
const leasedModel = (partition: PartitionKey) =>
  partition.equals(MODEL) ? LEASE : undefined;

Deno.test("createServeCommitSink: a commit to a partition under a held lease names the lease's id, never its fence", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit } = await chunkedCommit(cache, 2);
    await sink.append(commit);
    assertEquals(serve.posted[0].envelope.lease, LEASE.leaseId);
    assertEquals(
      Object.keys(serve.posted[0].envelope).includes("fence"),
      false,
    );
  }, leasedModel);
});

Deno.test("createServeCommitSink: a commit to a partition no held lease covers names none", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit } = await chunkedCommit(cache, 2);
    await sink.append(commit);
    assertEquals(serve.posted[0].envelope.lease, undefined);
  }, () => undefined);
});

const UNCONFIRMED: HeldServeLease = { ...LEASE, unconfirmed: true };

Deno.test("createServeCommitSink: a commit refused as lease-lost under an unconfirmed lease is sent again under no lease, and the lease is dropped", async () => {
  const dropped: [string, string][] = [];
  let held: HeldServeLease | undefined = UNCONFIRMED;
  await withCheckout(
    async ({ serve, cache, sink }) => {
      serve.leaseLost = (lease) => lease !== undefined;
      const { commit } = await chunkedCommit(cache, 2);
      assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
      assertEquals(
        serve.posted.map((post) => post.envelope.lease),
        [LEASE.leaseId, undefined],
      );
      assertEquals(serve.posted[1].envelope.txnId, commit.txnId);
      assertEquals(serve.posted[1].envelope.expectedSeq, commit.seq - 1);
      assertEquals(dropped, [[MODEL.toString(), LEASE.leaseId]]);
    },
    (partition) => partition.equals(MODEL) ? held : undefined,
    (partition, leaseId) => {
      dropped.push([partition.toString(), leaseId]);
      held = undefined;
    },
  );
});

Deno.test("createServeCommitSink: a commit refused as lease-lost under a confirmed lease is the caller's, and is never sent again", async () => {
  const dropped: string[] = [];
  await withCheckout(
    async ({ serve, cache, sink }) => {
      serve.leaseLost = (lease) => lease !== undefined;
      const { commit } = await chunkedCommit(cache, 2);
      const error = await assertRejects(() => sink.append(commit));
      assert(error instanceof CommitRejectedError);
      assertEquals(error.reason, "lease-lost");
      assertEquals(serve.posted.length, 1);
      assertEquals(dropped, []);
    },
    leasedModel,
    (_partition, leaseId) => dropped.push(leaseId),
  );
});

Deno.test("createServeCommitSink: an unleased resend serve refuses too, under another holder's lease, is the caller's", async () => {
  await withCheckout(
    async ({ serve, cache, sink }) => {
      serve.leaseLost = () => true;
      const { commit } = await chunkedCommit(cache, 2);
      const error = await assertRejects(() => sink.append(commit));
      assert(error instanceof CommitRejectedError);
      assertEquals(error.reason, "lease-lost");
      assertEquals(
        serve.posted.map((post) => post.envelope.lease),
        [LEASE.leaseId, undefined],
      );
    },
    (partition) => partition.equals(MODEL) ? UNCONFIRMED : undefined,
    () => {},
  );
});

Deno.test("createServeCommitSink: an outbox entry records the lease it was prepared under", async () => {
  await withCheckout(async ({ outbox, cache, sink }) => {
    const { commit } = await chunkedCommit(cache, 2);
    await sink.outbox!.prepare({
      commit,
      unitId: "u",
      base: { seq: 0, txnId: undefined },
    });
    const [entry] = (await outbox.entries()).entries;
    assertEquals(entry.lease, { leaseId: LEASE.leaseId, fence: LEASE.fence });
  }, leasedModel);
});

Deno.test("createServeCommitSink: a held lease's floor raises a data name's high-water mark above the copy's", async () => {
  await withCheckout(async ({ sink }) => {
    assertEquals(await sink.dataHighWater!("", MODEL, "vpc"), 7);
    assertEquals(await sink.dataHighWater!("", MODEL, "other"), 0);
  }, leasedModel);
});

Deno.test("createServeCommitSink: a commit landed under a lease reports the data versions it recorded or removed, so the lease's floor follows them", async () => {
  const reported: unknown[] = [];
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-sink-floor-" });
  const store = SqliteCommitStore.open(join(dir, "commits.db"), {
    follower: true,
  });
  const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
  const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
  const serve = new FakeServe();
  const catchUp = new ServeCatchUp({
    client: serve,
    commitStore: store,
    state,
    copyDir: dir,
    namespace: "",
  });
  const cache = new CachedServeStorage(
    join(dir, "datastore"),
    new ServeChunkStorage(serve),
    NO_SYNC,
  );
  const lifetime = new AbortController();
  const sink = createServeCommitSink({
    client: serve,
    commitStore: store,
    catchUp,
    chunkCache: cache,
    outbox,
    signal: () => lifetime.signal,
    leaseOf: leasedModel,
    onLeasedCommit: (partition, leaseId, landed) => {
      reported.push([partition.toString(), leaseId, landed]);
      return Promise.resolve();
    },
  });
  try {
    const commit = modelCommit(1, [
      await savePut("vpc", 4),
      versionOp("vpc", 4),
    ]);
    await sink.append(commit);
    // a removal of a version never recorded raises the mark too
    await sink.append(modelCommit(2, [deleteVersion("vpc", 6)]));
    assertEquals(reported, [[
      MODEL.toString(),
      LEASE.leaseId,
      [{ name: "vpc", version: 4 }],
    ], [
      MODEL.toString(),
      LEASE.leaseId,
      [{ name: "vpc", version: 6 }],
    ]]);
  } finally {
    lifetime.abort();
    state.close();
    await outbox.close();
    await store.close();
    await removeTempDir(dir);
  }
});

Deno.test("createServeCommitSink: a unit's commits to two partitions travel in one batch with one chunks/has, and land in the copy as serve stamped them, unread", async () => {
  await withCheckout(async ({ store, serve, cache, sink }) => {
    serve.takesBatches = true;
    serve.stampsReplies = true;
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    await uow.commit();

    assertEquals(serve.batches, [{
      partitions: [MODEL.toString(), runPartition().toString()],
    }]);
    assertEquals(serve.requests.hasChunks, 1);
    assertEquals(serve.requests.partitionCommits, 0, "nothing read back");
    const local = await copyCommit(store, 1);
    assertEquals(local.principal, SERVE_PRINCIPAL);
    assertEquals(local.writer, SERVE_WRITER);
  });
});

Deno.test("createServeCommitSink: a batch commit serve did not try is left to the unit, which holds a run commit behind a refusal", async () => {
  await withCheckout(
    async ({ serve, cache, sink }) => {
      serve.takesBatches = true;
      serve.leaseLost = (lease) => lease === "lease-model";
      const uow = createCommitLogUnitOfWork(
        contextHook(),
        unitOptions(sink, cache),
      );
      await uow.stageOp(blobChange("a"));
      await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
      await assertRejects(() => uow.commit(), PartitionsRefusedError);
      assertEquals(
        serve.posted.map((posted) => posted.partition),
        [MODEL.toString()],
        "the run commit was never sent",
      );
      assertEquals(serve.head(runPartition()), 0);
    },
    (partition) =>
      partition.equals(MODEL)
        ? { leaseId: "lease-model", fence: 1, floor: [] }
        : undefined,
  );
});

Deno.test("createServeCommitSink: the final batch ends only a lease its hold offered, quieting the hold first", async () => {
  resetServeLeasesForTesting();
  try {
    await withCheckout(async ({ serve, cache, sink }) => {
      serve.takesBatches = true;
      const quieted: string[] = [];
      offerServeLeaseRelease(
        "lease-1",
        () => {
          quieted.push("lease-1");
          return Promise.resolve();
        },
        () => {},
        () => {},
      );
      const uow = createCommitLogUnitOfWork(
        contextHook(),
        unitOptions(sink, cache),
      );
      await uow.stageOp(blobChange("a"));
      await uow.checkpoint({ release: "lease-1" });
      assertEquals(quieted, ["lease-1"]);
      assertEquals(serve.releasedByBatch, ["lease-1"]);
      assertEquals(serveLeaseReleasedByCommit("lease-1"), true);

      // a lease no hold here offered is never named to serve: the one commit
      // goes alone, as one with nothing to end does
      await uow.stageOp(blobChange("b"));
      await uow.checkpoint({ release: "lease-unknown" });
      assertEquals(serve.batches.length, 1);
      assertEquals(serve.releasedByBatch, ["lease-1"]);
      assertEquals(serve.posted.length, 2);
      await uow.commit();
    });
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("createServeCommitSink: a batch waits until the one before it was sent", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    const first = await sink.beginBatch!(2);
    let secondReady = false;
    const second = sink.beginBatch!(1, { release: "lease-2" }).then(
      (batch) => {
        secondReady = true;
        return batch;
      },
    );
    await Promise.resolve();
    assertEquals(secondReady, false);
    await first!.skip(0);
    assertEquals(secondReady, false);
    await first!.skip(1);
    const batch = await second;
    assertEquals(secondReady, true);
    await batch!.skip(0);
    assertEquals(serve.batches, [], "nothing to send, so no request");
    void cache;
  });
});

Deno.test("createServeCommitSink: a hold quieted for a release serve did not make renews again", async () => {
  resetServeLeasesForTesting();
  try {
    await withCheckout(
      async ({ serve, cache, sink }) => {
        serve.takesBatches = true;
        serve.leaseLost = () => true;
        const events: string[] = [];
        offerServeLeaseRelease(
          "lease-1",
          () => {
            events.push("quiet");
            return Promise.resolve();
          },
          () => events.push("resume"),
          () => events.push("settled"),
        );
        const uow = createCommitLogUnitOfWork(
          contextHook(),
          unitOptions(sink, cache),
        );
        await uow.stageOp(blobChange("a"));
        await assertRejects(() => uow.checkpoint({ release: "lease-1" }));
        assertEquals(events, ["quiet", "resume"]);
        assertEquals(serve.releasedByBatch, []);
      },
      () => ({ leaseId: "lease-1", fence: 1, floor: [] }),
    );
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("createServeCommitSink: a final batch carrying much keeps its hold renewing and names no release; a small one quiets it and ends the lease", async () => {
  resetServeLeasesForTesting();
  try {
    await withCheckout(async ({ serve, cache, sink }) => {
      serve.takesBatches = true;
      const quieted: string[] = [];
      for (const id of ["big", "small"]) {
        offerServeLeaseRelease(
          id,
          () => {
            quieted.push(id);
            return Promise.resolve();
          },
          () => {},
          () => {},
        );
      }
      const uow = createCommitLogUnitOfWork(
        contextHook(),
        unitOptions(sink, cache),
      );
      const large = blobChange("large");
      await uow.stageOp({
        ...large,
        put: { ...large.put, content: bytesOf(2 * 1024 * 1024) },
      });
      await uow.stageOp({ partition: runPartition(), op: await runPut("r1") });
      await uow.checkpoint({ release: "big" });
      await uow.stageOp(blobChange("b"));
      await uow.stageOp({ partition: runPartition(), op: await runPut("r2") });
      await uow.checkpoint({ release: "small" });
      assertEquals(quieted, ["small"]);
      assertEquals(serve.batches.map((batch) => batch.release), [
        undefined,
        "small",
      ]);
      assertEquals(serve.releasedByBatch, ["small"]);
      await uow.commit();
    });
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("createServeCommitSink: a serve whose route refuses batches as unknown gets each commit alone", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    serve.postCommits = () =>
      Promise.reject(new ServeUpstreamError(404, "not_found", "no route"));
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    await uow.commit();
    assertEquals(serve.posted.map((p) => p.partition), [
      MODEL.toString(),
      runPartition().toString(),
    ]);
  });
});

Deno.test("createServeCommitSink: a commit serve acknowledges, or one a recovery finds landed, is recorded as this checkout's (swamp-club#4581)", async () => {
  await withCheckout(async ({ state, serve, sink }) => {
    const landed = modelCommit(1, [await savePut("a", 1)]);
    await sink.append(landed);
    const found = modelCommit(2, [await savePut("b", 1)]);
    serve.postFaults.push({ kind: "maybe" });
    await assertRejects(() => sink.append(found), ServeUnreachableError);
    const refused = modelCommit(3, [await savePut("c", 1)]);
    serve.postFaults.push({ kind: "never" });
    await assertRejects(() => sink.append(refused), ServeUnreachableError);

    assertEquals([...state.acknowledged("", MODEL.toString())], [
      landed.txnId,
    ]);
    assertEquals(await sink.outbox!.landedSeq!("", MODEL, found.txnId), 2);
    assertEquals(
      await sink.outbox!.landedSeq!("", MODEL, refused.txnId),
      undefined,
    );
    assertEquals(
      new Set(state.acknowledged("", MODEL.toString())),
      new Set([landed.txnId, found.txnId]),
    );
  });
});

/** serve lands the commit, then the follower that forwarded it loses the leader */
function landsThenNotLeader(serve: FakeServe, inFlight: boolean): void {
  const post = serve.postCommit.bind(serve);
  serve.postCommit = async (...args: Parameters<FakeServe["postCommit"]>) => {
    await post(...args);
    throw new ServeNotLeaderError(undefined, false, inFlight);
  };
}

Deno.test("createServeCommitSink: a commit that may have reached serve counts as may-have-landed only when it has effects", async () => {
  for (
    const [label, partition, expected] of [
      ["data", undefined, true],
      ["run checkpoint", runPartition(), false],
    ] as const
  ) {
    resetCommandLandedForTesting();
    try {
      await withCheckout(async ({ serve, sink }) => {
        serve.postFaults.push({ kind: "maybe" });
        const commit = modelCommit(
          1,
          [partition === undefined ? await savePut("a", 1) : await runPut("r")],
          partition === undefined ? {} : { partition },
        );
        await assertRejects(() => sink.append(commit), ServeUnreachableError);
        assertEquals(commandMayHaveLanded(), expected, label);
      });
    } finally {
      clearServeUnreachableLatches();
      resetCommandLandedForTesting();
    }
  }
});

Deno.test("createServeCommitSink: a forwarded commit refused not-leader in flight may have landed; one refused before it was sent did not", async () => {
  for (const inFlight of [true, false]) {
    resetCommandLandedForTesting();
    try {
      await withCheckout(async ({ serve, sink }) => {
        landsThenNotLeader(serve, inFlight);
        const commit = modelCommit(1, [await savePut("a", 1)]);
        await assertRejects(() => sink.append(commit), ServeNotLeaderError);
        assertEquals(commandMayHaveLanded(), inFlight, `inFlight ${inFlight}`);
      });
    } finally {
      resetCommandLandedForTesting();
    }
  }
});

Deno.test("createServeCommitSink: a releasing batch that may have run settles its hold unreleased, never resuming it, and may have landed", async () => {
  for (
    const refusal of [
      () => new ServeNotLeaderError(undefined, false, true),
      () =>
        new ServeUnreachableError(
          "https://serve.test",
          "maybe",
          new Error("reply lost"),
        ),
    ]
  ) {
    resetServeLeasesForTesting();
    resetCommandLandedForTesting();
    try {
      await withCheckout(async ({ serve, cache, sink }) => {
        serve.takesBatches = true;
        serve.postCommits = () => Promise.reject(refusal());
        const events: string[] = [];
        offerServeLeaseRelease(
          "lease-1",
          () => {
            events.push("quiet");
            return Promise.resolve();
          },
          () => events.push("resume"),
          () => events.push("settled"),
        );
        const uow = createCommitLogUnitOfWork(
          contextHook(),
          unitOptions(sink, cache),
        );
        await uow.stageOp(blobChange("a"));
        await assertRejects(() => uow.checkpoint({ release: "lease-1" }));
        assertEquals(events, ["quiet", "settled"]);
        assertEquals(commandMayHaveLanded(), true);
        await uow.abandon().catch(() => {});
      });
    } finally {
      clearServeUnreachableLatches();
      resetServeLeasesForTesting();
      resetCommandLandedForTesting();
    }
  }
});

/** the first send lands at the leader, a follower's reads never show it, and serve answers 503 in flight */
function landsUnseenThenNotLeader(serve: FakeServe): void {
  const post = serve.postCommit.bind(serve);
  let first = true;
  serve.postCommit = async (...args: Parameters<FakeServe["postCommit"]>) => {
    const reply = await post(...args);
    if (!first) return reply;
    first = false;
    serve.hidden.add(args[1].txnId);
    throw new ServeNotLeaderError(undefined, false, true);
  };
}

Deno.test("createServeCommitSink: after a forwarded send that may have run, neither a follower's read without it nor a later refusal before sending makes it not landed", async () => {
  resetCommandLandedForTesting();
  try {
    await withCheckout(async ({ serve, sink }) => {
      landsUnseenThenNotLeader(serve);
      const commit = modelCommit(1, [await savePut("a", 1)]);
      await assertRejects(() => sink.append(commit), ServeNotLeaderError);
      serve.postFaults.push({ kind: "not-leader", inFlight: false });
      await assertRejects(() => sink.append(commit));
      await assertRejects(() =>
        sink.outbox!.landedSeq!("", MODEL, commit.txnId)
      );
      assertEquals(serve.head(MODEL), 1, "it landed at the leader");
    });
  } finally {
    clearServeUnreachableLatches();
    resetCommandLandedForTesting();
  }
});

Deno.test("createServeCommitSink: a unit whose forwarded commit may have run keeps its outbox entry and ends may-land, though a follower's read lacks it and a later send was refused before it was sent", async () => {
  resetCommandLandedForTesting();
  try {
    await withCheckout(async ({ outbox, serve, cache, sink }) => {
      landsUnseenThenNotLeader(serve);
      const uow = createCommitLogUnitOfWork(
        contextHook(),
        unitOptions(sink, cache),
      );
      await uow.stageOp(blobChange("a"));
      await assertRejects(() => uow.checkpoint());
      serve.postFaults.push({ kind: "not-leader", inFlight: false });
      const error = await assertRejects(() => uow.commit());
      assertEquals(
        (error as { code?: unknown }).code,
        COMMIT_MAY_LAND_CODE,
        String(error),
      );
      assertEquals(await outbox.hasEntries(), true, "the entry is kept");
      assertEquals(commandMayHaveLanded(), true);
    });
  } finally {
    clearServeUnreachableLatches();
    resetCommandLandedForTesting();
  }
});

Deno.test("createServeCommitSink: a forwarded commit that may have run is sent once in its command; the later flush sends nothing, and the commit is in serve's log once", async () => {
  resetCommandLandedForTesting();
  try {
    await withCheckout(async ({ serve, cache, sink }) => {
      landsUnseenThenNotLeader(serve);
      const uow = createCommitLogUnitOfWork(
        contextHook(),
        unitOptions(sink, cache),
      );
      await uow.stageOp(blobChange("a"));
      await assertRejects(() => uow.checkpoint());
      const error = await assertRejects(() => uow.commit());
      assertEquals((error as { code?: unknown }).code, COMMIT_MAY_LAND_CODE);
      assertEquals(serve.posted.length, 1, "sent once");
      // had it been sent again, serve would have answered a duplicate: once
      assertEquals(serve.head(MODEL), 1);
    });
  } finally {
    clearServeUnreachableLatches();
    resetCommandLandedForTesting();
  }
});

const LARGE_CONTENT_BYTES = 70 * 1024 * 1024;

Deno.test("createServeCommitSink: a commit sent alone carries at most its inline byte budget and puts the rest ahead (swamp-club#5180)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp({
      partition: MODEL,
      put: {
        intent: modelIntent({ kind: "data.save", name: "big", version: 1 }),
        key: dataKey("big", 1),
        content: bytesOf(LARGE_CONTENT_BYTES),
      },
    });
    await uow.commit();

    const [posted] = serve.posted;
    const inlineBytes = posted.chunks.reduce(
      (total, sha256) => total + serve.chunks.get(sha256)!.byteLength,
      0,
    );
    assert(
      inlineBytes <= MAX_INLINE_CARRIED_BYTES,
      `carried ${inlineBytes} bytes inline`,
    );
    assert(serve.uploads.length > 0, "the rest went ahead");
    const refs = (await Commit.fromJSON(serve.commitAt(MODEL, 1)!)).chunkRefs();
    const sent = [...posted.chunks, ...serve.uploads.map((u) => u.sha256)];
    assertEquals(new Set(sent), new Set(refs), "every chunk reached serve");
    assertEquals(sent.length, new Set(refs).size, "each chunk sent once");
  });
});

Deno.test("createServeCommitSink: a batch whose new chunks pass the batch budget still goes as one batch, carrying at most the budget and putting the rest ahead (swamp-club#5180)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp({
      partition: MODEL,
      put: {
        intent: modelIntent({ kind: "data.save", name: "big", version: 1 }),
        key: dataKey("big", 1),
        content: bytesOf(LARGE_CONTENT_BYTES),
      },
    });
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    await uow.commit();

    assertEquals(serve.batches.length, 1, "sent as a batch, not given up");
    assert(serve.uploads.length > 0, "chunks past the budget went ahead");
    const inlineBytes = serve.posted.flatMap((posted) => posted.chunks).reduce(
      (total, sha256) => total + serve.chunks.get(sha256)!.byteLength,
      0,
    );
    assert(
      inlineBytes <= MAX_INLINE_CARRIED_BYTES,
      `the batch carried ${inlineBytes} bytes inline`,
    );
  });
});

const BIG_CHUNK_BYTES = 10 * 1024 * 1024;
const BIG_INLINE_CHUNKS = Math.floor(
  MAX_INLINE_CARRIED_BYTES / BIG_CHUNK_BYTES,
);

/** a commit of count 10 MiB chunks, cached here */
async function bigChunkedCommit(
  cache: CachedServeStorage,
  count = 5,
): Promise<{ commit: Commit; hashes: string[] }> {
  const signal = new AbortController().signal;
  const parts: { sha256: string; size: number }[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = new Uint8Array(BIG_CHUNK_BYTES).fill(i + 1);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes),
    );
    const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, "0"))
      .join("");
    await cache.put("_default", sha256, bytes, signal);
    parts.push({ sha256, size: BIG_CHUNK_BYTES });
  }
  const blob = BlobRef.create({
    sha256: await sha256Of("big-whole"),
    size: parts.length * BIG_CHUNK_BYTES,
    parts,
  });
  const commit = modelCommit(1, [await blobPut("big", 1, blob)], {
    fence: 3,
    principal: "local-should-not-be-sent",
  });
  return { commit, hashes: parts.map((part) => part.sha256) };
}

Deno.test("createServeCommitSink: chunks serve lost before the commit are resent within the inline budget, the rest put ahead (swamp-club#5180)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    // thirteen chunks: the inline budget's ride inline, the rest go ahead and
    // are then lost, so the resend names more than one commit's inline budget
    const { commit, hashes } = await bigChunkedCommit(cache, 13);
    serve.postFaults.push({ kind: "collect", hashes });

    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals(serve.posted.length, 2, "sent, then resent once");
    for (const posted of serve.posted) {
      assert(
        posted.chunks.length * BIG_CHUNK_BYTES <= MAX_INLINE_CARRIED_BYTES,
        `carried ${posted.chunks.length} chunks inline`,
      );
    }
    for (const hash of hashes) {
      assert(serve.chunks.has(hash), "serve holds every chunk");
    }
  });
});

Deno.test("createServeCommitSink: chunk uploads serve keeps failing count toward the commit's attempts, then it fails without sending (swamp-club#5180)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit } = await bigChunkedCommit(cache, 13);
    serve.failsPuts = new ServeUpstreamError(
      500,
      "internal_error",
      "Internal error",
    );
    for (let attempt = 1; attempt <= CARRIED_SEND_ATTEMPTS; attempt++) {
      const error = await assertRejects(() => sink.append(commit));
      assert(error instanceof ServeUpstreamError, `attempt ${attempt}`);
    }
    const uploadsWhenSpent = serve.requests.putChunk;
    assert(uploadsWhenSpent >= CARRIED_SEND_ATTEMPTS);
    await assertRejects(() => sink.append(commit), ServeUpstreamError);
    assertEquals(serve.requests.putChunk, uploadsWhenSpent, "no upload after");
    assertEquals(serve.requests.postCommit, 0);
  });
});

Deno.test("createServeCommitSink: a failed upload on the resend of lost chunks counts once toward the commit's attempts (swamp-club#5180)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { commit, hashes } = await bigChunkedCommit(cache, 13);
    serve.postFaults.push({ kind: "collect", hashes });
    serve.failsPuts = new ServeUpstreamError(
      500,
      "internal_error",
      "Internal error",
    );
    // the first send's uploads land; every one after fails
    serve.failsPutsAfter = 13 - BIG_INLINE_CHUNKS;
    for (let attempt = 1; attempt <= CARRIED_SEND_ATTEMPTS; attempt++) {
      const uploads = serve.requests.putChunk;
      await assertRejects(() => sink.append(commit));
      assert(serve.requests.putChunk > uploads, `attempt ${attempt} uploads`);
    }
    const uploadsWhenSpent = serve.requests.putChunk;
    const postsWhenSpent = serve.requests.postCommit;
    await assertRejects(() => sink.append(commit), ServeUpstreamError);
    assertEquals(serve.requests.putChunk, uploadsWhenSpent, "no upload after");
    assertEquals(serve.requests.postCommit, postsWhenSpent, "no post after");
  });
});

Deno.test("createServeCommitSink: a cache read that fails while chunks are put ahead returns only once those uploads have settled (swamp-club#5180)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    // the inline budget's ride inline, the next go ahead four at a time, and
    // the eleventh cannot be read
    const { commit, hashes } = await bigChunkedCommit(cache, 13);
    const put = serve.putChunk.bind(serve);
    let started = 0;
    let settled = 0;
    serve.putChunk = async (sha256, bytes, signal, partition) => {
      started++;
      // a macrotask later, so a caller that stops waiting returns first
      await new Promise((resolve) => setTimeout(resolve, 0));
      settled++;
      return await put(sha256, bytes, signal, partition);
    };
    const open = cache.openChunk.bind(cache);
    cache.openChunk = (namespace, sha256, signal) =>
      sha256 === hashes[10]
        ? Promise.reject(new Error("cache read failed"))
        : open(namespace, sha256, signal);

    await assertRejects(() => sink.append(commit), Error, "cache read failed");
    assertEquals(
      started,
      10 - BIG_INLINE_CHUNKS,
      "every chunk before the unreadable one went ahead",
    );
    assertEquals(settled, started, "no upload outlived the send");
  });
});

/** serve takes uploads from a cached file, read a piece at a time */
function streamsUploads(serve: FakeServe): { readonly streamed: string[] } {
  const streamed: string[] = [];
  Object.assign(serve, {
    putChunkFile: async (
      sha256: string,
      body: StreamedBody,
      signal: AbortSignal,
      partition?: PartitionKey,
    ) => {
      streamed.push(sha256);
      const pieces: Uint8Array[] = [];
      for await (const piece of body.chunks()) pieces.push(piece);
      const bytes = new Uint8Array(body.size);
      let at = 0;
      for (const piece of pieces) {
        bytes.set(piece, at);
        at += piece.byteLength;
      }
      return await serve.putChunk(sha256, bytes, signal, partition);
    },
  });
  return { streamed };
}

/** every whole read of a cached chunk, through get or an opened file */
function countWholeReads(cache: CachedServeStorage): Map<string, number> {
  const reads = new Map<string, number>();
  const count = (sha256: string) =>
    reads.set(sha256, (reads.get(sha256) ?? 0) + 1);
  const get = cache.get.bind(cache);
  cache.get = (namespace, sha256, signal) => {
    count(sha256);
    return get(namespace, sha256, signal);
  };
  const open = cache.openChunk.bind(cache);
  cache.openChunk = async (namespace, sha256, signal) => {
    const file = await open(namespace, sha256, signal);
    if (file === null) return null;
    const read = file.read.bind(file);
    file.read = () => {
      count(sha256);
      return read();
    };
    return file;
  };
  return reads;
}

Deno.test("createServeCommitSink: inline carrying is two chunks' worth, put ahead four at a time", () => {
  assertEquals(MAX_INLINE_CARRIED_BYTES, 32 * 1024 * 1024);
  assertEquals(PUT_AHEAD_CONCURRENCY, 4);
});

Deno.test("createServeCommitSink: a chunk put ahead goes from its cached file, never read whole; only inline chunks are read (swamp-club#5191)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { streamed } = streamsUploads(serve);
    const reads = countWholeReads(cache);
    const { commit, hashes } = await bigChunkedCommit(cache, 6);
    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });

    const [posted] = serve.posted;
    assertEquals(posted.chunks.length, BIG_INLINE_CHUNKS);
    assertEquals(
      new Set(streamed),
      new Set(hashes.filter((hash) => !posted.chunks.includes(hash))),
    );
    assertEquals(serve.requests.putChunk, streamed.length);
    assertEquals([...reads.keys()].sort(), [...posted.chunks].sort());
    for (const hash of hashes) {
      assert(serve.chunks.has(hash), "serve holds every chunk");
    }
  });
});

async function commitToModel(
  id: string,
  seq: number,
  name = "a",
): Promise<Commit> {
  const op = await putOp({
    intent: createIntent({
      kind: "data.save",
      name,
      version: seq,
      model: modelRef(MODEL_TYPE, id),
    }),
    key: RecordKey.create(
      `data/${MODEL_TYPE.normalized}/${id}/${name}/${seq}/raw`,
    ),
    inline: btoa(`${id}@${seq}`),
  });
  return Commit.create({
    seq,
    partition: partitionOf({ kind: "model", type: MODEL_TYPE, id }),
    namespace: "",
    txnId: crypto.randomUUID(),
    writer: { host: "host-a", pid: 4242, instance: "cli-1" },
    at: "2026-10-11T00:00:00.000Z",
    ops: [op],
  });
}

function countConcurrentAppends(store: SqliteCommitStore): { most: number } {
  const seen = { most: 0 };
  let inFlight = 0;
  const append = store.append.bind(store);
  store.append = async (commit) => {
    inFlight++;
    seen.most = Math.max(seen.most, inFlight);
    try {
      return await append(commit);
    } finally {
      inFlight--;
    }
  };
  return seen;
}

Deno.test("createServeCommitSink: a batch's landed commits to distinct partitions are taken into the copy together", async () => {
  await withCheckout(async ({ serve, store, sink }) => {
    serve.takesBatches = true;
    serve.stampsReplies = true;
    const commits = await Promise.all(
      Array.from({ length: 6 }, () => commitToModel(crypto.randomUUID(), 1)),
    );
    const appends = countConcurrentAppends(store);
    const batch = await sink.beginBatch!(commits.length);
    const results = await Promise.all(
      commits.map((commit, slot) => batch!.append(slot, commit)),
    );
    assertEquals(serve.batches.length, 1);
    assertEquals(
      results.map((result) => result.kind),
      commits.map(() => "appended"),
    );
    assert(appends.most > 1, `appends in flight at most ${appends.most}`);
    for (const commit of commits) {
      assertEquals((await store.head("", commit.partition)).seq, 1);
    }
  });
});

Deno.test("createServeCommitSink: a chunk not in the cache's own files is read and put as before (swamp-club#5191)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { streamed } = streamsUploads(serve);
    const { commit, hashes } = await bigChunkedCommit(cache, 6);
    const open = cache.openChunk.bind(cache);
    cache.openChunk = (namespace, sha256, signal) =>
      sha256 === hashes[5]
        ? Promise.resolve(null)
        : open(namespace, sha256, signal);

    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assert(!streamed.includes(hashes[5]), "not sent from a file");
    assert(
      serve.uploads.some((upload) => upload.sha256 === hashes[5]),
      "put as bytes",
    );
  });
});

Deno.test("createServeCommitSink: uploads from cached files serve keeps failing count toward the commit's attempts, then it fails without sending (swamp-club#5191)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    const { streamed } = streamsUploads(serve);
    const { commit } = await bigChunkedCommit(cache, 6);
    serve.failsPuts = new ServeUpstreamError(
      500,
      "internal_error",
      "Internal error",
    );
    for (let attempt = 1; attempt <= CARRIED_SEND_ATTEMPTS; attempt++) {
      await assertRejects(() => sink.append(commit), ServeUpstreamError);
    }
    const uploadsWhenSpent = streamed.length;
    assert(uploadsWhenSpent >= CARRIED_SEND_ATTEMPTS);
    await assertRejects(() => sink.append(commit), ServeUpstreamError);
    assertEquals(streamed.length, uploadsWhenSpent, "no upload after");
    assertEquals(serve.requests.postCommit, 0);
  });
});

Deno.test("createServeCommitSink: a batch of one that falls back to the single route asks chunks/has once and reads each inline chunk once (swamp-club#5191)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    streamsUploads(serve);
    const reads = countWholeReads(cache);
    const { commit } = await bigChunkedCommit(cache, 5);
    // a release this process never offered cannot be quieted, so the batch
    // of one goes on the single route
    const batch = (await sink.beginBatch!(1, { release: "not-offered" }))!;
    assertEquals(await batch.append(0, commit), { kind: "appended", seq: 1 });

    assertEquals(serve.batches.length, 0, "sent alone");
    assertEquals(serve.requests.hasChunks, 1);
    assertEquals(serve.posted.length, 1);
    assertEquals(serve.posted[0].chunks.length, BIG_INLINE_CHUNKS);
    for (const hash of serve.posted[0].chunks) {
      assertEquals(reads.get(hash), 1, "read once");
    }
  });
});

Deno.test("createServeCommitSink: what a batch of one checked is not kept past its send, so a later send of the commit checks again (swamp-club#5191)", async () => {
  await withCheckout(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    const { commit } = await bigChunkedCommit(cache, 2);
    serve.failsCarried = new ServeUpstreamError(
      500,
      "internal_error",
      "Internal error",
    );
    const batch = (await sink.beginBatch!(1, { release: "not-offered" }))!;
    await assertRejects(() => batch.append(0, commit), ServeUpstreamError);
    assertEquals(serve.requests.hasChunks, 1);

    serve.failsCarried = undefined;
    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals(serve.requests.hasChunks, 2, "checked again");
  });
});

Deno.test("createServeCommitSink: two commits to one partition in a batch are taken into the copy in seq order", async () => {
  await withCheckout(async ({ serve, store, sink }) => {
    serve.takesBatches = true;
    serve.stampsReplies = true;
    const id = crypto.randomUUID();
    const other = await commitToModel(crypto.randomUUID(), 1);
    const first = await commitToModel(id, 1);
    const second = await commitToModel(id, 2, "b");
    const order: number[] = [];
    const append = store.append.bind(store);
    store.append = (commit) => {
      if (commit.partition.equals(first.partition)) order.push(commit.seq);
      return append(commit);
    };
    const batch = await sink.beginBatch!(3);
    const results = await Promise.all([
      batch!.append(0, first),
      batch!.append(1, other),
      batch!.append(2, second),
    ]);
    assertEquals(results.map((result) => result.kind), [
      "appended",
      "appended",
      "appended",
    ]);
    assertEquals(order, [1, 2]);
    assertEquals((await store.head("", first.partition)).seq, 2);
  });
});

/** a ride-out on a fake clock: each wait is recorded and advances it */
function rideOutClock(budgetMs = 60_000) {
  let at = 0;
  const waits: number[] = [];
  return {
    waits,
    rideOut: {
      budgetMs,
      now: () => at,
      delay: (ms: number, signal: AbortSignal) => {
        signal.throwIfAborted();
        waits.push(ms);
        at += ms;
        return Promise.resolve();
      },
    },
  };
}

async function withRideOut(
  fn: (c: Checkout) => Promise<void>,
  rideOut: ServeCommitSinkOptions["takeoverRideOut"],
) {
  // a latch another test left would end a ride-out before it starts
  clearServeUnreachableLatches();
  try {
    await withCheckout(fn, undefined, undefined, rideOut);
  } finally {
    clearServeUnreachableLatches();
  }
}

Deno.test("createServeCommitSink: a commit refused as not the leader during a takeover is sent again under its txnId with backoff, and lands once", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push(
      { kind: "not-leader", inFlight: false },
      { kind: "not-leader", inFlight: false },
    );
    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals(serve.posted.length, 3);
    assertEquals(
      new Set(serve.posted.map((post) => post.envelope.txnId)).size,
      1,
    );
    assertEquals(clock.waits, [1_000, 2_000]);
    assertEquals(serve.head(MODEL), 1);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a ride-out past five seconds tells the user once why the command waits, and a shorter one says nothing", async () => {
  for (const [faults, told] of [[2, 0], [5, 1]] as const) {
    const clock = rideOutClock();
    const records: LogRecord[] = [];
    await configure({
      sinks: { capture: (record: LogRecord) => records.push(record) },
      loggers: [
        {
          category: ["datastore", "v3", "serve"],
          lowestLevel: "warning",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
      ],
      reset: true,
    });
    try {
      await withRideOut(async ({ serve, sink }) => {
        const commit = modelCommit(1, [await savePut("a", 1)]);
        for (let i = 0; i < faults; i++) {
          serve.postFaults.push({ kind: "not-leader", inFlight: false });
        }
        assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
      }, clock.rideOut);
    } finally {
      await reset();
    }
    const warnings = records.map((r) => r.message.map(String).join(""))
      .filter((message) => message.includes("has not taken"));
    assertEquals(warnings.length, told, warnings.join("\n"));
  }
});

Deno.test("createServeCommitSink: a commit a follower forwarded before losing its leader is sent again and answered as the commit already landed, never appended twice", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "not-leader", inFlight: true });
    assertEquals(await sink.append(commit), { kind: "duplicate", seq: 1 });
    assertEquals(serve.head(MODEL), 1);
    assertEquals(serveUnreachableLatched(serve.baseUrl), false);
    // a later commit of the command still goes: nothing stopped its sends
    const next = modelCommit(2, [await savePut("b", 1)]);
    assertEquals(await sink.append(next), { kind: "appended", seq: 2 });
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a commit whose reply serve never gave is not ridden out: the command ends at once, as a stalled serve's does", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    noteServeAnswered(serve.baseUrl);
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "maybe" });
    const error = await assertRejects(
      () => sink.append(commit),
      ServeUnreachableError,
    );
    assertEquals(error.sent, "maybe");
    assertEquals(serve.posted.length, 1);
    assertEquals(clock.waits, []);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a ride-out that outlasts its budget fails as the send would have failed, and a send that may have run before it stays may-have-run", async () => {
  const spent = rideOutClock(5_000);
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    for (let i = 0; i < 20; i++) {
      serve.postFaults.push({ kind: "not-leader", inFlight: false });
    }
    const error = await assertRejects(
      () => sink.append(commit),
      ServeNotLeaderError,
    );
    assertEquals(error.inFlight, false);
    assertEquals(
      error.message,
      new ServeNotLeaderError(undefined, false, false).message,
    );
    assertEquals(spent.waits, [1_000, 2_000, 2_000]);
    assertEquals(serve.head(MODEL), 0);
  }, spent.rideOut);

  resetCommandLandedForTesting();
  const ranFirst = rideOutClock(5_000);
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "not-leader", inFlight: true });
    for (let i = 0; i < 20; i++) {
      serve.postFaults.push({ kind: "not-leader", inFlight: false });
    }
    // the first send landed before its refusal; every re-send is refused
    await assertRejects(() => sink.append(commit));
    assert(commandMayHaveLanded(), "the command may have landed");
    assertEquals(await sink.outbox!.landedSeq!("", MODEL, commit.txnId), 1);
  }, ranFirst.rideOut);
});

Deno.test("createServeCommitSink: a commit refused a connection by a serve that never answered the command fails at once for the offline and outbox path", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "never" });
    const error = await assertRejects(
      () => sink.append(commit),
      ServeUnreachableError,
    );
    assertEquals(error.sent, "never");
    assertEquals(serve.posted.length, 1);
    assertEquals(clock.waits, []);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a cancelled wait ends the ride-out with the send's own failure", async () => {
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "not-leader", inFlight: false });
    const error = await assertRejects(
      () => sink.append(commit),
      ServeNotLeaderError,
    );
    assertEquals(error.inFlight, false);
    assertEquals(serve.posted.length, 1);
  }, {
    budgetMs: 60_000,
    now: () => 0,
    delay: () => Promise.reject(new DOMException("cancelled", "AbortError")),
  });
});

Deno.test("createServeCommitSink: a ride-out whose re-send finds another writer took its seq refuses it as a seq gap, as any stale send is", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "not-leader", inFlight: false });
    let posts = 0;
    serve.beforePost = async () => {
      if (++posts === 2) await otherWriter(serve);
    };
    const error = await assertRejects(
      () => sink.append(commit),
      CommitRejectedError,
    );
    assertEquals(error.reason, "seq-gap");
    assertEquals(serve.head(MODEL), 1, "only the other writer's commit");
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a batch refused during a takeover sends its commits alone, each riding it out, each landing once", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    serve.postFaults.push({ kind: "not-leader", inFlight: true });
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    await uow.commit();
    assertEquals(serve.head(MODEL), 1);
    assertEquals(serve.head(runPartition()), 1);
    assertEquals(serve.batches.length, 1);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: an outbox entry recovery re-sends through the upstream rides out a takeover and lands once", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    // the dead command's send landed; recovery's re-sends meet the takeover
    serve.postFaults.push(
      { kind: "not-leader", inFlight: true },
      { kind: "not-leader", inFlight: false },
      { kind: "not-leader", inFlight: false },
    );
    const upstream = (sink as ServeCommitSink).upstream;
    await assertRejects(() => upstream.appendUnderLease!(commit, undefined));
  }, { budgetMs: 0 });
  await withRideOut(async ({ serve, sink }) => {
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push(
      { kind: "not-leader", inFlight: true },
      { kind: "not-leader", inFlight: false },
      { kind: "not-leader", inFlight: false },
    );
    const upstream = (sink as ServeCommitSink).upstream;
    assertEquals(await upstream.appendUnderLease!(commit, undefined), {
      kind: "duplicate",
      seq: 1,
    });
    assertEquals(serve.head(MODEL), 1);
    assertEquals(clock.waits, [1_000, 2_000, 4_000]);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a ride-out does not start once another send of the command found serve unreachable", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    latchServeUnreachable(serve.baseUrl, new Error("found unreachable"));
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "not-leader", inFlight: false });
    await assertRejects(() => sink.append(commit));
    assertEquals(clock.waits, []);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a batch serve refused whole during a takeover sends its commits alone, each landing once", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    const postCommits = serve.postCommits.bind(serve);
    let batches = 0;
    serve.postCommits = (commits, release, signal) =>
      ++batches === 1
        ? Promise.reject(new ServeNotLeaderError(undefined, false, false))
        : postCommits(commits, release, signal);
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    await uow.commit();
    assertEquals(serve.head(MODEL), 1);
    assertEquals(serve.head(runPartition()), 1);
    assertEquals(batches, 1, "the batch was not sent again as a batch");
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a chunk check refused during a takeover is asked again, and its commit lands once", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, cache, sink }) => {
    const { commit } = await chunkedCommit(cache, 2);
    const has = serve.hasChunks.bind(serve);
    let asked = 0;
    serve.hasChunks = (hashes, signal) =>
      ++asked === 1
        ? Promise.reject(new ServeNotLeaderError(undefined, true, false))
        : has(hashes, signal);
    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals(asked, 2);
    assertEquals(serve.head(MODEL), 1);
    assertEquals(clock.waits, [1_000]);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a batch commit refused before serve took it during a takeover goes alone with the ones after it, and the unit lands", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, cache, sink }) => {
    serve.takesBatches = true;
    serve.postFaults.push({ kind: "not-leader", inFlight: false });
    const uow = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, cache),
    );
    await uow.stageOp(blobChange("a"));
    await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
    await uow.commit();
    assertEquals(serve.head(MODEL), 1);
    assertEquals(serve.head(runPartition()), 1);
    assertEquals(serve.batches.length, 1);
    const modelSends = serve.posted.filter((post) =>
      post.partition === MODEL.toString()
    );
    assertEquals(modelSends.length, 2, "refused in the batch, then alone");
    assertEquals(
      new Set(modelSends.map((post) => post.envelope.txnId)).size,
      1,
    );
  }, clock.rideOut);
});

/** serve has answered the command, then refuses connections while `down` */
function refusing(serve: FakeServe) {
  noteServeAnswered(serve.baseUrl);
  const state = { down: true, tries: 0 };
  const refused = () =>
    new ServeUnreachableError(
      serve.baseUrl,
      "never",
      new Error("tcp connect error"),
    );
  const post = serve.postCommit.bind(serve);
  serve.postCommit = (...args) => {
    state.tries++;
    return state.down ? Promise.reject(refused()) : post(...args);
  };
  const batch = serve.postCommits.bind(serve);
  serve.postCommits = (...args) =>
    state.down ? Promise.reject(refused()) : batch(...args);
  const has = serve.hasChunks.bind(serve);
  serve.hasChunks = (...args) =>
    state.down ? Promise.reject(refused()) : has(...args);
  return state;
}

Deno.test("createServeCommitSink: a commit refused a connection once serve has answered is sent again each second, and lands once under its txnId when serve is back (swamp-club#6230)", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    noteServeAnswered(serve.baseUrl);
    const commit = modelCommit(1, [await savePut("a", 1)]);
    serve.postFaults.push({ kind: "never" }, { kind: "never" }, {
      kind: "never",
    });
    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals(clock.waits, [1_000, 1_000, 1_000]);
    assertEquals(
      new Set(serve.posted.map((post) => post.envelope.txnId)).size,
      1,
    );
    assertEquals(serve.head(MODEL), 1);
    assertEquals(serveUnreachableLatched(serve.baseUrl), false);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a serve that stays down ends the wait after 15 s as never sent, latches only then, and a later commit fails at once", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, sink }) => {
    const state = refusing(serve);
    const commit = modelCommit(1, [await savePut("a", 1)]);
    const latchedAtTry: boolean[] = [];
    const post = serve.postCommit.bind(serve);
    serve.postCommit = (...args) => {
      latchedAtTry.push(serveUnreachableLatched(serve.baseUrl));
      return post(...args);
    };
    const error = await assertRejects(
      () => sink.append(commit),
      ServeUnreachableError,
    );
    assertEquals(error.sent, "never");
    assertEquals(clock.waits.reduce((a, b) => a + b, 0), 15_000);
    assertEquals(latchedAtTry.includes(true), false);
    assertEquals(serveUnreachableLatched(serve.baseUrl), true);
    const tries = state.tries;
    await assertRejects(() => sink.append(commit), ServeUnreachableError);
    assertEquals(state.tries, tries + 1);
    assertEquals(clock.waits.length, 15);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: an answer from serve starts the 15 s again, and the takeover budget bounds the whole send", async () => {
  const clock = rideOutClock(30_000);
  await withRideOut(async ({ serve, sink }) => {
    noteServeAnswered(serve.baseUrl);
    const commit = modelCommit(1, [await savePut("a", 1)]);
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 10; i++) serve.postFaults.push({ kind: "never" });
      serve.postFaults.push({ kind: "not-leader", inFlight: false });
    }
    await assertRejects(() => sink.append(commit));
    assertEquals(clock.waits.reduce((a, b) => a + b, 0), 30_000);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: the wait ends 500 ms before the shortest lease the command holds lapses, whichever partition is saved, and a renewal extends it", async () => {
  for (const renewedAt of [undefined, 3_000]) {
    for (const leased of [true, false]) {
      const clock = rideOutClock();
      clearServeUnreachableLatches();
      let lapsesAt = 6_000;
      try {
        await withCheckout(
          async ({ serve, sink }) => {
            refusing(serve);
            const commit = modelCommit(1, [await savePut("a", 1)]);
            await assertRejects(
              () => sink.append(commit),
              ServeUnreachableError,
            );
          },
          () =>
            leased ? { leaseId: "lease-1", fence: 1, floor: [] } : undefined,
          undefined,
          clock.rideOut,
          () => {
            const now = clock.rideOut.now();
            if (renewedAt !== undefined && now >= renewedAt) lapsesAt = 10_000;
            return lapsesAt - now;
          },
        );
      } finally {
        clearServeUnreachableLatches();
      }
      assertEquals(
        clock.waits.reduce((a, b) => a + b, 0),
        renewedAt === undefined ? 5_500 : 9_500,
      );
    }
  }
});

Deno.test("createServeCommitSink: a commit whose lease has under 500 ms left is not waited for", async () => {
  const clock = rideOutClock();
  clearServeUnreachableLatches();
  try {
    await withCheckout(
      async ({ serve, sink }) => {
        const state = refusing(serve);
        const commit = modelCommit(1, [await savePut("a", 1)]);
        await assertRejects(() => sink.append(commit), ServeUnreachableError);
        assertEquals(state.tries, 1);
      },
      undefined,
      undefined,
      clock.rideOut,
      () => 400,
    );
  } finally {
    clearServeUnreachableLatches();
  }
  assertEquals(clock.waits, []);
});

for (const batched of [true, false]) {
  const route = batched ? "a releasing batch" : "a commit alone";
  Deno.test(`createServeCommitSink: a unit with chunked content sent as ${route} lands once when serve is back, and ends as unreachable with no outbox entry when it is not (swamp-club#6230)`, async () => {
    for (const back of [true, false]) {
      const clock = rideOutClock();
      await withRideOut(async ({ serve, cache, sink, outbox }) => {
        serve.takesBatches = batched;
        const state = refusing(serve);
        const uow = createCommitLogUnitOfWork(
          contextHook(),
          unitOptions(sink, cache),
        );
        await uow.stageOp(blobChange("a"));
        await uow.stageOp({ partition: runPartition(), op: await runPut("r") });
        const has = serve.hasChunks.bind(serve);
        let asked = 0;
        serve.hasChunks = (...args) => {
          if (back && ++asked === 4) state.down = false;
          return has(...args);
        };
        if (back) {
          await uow.commit();
          assertEquals(serve.head(MODEL), 1);
          assertEquals(serve.head(runPartition()), 1);
        } else {
          const error = await assertRejects(
            () => uow.commit(),
            ServeUnreachableError,
          );
          assertEquals(error.sent, "never");
          assertEquals(serve.head(MODEL), 0);
        }
        assertEquals(await outbox.hasEntries(), false);
      }, clock.rideOut);
    }
  });
}

Deno.test("createServeCommitSink: a chunk check refused a connection after a send that may have run leaves the commit's outcome unknown", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, cache, sink }) => {
    noteServeAnswered(serve.baseUrl);
    const { commit } = await chunkedCommit(cache, 2);
    serve.postFaults.push({ kind: "not-leader", inFlight: true });
    const has = serve.hasChunks.bind(serve);
    let asked = 0;
    serve.hasChunks = (hashes, signal) =>
      ++asked === 1 ? has(hashes, signal) : Promise.reject(
        new ServeUnreachableError(
          serve.baseUrl,
          "never",
          new Error("tcp connect error"),
        ),
      );
    resetCommandLandedForTesting();
    await assertRejects(() => sink.append(commit), ServeUnreachableError);
    assert(commandMayHaveLanded(), "the first send may have run");
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a refused connection's notice names the time really left", async () => {
  const clock = rideOutClock();
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["datastore", "v3", "serve"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await withRideOut(async ({ serve, sink }) => {
      refusing(serve);
      const commit = modelCommit(1, [await savePut("a", 1)]);
      await assertRejects(() => sink.append(commit), ServeUnreachableError);
    }, clock.rideOut);
  } finally {
    await reset();
  }
  const notices = records.map((r) => r.message.map(String).join(""))
    .filter((message) => message.includes("has not taken"));
  assertEquals(notices.length, 1);
  assert(notices[0].includes("up to 10s more"), notices[0]);
  assert(!notices[0].includes("Run the command again"), notices[0]);
});

Deno.test("createServeCommitSink: a send that gives up lets another try in flight be refused before it latches serve unreachable, so neither may have landed", async () => {
  clearServeUnreachableLatches();
  resetCommandLandedForTesting();
  let at = 0;
  let expired = false;
  try {
    await withCheckout(
      async ({ serve, sink }) => {
        noteServeAnswered(serve.baseUrl);
        const refused = () =>
          new ServeUnreachableError(
            serve.baseUrl,
            "never",
            new Error("tcp connect error"),
          );
        const slow = await commitToModel(crypto.randomUUID(), 1);
        const quick = await commitToModel(crypto.randomUUID(), 1);
        const slowRetry = Promise.withResolvers<void>();
        const letGo = Promise.withResolvers<void>();
        let slowTries = 0;
        let latchedWhileInFlight: boolean | undefined;
        serve.postCommit = async (partition) => {
          if (partition.equals(slow.partition) && ++slowTries === 2) {
            slowRetry.resolve();
            await letGo.promise;
            latchedWhileInFlight = serveUnreachableLatched(serve.baseUrl);
          }
          throw refused();
        };
        const upstream = (sink as ServeCommitSink).upstream;
        const first = assertRejects(
          () => upstream.append(slow),
          ServeUnreachableError,
        );
        await slowRetry.promise;
        expired = true;
        const second = assertRejects(
          () => upstream.append(quick),
          ServeUnreachableError,
        );
        for (let i = 0; i < 20; i++) await Promise.resolve();
        assertEquals(serveUnreachableLatched(serve.baseUrl), false);
        letGo.resolve();
        assertEquals((await first).sent, "never");
        assertEquals((await second).sent, "never");
        assertEquals(latchedWhileInFlight, false);
        assertEquals(slowTries, 2, "a send told to give up tries no more");
        assertEquals(serveUnreachableLatched(serve.baseUrl), true);
        assertEquals(commandMayHaveLanded(), false);
      },
      undefined,
      undefined,
      {
        now: () => at,
        // the hold itself never times out here: only the try in flight ends it
        delay: (ms, signal) => {
          at += ms;
          return expired
            ? new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              })
            )
            : Promise.resolve();
        },
      },
      () => expired ? 400 : 10_000,
    );
  } finally {
    clearServeUnreachableLatches();
  }
});

Deno.test("createServeCommitSink: a send that gives up latches after its hold though another try is still in flight", async () => {
  clearServeUnreachableLatches();
  let expired = false;
  const holds: number[] = [];
  try {
    await withCheckout(
      async ({ serve, sink }) => {
        noteServeAnswered(serve.baseUrl);
        const slow = await commitToModel(crypto.randomUUID(), 1);
        const quick = await commitToModel(crypto.randomUUID(), 1);
        const slowRetry = Promise.withResolvers<void>();
        const letGo = Promise.withResolvers<void>();
        let slowTries = 0;
        serve.postCommit = async (partition) => {
          if (partition.equals(slow.partition) && ++slowTries === 2) {
            slowRetry.resolve();
            await letGo.promise;
          }
          throw new ServeUnreachableError(
            serve.baseUrl,
            "never",
            new Error("tcp connect error"),
          );
        };
        const upstream = (sink as ServeCommitSink).upstream;
        const first = assertRejects(() => upstream.append(slow));
        await slowRetry.promise;
        expired = true;
        await assertRejects(() => upstream.append(quick));
        assertEquals(serveUnreachableLatched(serve.baseUrl), true);
        assertEquals(holds, [300]);
        letGo.resolve();
        await first;
      },
      undefined,
      undefined,
      {
        now: () => 0,
        delay: (ms) => {
          if (expired) holds.push(ms);
          return Promise.resolve();
        },
      },
      () => expired ? 400 : 10_000,
    );
  } finally {
    clearServeUnreachableLatches();
  }
});

Deno.test("createServeCommitSink: a chunk check serve answers starts the 15 s again", async () => {
  const clock = rideOutClock();
  await withRideOut(async ({ serve, cache, sink }) => {
    noteServeAnswered(serve.baseUrl);
    const { commit } = await chunkedCommit(cache, 2);
    for (let i = 0; i < 20; i++) serve.postFaults.push({ kind: "never" });
    assertEquals(await sink.append(commit), { kind: "appended", seq: 1 });
    assertEquals(clock.waits.length, 20);
  }, clock.rideOut);
});

Deno.test("createServeCommitSink: a waiting send whose wait ends while another holds the latch back gives up without trying again", async () => {
  clearServeUnreachableLatches();
  resetCommandLandedForTesting();
  let expired = false;
  const waiterWake = Promise.withResolvers<void>();
  let waits = 0;
  try {
    await withCheckout(
      async ({ serve, sink }) => {
        noteServeAnswered(serve.baseUrl);
        const waiter = await commitToModel(crypto.randomUUID(), 1);
        const slow = await commitToModel(crypto.randomUUID(), 1);
        const quick = await commitToModel(crypto.randomUUID(), 1);
        const slowRetry = Promise.withResolvers<void>();
        const letGo = Promise.withResolvers<void>();
        const tries = new Map<string, number>();
        serve.postCommit = async (partition) => {
          const key = partition.toString();
          const count = (tries.get(key) ?? 0) + 1;
          tries.set(key, count);
          if (partition.equals(slow.partition) && count === 2) {
            slowRetry.resolve();
            await letGo.promise;
          }
          throw new ServeUnreachableError(
            serve.baseUrl,
            "never",
            new Error("tcp connect error"),
          );
        };
        const upstream = (sink as ServeCommitSink).upstream;
        const waiting = assertRejects(
          () => upstream.append(waiter),
          ServeUnreachableError,
        );
        await waitFor(() => waits === 1, "the first send to wait");
        const slowSend = assertRejects(() => upstream.append(slow));
        await slowRetry.promise;
        expired = true;
        const quickSend = assertRejects(() => upstream.append(quick));
        await waitFor(() => waits === 3, "the hold to start");
        waiterWake.resolve();
        await waitFor(() => waits === 4, "the woken send to give up");
        assertEquals(tries.get(waiter.partition.toString()), 1);
        letGo.resolve();
        assertEquals((await waiting).sent, "never");
        await Promise.all([slowSend, quickSend]);
      },
      undefined,
      undefined,
      {
        now: () => 0,
        delay: (_ms, signal) => {
          waits++;
          if (waits === 1) return waiterWake.promise;
          if (!expired) return Promise.resolve();
          return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            })
          );
        },
      },
      () => expired ? 400 : 10_000,
    );
  } finally {
    clearServeUnreachableLatches();
  }
});
