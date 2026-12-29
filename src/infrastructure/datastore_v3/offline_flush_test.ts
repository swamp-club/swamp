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
import { ModelChanges } from "../../domain/datastore_v3/repository_changes.ts";
import { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import { Commit } from "../../domain/datastore_v3/commit.ts";
import { createIntent } from "../../domain/datastore_v3/intent.ts";
import { putOp } from "../../domain/datastore_v3/op.ts";
import {
  type PartitionKey,
  partitionOf,
} from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  COMPACTED_TXN_RETENTION_MS,
  type OutboxEntry,
  type OutboxEntryState,
} from "../../domain/datastore_v3/commit_outbox.ts";
import type { DataMetadata } from "../../domain/data/data_metadata.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import { Partition } from "../../domain/datastore_v3/partition.ts";
import {
  encodeMetadata,
  fixtureChanges,
  fixtureCommit,
  FixtureHistory,
  metadata,
  MODEL_TYPE,
  modelPartition,
  saveOps,
  toOps,
} from "../../domain/datastore_v3/offline_rebase_test_helpers.ts";
import {
  EMPTY_REBASE_CARRY,
  mergeRebaseCarry,
  type OfflineRebaseCarry,
} from "../../domain/datastore_v3/offline_rebase.ts";
import type { Op } from "../../domain/datastore_v3/op.ts";
import { CommitNotTriedError } from "./commit_log_unit_of_work.ts";
import { configure, type LogRecord } from "@logtape/logtape";
import { initializeLogging } from "../logging/logger.ts";
import { runPartition, runPut } from "./commit_log_test_helpers.ts";
import {
  flushOfflineEntries,
  latestAtEndOf,
  type OfflineFlushPort,
} from "./offline_flush.ts";
import {
  ChunkNotCachedError,
  ServeAuthFailedError,
  ServeCommitMayLandError,
  ServeCommitRefusedError,
  ServePartitionUnreadableError,
  ServeTxnIdReusedError,
  ServeUnreachableError,
  ServeUpstreamError,
} from "./serve_upstream_errors.ts";
import {
  resetServeOfflineForTesting,
  type ServeOfflineNotice,
  setServeOfflineNoticeWriter,
} from "./serve_offline.ts";

await initializeLogging({});

const WRITER = { host: "host-b", pid: 7, instance: "cli-flush" };

type Answer = "land" | Error;

const UNREADABLE = new ServePartitionUnreadableError(
  "not_found",
  "model--a--b",
  "No such partition",
);

class FakePort implements OfflineFlushPort {
  readonly history = new FixtureHistory();
  readonly commits: Commit[] = [];
  readonly sends: string[] = [];
  readonly marks: string[] = [];
  readonly markCodes: string[] = [];
  readonly settled: string[] = [];
  readonly quarantinedEntries: string[] = [];
  readonly sentMaybe: string[] = [];
  answers: Answer[] = [];
  readonly compactedFiles = new Map<
    string,
    { readonly metadata: DataMetadata; readonly raw?: Uint8Array }
  >();
  compactedSeq = 0;
  held: string | undefined;
  readonly ownTxnIds = new Set<string>();
  readonly retired: string[] = [];
  serveCommit: Commit | Error | { compactedThrough: number } | undefined;
  serveCommitOf(): Promise<
    Commit | { compactedThrough: number } | undefined
  > {
    return this.serveCommit instanceof Error
      ? Promise.reject(this.serveCommit)
      : Promise.resolve(this.serveCommit);
  }

  retireQueued(
    queued: Commit,
    renumbered: readonly { name: string; from: number; to?: number }[],
  ): void {
    for (const { name, from, to } of renumbered) {
      this.retired.push(`${queued.txnId} ${name} ${from}->${to ?? "?"}`);
    }
  }

  heldLease(): string | undefined {
    return this.held;
  }

  unreadable = false;
  catchUpPartition(): Promise<void> {
    return this.unreadable ? Promise.reject(UNREADABLE) : Promise.resolve();
  }
  partitionState(_namespace: string, key: PartitionKey): Promise<Partition> {
    const partition = this.history.partition;
    if (key.toString() !== partition.key.toString()) {
      return Promise.resolve(Partition.empty(key));
    }
    return Promise.resolve(
      Partition.restore(partition.key, partition.snapshot(), () => false),
    );
  }
  partitionCommits(): Promise<readonly Commit[]> {
    return Promise.resolve(this.commits);
  }
  head: OfflineFlushPort["head"] = () =>
    Promise.resolve(this.history.partition.seq);
  readonly sentSeqs: number[] = [];
  send(commit: Commit, leaseId: string | undefined): Promise<unknown> {
    this.sentSeqs.push(commit.seq);
    this.sends.push(`${commit.txnId} lease=${leaseId ?? "none"}`);
    const answer = this.answers.shift() ?? "land";
    if (answer instanceof Error) return Promise.reject(answer);
    this.land(commit);
    return Promise.resolve();
  }
  encodeMetadata = encodeMetadata;
  readContent?: (blob: BlobRef) => Promise<Uint8Array>;
  storeChunks(): never {
    throw new Error("the fixtures inline everything");
  }
  mark(
    keys: readonly { txnId: string }[],
    state: OutboxEntryState,
    _reason?: string,
    code?: string,
  ): Promise<void> {
    for (const key of keys) {
      this.marks.push(`${key.txnId} ${state}`);
      if (code !== undefined) this.markCodes.push(`${key.txnId} ${code}`);
    }
    return Promise.resolve();
  }
  settle(keys: readonly { txnId: string }[]): Promise<void> {
    for (const key of keys) this.settled.push(key.txnId);
    return Promise.resolve();
  }
  carry: OfflineRebaseCarry = EMPTY_REBASE_CARRY;
  recordOwnLanded(
    key: { txnId: string },
    _at: number,
    carry?: OfflineRebaseCarry,
  ): Promise<void> {
    this.ownTxnIds.add(key.txnId);
    if (carry !== undefined) this.carry = mergeRebaseCarry(this.carry, carry);
    return Promise.resolve();
  }
  landedCarry(): Promise<OfflineRebaseCarry> {
    return Promise.resolve(this.carry);
  }
  ownLanded(): Promise<ReadonlySet<string>> {
    return Promise.resolve(new Set(this.ownTxnIds));
  }
  readonly reasons: string[] = [];
  quarantined(entry: OutboxEntry, reason: string): Promise<void> {
    this.quarantinedEntries.push(entry.commit.txnId);
    this.reasons.push(reason);
    return Promise.resolve();
  }
  readonly cleared: string[] = [];
  neverRan = false;
  provenNeverRan(): boolean {
    return this.neverRan;
  }
  clearSentMaybe(key: { txnId: string }): Promise<void> {
    this.cleared.push(key.txnId);
    return Promise.resolve();
  }
  markSentMaybe(key: { txnId: string }, at: number): Promise<void> {
    this.sentMaybe.push(`${key.txnId} ${new Date(at).toISOString()}`);
    return Promise.resolve();
  }
  compactedThrough(): Promise<number> {
    return Promise.resolve(this.compactedSeq);
  }
  compactedVersion(
    _namespace: string,
    _partition: unknown,
    name: string,
    version: number,
  ) {
    return Promise.resolve(this.compactedFiles.get(`${name}@${version}`));
  }

  land(commit: Commit): void {
    this.history.append(commit);
    this.commits.push(commit);
  }
}

async function offlineEntry(
  sequence: number,
  txnId: string,
  version: number,
  options: {
    readonly leaseId?: string;
    readonly baseSeq?: number;
    readonly sentMaybeAt?: number;
    readonly executedAt?: string;
  } = {},
): Promise<OutboxEntry> {
  return {
    sequence,
    createdAt: 0,
    unitId: `unit-${sequence}`,
    base: { seq: options.baseSeq ?? 0, txnId: undefined },
    state: "offline",
    commit: fixtureCommit({
      seq: (options.baseSeq ?? 0) + 1,
      txnId,
      ops: await saveOps({ name: "out", version }),
      executedAt: options.executedAt ?? "2026-10-30T09:00:00.000Z",
    }),
    ...(options.leaseId !== undefined
      ? { lease: { leaseId: options.leaseId, fence: 3 } }
      : {}),
    ...(options.sentMaybeAt !== undefined
      ? { sentMaybeAt: options.sentMaybeAt }
      : {}),
  };
}

const NOW = Date.parse("2026-10-30T12:00:00.000Z");

function flush(
  port: FakePort,
  entries: readonly OutboxEntry[],
  signal?: AbortSignal,
) {
  return flushOfflineEntries(port, entries, {
    writer: WRITER,
    fence: 1,
    clock: () => new Date("2026-10-30T12:00:00.000Z"),
    ...(signal === undefined ? {} : { signal }),
  });
}

Deno.test("flushOfflineEntries: lands entries in order, renumbered past a version that landed meanwhile, and settles them", async () => {
  const port = new FakePort();
  port.land(fixtureCommit({
    seq: 1,
    txnId: "theirs",
    ops: await saveOps({ name: "out", version: 1 }),
  }));
  const report = await flush(port, [
    await offlineEntry(1, "mine-1", 1),
    await offlineEntry(2, "mine-2", 2),
  ]);
  assertEquals(report.landed, 2);
  assertEquals(port.settled, ["mine-1", "mine-2"]);
  assertEquals(port.history.partition.versions("out"), [1, 3, 4]);
  assertEquals(
    report.renumbered.map((version) => [version.from, version.to]),
    [[1, 3], [2, 4]],
  );
  assertEquals(
    new Set(report.renumbered.map((version) => version.behavior)).size,
    1,
  );
  assert(report.renumbered[0].behavior.includes("/"));
});

Deno.test("latestAtEndOf: keeps each behavior's outcome for a name two behaviors share, the later entry's for one behavior", () => {
  const atEnd = latestAtEndOf([
    { behavior: "@e2e/note/a", name: "note", kind: "rebased", version: 2 },
    {
      behavior: "@e2e/note/b",
      name: "note",
      kind: "restated",
      version: 7,
      restates: 5,
    },
    { behavior: "@e2e/note/a", name: "note", kind: "rebased", version: 3 },
  ]);
  assertEquals(atEnd.length, 2);
  assertEquals(
    atEnd.map((outcome) => [outcome.behavior, outcome.version]),
    [["@e2e/note/a", 3], ["@e2e/note/b", 7]],
  );
});

Deno.test("flushOfflineEntries: an entry whose lease ended is sent again under none; one another holder's lease covers waits, with its partition's later entries", async () => {
  const port = new FakePort();
  port.answers = [
    new CommitRejectedError("lease-lost", "the lease ended"),
    "land",
    new CommitRejectedError("lease-lost", "the lease ended"),
    new CommitRejectedError("lease-lost", "another holder's lease"),
  ];
  const report = await flush(port, [
    await offlineEntry(1, "a", 1, { leaseId: "l-1" }),
    await offlineEntry(2, "b", 2, { leaseId: "l-1" }),
    await offlineEntry(3, "c", 3, { leaseId: "l-1" }),
  ]);
  assertEquals(port.sends, [
    "a lease=l-1",
    "a lease=none",
    "b lease=l-1",
    "b lease=none",
  ]);
  assertEquals(report.landed, 1);
  assertEquals(report.waiting, 2);
  assertEquals(port.settled, ["a"]);
  assertEquals(port.marks, []);
});

Deno.test("flushOfflineEntries: a missing grant quarantines an entry, a refused content rejects it, and both are kept", async () => {
  const port = new FakePort();
  port.answers = [
    new ServeCommitRefusedError("forbidden", "forbidden", 0, "no grant"),
    new ServeCommitRefusedError(
      "forbidden",
      "content-refused",
      0,
      "content refused",
    ),
  ];
  const report = await flush(port, [
    await offlineEntry(1, "q", 1),
    await offlineEntry(2, "r", 1, {}),
  ]);
  assertEquals(report.quarantined, 1);
  assertEquals(port.marks, ["q quarantined"]);
  assertEquals(port.quarantinedEntries, ["q"]);
  assertEquals(port.settled, []);
});

Deno.test("flushOfflineEntries: a refusal other than a lease's rejects the entry, kept with its reason", async () => {
  const port = new FakePort();
  port.answers = [
    new ServeCommitRefusedError(
      "forbidden",
      "content-refused",
      0,
      "content refused",
    ),
  ];
  const report = await flush(port, [await offlineEntry(1, "r", 1)]);
  assertEquals(report.rejected, 1);
  assertEquals(port.marks, ["r rejected"]);
});

Deno.test("flushOfflineEntries: serve unreachable again stops the flush, leaving every entry queued", async () => {
  const port = new FakePort();
  port.answers = [
    "land",
    new ServeUnreachableError("https://serve.test", "never", new Error("x")),
  ];
  const report = await flush(port, [
    await offlineEntry(1, "a", 1),
    await offlineEntry(2, "b", 2),
    await offlineEntry(3, "c", 3),
  ]);
  assertEquals(report.landed, 1);
  assertEquals(report.waiting, 2);
  assertEquals(port.settled, ["a"]);
  assertEquals(port.marks, []);
});

Deno.test("flushOfflineEntries: a send that may have reached serve records when, and stops the flush", async () => {
  const port = new FakePort();
  port.answers = [
    new ServeUnreachableError("https://serve.test", "maybe", new Error("x")),
  ];
  const report = await flush(port, [await offlineEntry(1, "a", 1)]);
  assertEquals(report.waiting, 1);
  assertEquals(port.sentMaybe, ["a 2026-10-30T12:00:00.000Z"]);
  assertEquals(port.marks, []);

  const mayLand = new FakePort();
  mayLand.answers = [new ServeCommitMayLandError(4, undefined, "timeout")];
  await flush(mayLand, [await offlineEntry(1, "b", 1)]);
  assertEquals(mayLand.sentMaybe, ["b 2026-10-30T12:00:00.000Z"]);

  const never = new FakePort();
  never.answers = [
    new ServeUnreachableError("https://serve.test", "never", new Error("x")),
  ];
  await flush(never, [await offlineEntry(1, "c", 1)]);
  assertEquals(never.sentMaybe, []);
});

Deno.test("flushOfflineEntries: an entry sent without an answer longer ago than serve keeps txnIds, past a compaction of its base, is rejected as a possible duplicate, never sent again", async () => {
  const port = new FakePort();
  port.compactedSeq = 1;
  const report = await flush(port, [
    await offlineEntry(1, "old", 1, {
      sentMaybeAt: NOW - COMPACTED_TXN_RETENTION_MS - 1,
    }),
  ]);
  assertEquals(report.rejected, 1);
  assertEquals(port.sends, []);
  assertEquals(port.marks, ["old rejected"]);

  const recent = new FakePort();
  const sent = await flush(recent, [
    await offlineEntry(1, "recent", 1, {
      sentMaybeAt: NOW - COMPACTED_TXN_RETENTION_MS + 60_000,
    }),
  ]);
  assertEquals(sent.landed, 1);
});

Deno.test("flushOfflineEntries: an entry's own failure rejects it and the flush goes on; serve refusing the caller still fails the command", async () => {
  const port = new FakePort();
  port.answers = [new ChunkNotCachedError("abc", "model--a--b")];
  const report = await flush(port, [
    await offlineEntry(1, "broken", 1),
    await offlineEntry(2, "after", 2),
  ]);
  assertEquals(report.rejected, 1);
  assertEquals(report.waiting, 1);
  assertEquals(port.marks, ["broken rejected"]);

  const auth = new FakePort();
  auth.answers = [new ServeAuthFailedError("https://serve.test", "expired")];
  await assertRejects(
    () => flush(auth, [offlineEntrySync]),
    ServeAuthFailedError,
  );
  assertEquals(auth.marks, []);
});

const offlineEntrySync = await offlineEntry(1, "auth", 1);

Deno.test("flushOfflineEntries: a latest whose commit was compacted is judged by its createdAt from the checkout's files", async () => {
  const latestOps = await saveOps({
    name: "out",
    version: 1,
    createdAt: "2026-10-30T09:02:00.000Z",
  });
  const compacted = fixtureCommit({ seq: 1, txnId: "theirs", ops: latestOps });
  const metadataOf = () => {
    const op = compacted.ops.find((op) => op.kind === "data-version");
    assert(op !== undefined && op.kind === "data-version");
    return op.metadata;
  };

  const withFiles = new FakePort();
  withFiles.history.append(compacted);
  withFiles.compactedSeq = 1;
  withFiles.compactedFiles.set("out@1", {
    metadata: metadataOf(),
    raw: new TextEncoder().encode("out@1"),
  });
  const kept = await flush(withFiles, [await offlineEntry(1, "mine", 1)]);
  assertEquals(kept.latest.map((outcome) => outcome.kind), ["restated"]);

  const seen = new FakePort();
  seen.history.append(compacted);
  seen.compactedSeq = 1;
  seen.compactedFiles.set("out@1", { metadata: metadataOf() });
  const took = await flush(seen, [
    await offlineEntry(1, "mine", 1, { baseSeq: 1 }),
  ]);
  assertEquals(took.latest.map((outcome) => outcome.kind), ["rebased"]);
});

Deno.test("flushOfflineEntries: in json mode, says what the flush did as one notice", async () => {
  const notices: ServeOfflineNotice[] = [];
  setServeOfflineNoticeWriter((notice) => notices.push(notice));
  try {
    const port = new FakePort();
    port.answers = ["land", new ChunkNotCachedError("abc", "model--a--b")];
    await flush(port, [
      await offlineEntry(1, "a", 1),
      await offlineEntry(2, "b", 2),
    ]);
    assertEquals(notices.length, 1);
    const [notice] = notices;
    assertEquals(notice.notice, "datastore_offline_flush");
    if (notice.notice === "datastore_offline_flush") {
      assertEquals([notice.landed, notice.rejected], [1, 1]);
    }
  } finally {
    setServeOfflineNoticeWriter(undefined);
    resetServeOfflineForTesting();
  }
});

Deno.test("flushOfflineEntries: a local failure that may pass stops the flush and leaves the entry queued, never rejected", async () => {
  for (
    const failure of [
      new Deno.errors.PermissionDenied("permission denied"),
      new Error("No space left on device (os error 28)"),
      Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_IOERR" }),
    ]
  ) {
    const port = new FakePort();
    port.answers = [failure];
    const report = await flush(port, [
      await offlineEntry(1, "a", 1),
      await offlineEntry(2, "b", 2),
    ]);
    assertEquals(report.rejected, 0, failure.message);
    assertEquals(report.waiting, 2, failure.message);
    assertEquals(port.marks, [], failure.message);
    assertEquals(port.settled, [], failure.message);
  }
});

Deno.test("flushOfflineEntries: serve withholding the current latest's content sends the entry again without the restatement, so the rebased version becomes latest, and says so", async () => {
  const port = new FakePort();
  port.land(fixtureCommit({
    seq: 1,
    txnId: "theirs",
    at: "2026-10-30T10:00:00.000Z",
    ops: await saveOps({
      name: "out",
      version: 1,
      createdAt: "2026-10-30T10:00:00.000Z",
    }),
  }));
  port.answers = [
    new ServeUpstreamError(
      403,
      "chunk_not_provided",
      "The commit names chunk abc, which it neither carries nor may read",
    ),
    "land",
  ];
  const report = await flush(port, [await offlineEntry(1, "mine", 1)]);
  assertEquals(port.sends, ["mine lease=none", "mine lease=none"]);
  assertEquals(report.landed, 1);
  assertEquals(report.rejected, 0);
  assertEquals(port.settled, ["mine"]);
  assertEquals(report.latest.map((outcome) => outcome.kind), ["rebased"]);
  const [outcome] = report.latest;
  assert(outcome.kind === "rebased");
  assertEquals(outcome.restateSkipped, "content-not-provided");
  assertEquals(port.history.partition.latest("out"), 2);
});

Deno.test("flushOfflineEntries: chunk_not_provided for an entry that restates nothing rejects it, kept, and the flush goes on", async () => {
  const port = new FakePort();
  port.answers = [
    new ServeUpstreamError(403, "chunk_not_provided", "chunk abc"),
  ];
  const report = await flush(port, [await offlineEntry(1, "mine", 1)]);
  assertEquals(report.rejected, 1);
  assertEquals(port.marks, ["mine rejected"]);
});

function latestContent(port: FakePort): string | undefined {
  const version = port.history.partition.latest("out");
  if (version === undefined) return undefined;
  for (const commit of [...port.commits].reverse()) {
    for (const op of commit.ops) {
      if (
        op.kind === "data-version" && op.metadata.name === "out" &&
        op.metadata.version === version
      ) {
        const restates = op.metadata.tags["_swamp.restates"];
        return restates === undefined ? commit.txnId : `restates ${restates}`;
      }
    }
  }
  return undefined;
}

Deno.test("flushOfflineEntries: several offline entries observed before a version that landed meanwhile all leave it latest: each is judged against the restatement the one before landed", async () => {
  const port = new FakePort();
  port.land(fixtureCommit({
    seq: 1,
    txnId: "bob-1",
    at: "2026-10-30T10:00:00.000Z",
    ops: await saveOps({
      name: "out",
      version: 1,
      createdAt: "2026-10-30T10:00:00.000Z",
    }),
  }));
  const report = await flush(port, [
    await offlineEntry(1, "offline-1", 1, {
      executedAt: "2026-10-30T09:57:00.000Z",
    }),
    await offlineEntry(2, "offline-2", 2, {
      executedAt: "2026-10-30T09:58:00.000Z",
    }),
    await offlineEntry(3, "offline-3", 3, {
      executedAt: "2026-10-30T09:58:30.000Z",
    }),
  ]);
  assertEquals(report.landed, 3);
  assertEquals(
    report.latest.map((outcome) => outcome.kind),
    ["restated", "restated", "restated"],
  );
  assertEquals(latestContent(port), "restates 1");
  assertEquals(report.latestAtEnd.length, 1);
  const [atEnd] = report.latestAtEnd;
  assert(atEnd.kind === "restated");
  assertEquals(atEnd.version, port.history.partition.latest("out"));
  assertEquals(atEnd.restates, 1);
});

Deno.test("flushOfflineEntries: a flush judges the checkout's own offline versions an earlier, cut-off flush landed as seen, so a later offline write takes latest", async () => {
  const port = new FakePort();
  const first = await flush(port, [
    await offlineEntry(1, "offline-1", 1, {
      executedAt: "2026-10-30T09:00:00.000Z",
    }),
  ]);
  assertEquals(first.latest.map((outcome) => outcome.kind), ["rebased"]);
  const second = await flush(port, [
    await offlineEntry(2, "offline-2", 2, {
      executedAt: "2026-10-30T09:02:00.000Z",
    }),
  ]);
  assertEquals(second.latest.map((outcome) => outcome.kind), ["rebased"]);
  assertEquals(latestContent(port), "offline-2");
});

function entryOf(
  sequence: number,
  txnId: string,
  ops: readonly Op[],
): OutboxEntry {
  return {
    sequence,
    createdAt: 0,
    unitId: `unit-${sequence}`,
    base: { seq: 0, txnId: undefined },
    state: "offline",
    commit: fixtureCommit({
      seq: 1,
      txnId,
      ops,
      executedAt: "2026-10-30T09:00:00.000Z",
    }),
  };
}

function rawDigest(port: FakePort, version: number): string | undefined {
  return port.history.partition.record(
    fixtureChanges().dataKey("out", version, "raw"),
  )?.sha256;
}

async function theirsAtThree(port: FakePort): Promise<string> {
  port.land(fixtureCommit({
    seq: 1,
    txnId: "theirs-3",
    ops: await saveOps({ name: "out", version: 3, text: "theirs" }),
  }));
  const digest = rawDigest(port, 3);
  assert(digest !== undefined);
  return digest;
}

for (
  const removal of [
    { why: "data.delete", what: "an offline delete" },
    { why: "data.gc", what: "an offline garbage collection" },
  ] as const
) {
  Deno.test(`flushOfflineEntries: ${removal.what} of a version an earlier offline entry wrote removes that version as it landed, never another writer's that took its number`, async () => {
    const port = new FakePort();
    const theirs = await theirsAtThree(port);
    const report = await flush(port, [
      entryOf(1, "offline-save-3", await saveOps({ name: "out", version: 3 })),
      entryOf(
        2,
        "offline-remove-3",
        await toOps(fixtureChanges().removeVersion(removal.why, "out", 3)),
      ),
    ]);
    assertEquals(report.landed, 2);
    assertEquals(report.rejected, 0);
    assertEquals(port.history.partition.versions("out"), [3]);
    assertEquals(rawDigest(port, 3), theirs);
  });
}

Deno.test("flushOfflineEntries: an offline append to a version an earlier offline entry wrote lands, following its rewritten metadata", async () => {
  const port = new FakePort();
  const saved = await saveOps({ name: "out", version: 3 });
  const savedMetadata = saved.find((op) =>
    op.kind === "put" && op.key.toString().endsWith("/metadata.yaml")
  );
  assert(savedMetadata !== undefined && savedMetadata.kind === "put");
  const appendMeta = metadata("out", 3);
  const appended = await toOps(
    fixtureChanges().writeVersion({ kind: "data.append" }, {
      name: "out",
      version: 3,
      metadata: appendMeta,
      metadataBytes: encodeMetadata(appendMeta),
      metadataExpect: { sha256: savedMetadata.sha256 },
      raw: new TextEncoder().encode("more"),
    }),
  );
  const report = await flush(port, [
    entryOf(1, "offline-save-3", saved),
    entryOf(2, "offline-append-3", appended),
  ]);
  assertEquals(report.rejected, 0);
  assertEquals(report.landed, 2);
  assertEquals(port.settled, ["offline-save-3", "offline-append-3"]);
});

Deno.test("flushOfflineEntries: a flush cut off between two offline entries remaps the second next time, from what the first left", async () => {
  const port = new FakePort();
  const theirs = await theirsAtThree(port);
  const save = entryOf(
    1,
    "offline-save-3",
    await saveOps({ name: "out", version: 3 }),
  );
  const remove = entryOf(
    2,
    "offline-remove-3",
    await toOps(fixtureChanges().removeVersion("data.delete", "out", 3)),
  );
  port.answers = [
    "land",
    new ServeUnreachableError("https://serve.test", "never", new Error("x")),
  ];
  const first = await flush(port, [save, remove]);
  assertEquals(first.landed, 1);
  assertEquals(first.waiting, 1);
  const second = await flush(port, [remove]);
  assertEquals(second.landed, 1);
  assertEquals(port.history.partition.versions("out"), [3]);
  assertEquals(rawDigest(port, 3), theirs);
});

Deno.test("flushOfflineEntries: with no other writer meanwhile, queued versions keep their numbers", async () => {
  const port = new FakePort();
  const report = await flush(port, [
    await offlineEntry(1, "mine-1", 1),
    await offlineEntry(2, "mine-2", 2),
  ]);
  assertEquals(port.history.partition.versions("out"), [1, 2]);
  assertEquals(
    report.renumbered.map((version) => [version.from, version.to]),
    [[1, 1], [2, 2]],
  );
});

Deno.test("flushOfflineEntries: a run record refused for its initiator is rejected and kept with its code, never quarantined", async () => {
  const port = new FakePort();
  port.answers = [
    new ServeCommitRefusedError(
      "forbidden",
      "run-initiator-mismatch",
      0,
      "its initiator is not user:m1",
    ),
  ];
  const report = await flush(port, [await offlineEntry(1, "r", 1)]);
  assertEquals(report.rejected, 1);
  assertEquals(report.quarantined, 0);
  assertEquals(port.marks, ["r rejected"]);
  assertEquals(port.markCodes, ["r run_initiator_mismatch"]);
  assertEquals(port.quarantinedEntries, []);
});

Deno.test("flushOfflineEntries: a create refused because its name is held is kept with serve's code for it (swamp-club#6615)", async () => {
  const port = new FakePort();
  port.answers = [
    new ServeCommitRefusedError(
      "forbidden",
      "key-owned-elsewhere",
      0,
      "Op 0's key a belongs to another aggregate",
    ),
  ];
  await flush(port, [await offlineEntry(1, "r", 1)]);
  assertEquals(port.markCodes, ["r key-owned-elsewhere"]);
});

/** a copy that lags serve: its partition state holds none of serve's commits */
class LaggingPort extends FakePort {
  override partitionState(): Promise<Partition> {
    return Promise.resolve(Partition.empty(this.history.partition.key));
  }
  override partitionCommits(): Promise<readonly Commit[]> {
    return Promise.resolve([]);
  }
}

Deno.test("flushOfflineEntries: serve refusing a version as live, rebased on a copy behind serve's head, resends it renumbered past that version, never rejected", async () => {
  const port = new LaggingPort();
  port.land(fixtureCommit({
    seq: 1,
    txnId: "theirs",
    ops: await saveOps({ name: "out", version: 1 }),
  }));
  const report = await flush(port, [await offlineEntry(1, "mine", 1)]);
  assertEquals(report.rejected, 0);
  assertEquals(report.landed, 1);
  assertEquals(port.marks, []);
  assertEquals(port.sends.length, 2);
  assertEquals(port.history.partition.versions("out"), [1, 2]);
  assertEquals(
    report.renumbered.map((version) => [version.from, version.to]),
    [[1, 2]],
  );
});

Deno.test("flushOfflineEntries: a version serve keeps refusing as live or reused leaves the entry waiting, kept offline, never rejected", async () => {
  for (const reason of ["version-live", "version-reused"] as const) {
    const port = new FakePort();
    port.answers = Array.from(
      { length: 20 },
      () => new CommitRejectedError(reason, `refused ${reason}`),
    );
    const report = await flush(port, [
      await offlineEntry(1, "stuck", 1),
      await offlineEntry(2, "after", 2),
    ]);
    assertEquals([report.rejected, report.waiting], [0, 2]);
    assertEquals(port.marks, []);
    assertEquals(port.settled, []);
  }
});

Deno.test("flushOfflineEntries: each write a flush rejects is named in the notice and warned on its own, with its version, txnId, reason and what to do", async () => {
  const notices: ServeOfflineNotice[] = [];
  const captured: LogRecord[] = [];
  setServeOfflineNoticeWriter((notice) => notices.push(notice));
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["datastore", "v3", "offline"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const port = new FakePort();
    port.answers = [new CommitRejectedError("expect-failed", "it changed")];
    const entry = await offlineEntry(1, "refused", 4);
    const report = await flush(port, [entry]);
    const [notice] = notices;
    assert(notice.notice === "datastore_offline_flush");
    assertEquals(notice.rejected, 1);
    assertEquals(notice.rejectedWrites, report.rejectedWrites);
    assertEquals(report.rejectedWrites.length, 1);
    const [write] = report.rejectedWrites;
    assertEquals(
      [write.name, write.version, write.txnId, write.reason, write.code],
      ["out", 4, "refused", "it changed", "expect-failed"],
    );
    assertEquals(write.retryable, false);
    assert(write.behavior.includes("/"));
    assert(write.next.length > 0);
    assertEquals(port.markCodes, ["refused expect-failed"]);
    const warnings = captured.map((record) =>
      record.message.map((part) => String(part)).join("")
    );
    assertEquals(warnings.length, 1);
    for (const part of ["out", "version", "4", "refused", "it changed"]) {
      assert(warnings[0].includes(part), warnings[0]);
    }
  } finally {
    setServeOfflineNoticeWriter(undefined);
    resetServeOfflineForTesting();
    await initializeLogging({ _reset: true });
  }
});

/** takes batches as serve does: in order, stopping at the first refusal */
function batching<T extends FakePort>(
  port: T,
  options: { readonly cutOff?: boolean; readonly unavailable?: boolean } = {},
): T & {
  readonly batches: number[];
  readonly reads: { histories: number };
  sendBatch: NonNullable<OfflineFlushPort["sendBatch"]>;
} {
  const batches: number[] = [];
  const reads = { histories: 0 };
  const partitionCommits = port.partitionCommits.bind(port);
  return Object.assign(port, {
    batches,
    reads,
    partitionCommits() {
      reads.histories++;
      return partitionCommits();
    },
    async sendBatch(
      sends: readonly {
        readonly commit: Commit;
        readonly leaseId: string | undefined;
      }[],
    ): Promise<readonly PromiseSettledResult<unknown>[] | undefined> {
      if (options.unavailable === true) return undefined;
      batches.push(sends.length);
      const results: PromiseSettledResult<unknown>[] = [];
      let refused = false;
      for (const { commit, leaseId } of sends) {
        if (refused) {
          results.push({
            status: "rejected",
            reason: new CommitNotTriedError(commit.partition.toString()),
          });
          continue;
        }
        try {
          await port.send(commit, leaseId);
          results.push(
            options.cutOff === true
              ? {
                status: "rejected",
                reason: new ServeCommitMayLandError(0, undefined, "cut off"),
              }
              : { status: "fulfilled", value: undefined },
          );
        } catch (error) {
          refused = true;
          results.push({ status: "rejected", reason: error });
        }
      }
      return results;
    },
  }) as unknown as T & {
    readonly batches: number[];
    readonly reads: { histories: number };
    sendBatch: NonNullable<OfflineFlushPort["sendBatch"]>;
  };
}

async function threeQueued(): Promise<OutboxEntry[]> {
  return [
    await offlineEntry(1, "q1", 1),
    await offlineEntry(2, "q2", 2),
    await offlineEntry(3, "q3", 3),
  ];
}

Deno.test("flushOfflineEntries: entries of one partition go as one batch, read its history once, and land as they would alone", async () => {
  const theirs = async () =>
    fixtureCommit({
      seq: 1,
      txnId: "theirs",
      ops: await saveOps({ name: "out", version: 1 }),
    });
  const alone = new FakePort();
  alone.land(await theirs());
  const aloneReport = await flush(alone, await threeQueued());

  const port = batching(new FakePort());
  port.land(await theirs());
  const report = await flush(port, await threeQueued());

  assertEquals(port.batches, [3]);
  assertEquals(port.reads.histories, 1);
  assertEquals(report.landed, 3);
  assertEquals(port.settled, ["q1", "q2", "q3"]);
  assertEquals(
    port.history.partition.versions("out"),
    alone.history.partition.versions("out"),
  );
  assertEquals(report.renumbered, aloneReport.renumbered);
  assertEquals(report.latest, aloneReport.latest);
  assertEquals(
    port.commits.map((commit) => [commit.txnId, commit.seq, commit.ops]),
    alone.commits.map((commit) => [commit.txnId, commit.seq, commit.ops]),
  );
});

Deno.test("flushOfflineEntries: an entry a batch has refused is sent again alone, renumbered past what serve holds, never rejected", async () => {
  const port = batching(new LaggingPort());
  port.land(fixtureCommit({
    seq: 1,
    txnId: "theirs",
    ops: await saveOps({ name: "out", version: 1 }),
  }));
  const report = await flush(port, await threeQueued());
  assertEquals([report.rejected, report.waiting, report.landed], [0, 0, 3]);
  assertEquals(port.marks, []);
  assertEquals(port.history.partition.versions("out").length, 4);
});

Deno.test("flushOfflineEntries: a batch cut off marks every entry it carried as sent without an answer", async () => {
  const port = batching(new FakePort(), { cutOff: true });
  const report = await flush(port, await threeQueued());
  assertEquals(port.batches, [3]);
  assertEquals(report.landed, 0);
  assertEquals(report.waiting, 3);
  assertEquals(port.settled, []);
  assertEquals(
    port.sentMaybe.map((line) => line.split(" ")[0]),
    ["q1", "q2", "q3"],
  );
});

Deno.test("flushOfflineEntries: without serve's batches every entry is sent alone", async () => {
  const port = batching(new FakePort(), { unavailable: true });
  const report = await flush(port, await threeQueued());
  assertEquals(report.landed, 3);
  assertEquals(port.sends.length, 3);
  assertEquals(port.batches, []);
});

Deno.test("flushOfflineEntries: a block built on a stale head is refused, its entry sent again alone, and every entry lands as it would unbatched", async () => {
  const alone = new FakePort();
  await flush(alone, await threeQueued());

  const port = batching(new FakePort());
  // the block reads a head one behind serve's, so its first entry's seq is wrong
  let stale = true;
  const head = port.head.bind(port);
  port.head = async (...args) => {
    const seq = await head(...args);
    if (!stale) return seq;
    stale = false;
    port.land(fixtureCommit({
      seq: seq + 1,
      txnId: "raced",
      ops: await saveOps({ name: "other", version: 1 }),
    }));
    return seq;
  };
  const report = await flush(port, await threeQueued());

  assertEquals(report.landed, 3);
  assertEquals(report.rejected, 0);
  assertEquals(port.batches[0], 3);
  assertEquals(
    port.sends.filter((send) => send.startsWith("q1 ")).length,
    2,
  );
  const ours = (commits: readonly Commit[]) =>
    commits.filter((commit) => commit.txnId !== "raced").map((commit) => [
      commit.txnId,
      commit.ops,
    ]);
  assertEquals(ours(port.commits), ours(alone.commits));
});

Deno.test("flushOfflineEntries: an entry of a batch that landed after one cut off is settled as landed, and the cut-off one is marked", async () => {
  const port = batching(new FakePort());
  const sendBatch = port.sendBatch.bind(port);
  port.sendBatch = async (sends) => {
    const results = [...(await sendBatch(sends))!];
    results[0] = {
      status: "rejected",
      reason: new ServeUnreachableError(
        "https://serve.test",
        "maybe",
        new Error("connection lost"),
      ),
    };
    return results;
  };
  const report = await flush(port, [
    await offlineEntry(1, "q1", 1),
    await offlineEntry(2, "q2", 2),
  ]);
  assertEquals(port.sentMaybe.map((line) => line.split(" ")[0]), ["q1"]);
  assertEquals(port.settled, ["q2"]);
  assertEquals(report.landed, 1);
});

Deno.test("flushOfflineEntries: a batch reply that tried nothing sends the entries alone, and the flush moves on", async () => {
  const port = batching(new FakePort());
  let batches = 0;
  port.sendBatch = (sends) => {
    // fails the test rather than hanging it if the flush resends the block
    if (++batches > 3) throw new Error("the same block was sent again");
    return Promise.resolve(sends.map(({ commit }) => ({
      status: "rejected" as const,
      reason: new CommitNotTriedError(commit.partition.toString()),
    })));
  };
  const report = await flush(port, await threeQueued());
  assertEquals(report.landed, 3);
  assertEquals(port.settled, ["q1", "q2", "q3"]);
});

Deno.test("flushOfflineEntries: an entry whose lease ended is sent under the lease the checkout holds now before none, and the entries behind it follow", async () => {
  const port = new FakePort();
  port.held = "l-2";
  port.answers = [new CommitRejectedError("lease-lost", "the lease ended")];
  const report = await flush(port, [
    await offlineEntry(1, "a", 1, { leaseId: "l-1" }),
    await offlineEntry(2, "b", 2, { leaseId: "l-2" }),
  ]);
  assertEquals(port.sends, ["a lease=l-1", "a lease=l-2", "b lease=l-2"]);
  assertEquals([report.landed, report.waiting], [2, 0]);
  assertEquals(port.settled, ["a", "b"]);
});

Deno.test("flushOfflineEntries: a held lease serve refused is never named again, and an unleased entry tries the held lease once none is refused", async () => {
  const same = new FakePort();
  same.held = "l-1";
  same.answers = [new CommitRejectedError("lease-lost", "ended")];
  await flush(same, [await offlineEntry(1, "a", 1, { leaseId: "l-1" })]);
  assertEquals(same.sends, ["a lease=l-1", "a lease=none"]);

  const unleased = new FakePort();
  unleased.held = "l-2";
  unleased.answers = [new CommitRejectedError("lease-lost", "a lease covers")];
  const report = await flush(unleased, [await offlineEntry(1, "u", 1)]);
  assertEquals(unleased.sends, ["u lease=none", "u lease=l-2"]);
  assertEquals(report.landed, 1);
});

Deno.test("flushOfflineEntries: an entry refused under every lease waits, named with its reason, the entries behind it too, and the user is warned how to land them", async () => {
  const notices: ServeOfflineNotice[] = [];
  const captured: LogRecord[] = [];
  setServeOfflineNoticeWriter((notice) => notices.push(notice));
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["datastore", "v3", "offline"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const port = new FakePort();
    port.held = "l-2";
    const lost = () => new CommitRejectedError("lease-lost", "another holder");
    port.answers = [lost(), lost(), lost()];
    const report = await flush(port, [
      await offlineEntry(1, "a", 1, { leaseId: "l-1" }),
      await offlineEntry(2, "b", 2, { leaseId: "l-2" }),
    ]);
    assertEquals(port.sends, [
      "a lease=l-1",
      "a lease=l-2",
      "a lease=none",
    ]);
    assertEquals(
      report.waitingWrites.map((write) => [write.txnId, write.reason]),
      [["a", "lease-held-elsewhere"], ["b", "queued-behind"]],
    );
    const [notice] = notices;
    assert(notice.notice === "datastore_offline_flush");
    assertEquals(notice.waitingWrites, report.waitingWrites);
    const warnings = captured.map((record) =>
      record.message.map((part) => String(part)).join("")
    );
    assertEquals(warnings.length, 1);
    for (
      const part of ["2 change(s)", "another holder", "swamp datastore status"]
    ) {
      assert(warnings[0].includes(part), warnings[0]);
    }
  } finally {
    setServeOfflineNoticeWriter(undefined);
    resetServeOfflineForTesting();
    await initializeLogging({ _reset: true });
  }
});

Deno.test("flushOfflineEntries: an entry sent without an answer longer ago than serve keeps txnIds is sent again while serve's log since its base shows it never landed, and settled when it shows it landed", async () => {
  const never = new FakePort();
  const sent = await flush(never, [
    await offlineEntry(1, "never", 1, {
      sentMaybeAt: NOW - COMPACTED_TXN_RETENTION_MS - 1,
    }),
  ]);
  assertEquals([sent.landed, sent.rejected], [1, 0]);
  assertEquals(never.sends, ["never lease=none"]);

  const landed = new FakePort();
  const entry = await offlineEntry(1, "landed", 1, {
    sentMaybeAt: NOW - COMPACTED_TXN_RETENTION_MS - 1,
  });
  landed.land(entry.commit);
  const settled = await flush(landed, [entry]);
  assertEquals([settled.landed, settled.rejected], [1, 0]);
  assertEquals(landed.sends, []);
  assertEquals(landed.settled, ["landed"]);
});

Deno.test("flushOfflineEntries: entries left by an unreachable serve or an unanswered send are named with that reason, and not warned on twice", async () => {
  const port = new FakePort();
  port.answers = [new ServeCommitMayLandError(4, undefined, "timeout")];
  const report = await flush(port, [
    await offlineEntry(1, "a", 1),
    await offlineEntry(2, "b", 2),
  ]);
  assertEquals(
    report.waitingWrites.map((write) => [write.txnId, write.reason]),
    [["a", "outcome-unknown"], ["b", "serve-unreachable"]],
  );
});

Deno.test("flushOfflineEntries: a landed entry hands the checkout what it renumbered, one rejected does not (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.land(fixtureCommit({
    seq: 1,
    txnId: "theirs",
    ops: await saveOps({ name: "out", version: 1 }),
  }));
  port.answers = [
    "land",
    new CommitRejectedError("expect-failed", "it changed"),
  ];
  await flush(port, [
    await offlineEntry(1, "moved", 1),
    await offlineEntry(2, "refused", 2),
  ]);
  assertEquals(port.retired, ["moved out 1->3"]);
});

const reused = (landedSeq?: number) =>
  new ServeTxnIdReusedError(
    "Transaction q already landed as a different commit",
    landedSeq,
  );

Deno.test("flushOfflineEntries: serve refusing an entry's txnId as already landed settles it when serve's commit writes the same content renumbered, and retires its queued number (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.answers = [reused()];
  port.serveCommit = fixtureCommit({
    seq: 7,
    txnId: "q",
    ops: await saveOps({ name: "out", version: 2, text: "out@1" }),
  });
  const report = await flush(port, [await offlineEntry(1, "q", 1)]);
  assertEquals([report.landed, report.rejected], [1, 0]);
  assertEquals(port.settled, ["q"]);
  assertEquals(port.retired, ["q out 1->2"]);
});

Deno.test("flushOfflineEntries: serve holding a different commit under an entry's txnId keeps the entry rejected with its code, and the flush goes on (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.answers = [reused()];
  port.serveCommit = fixtureCommit({
    seq: 7,
    txnId: "q",
    ops: await saveOps({ name: "out", version: 2, text: "other bytes" }),
  });
  const next = await offlineEntry(2, "next", 2, {
    executedAt: "2026-10-30T09:01:00.000Z",
  });
  const report = await flush(port, [await offlineEntry(1, "q", 1), next]);
  assertEquals(port.marks, ["q rejected"]);
  assertEquals(port.markCodes, ["q txn_id_reused"]);
  assertEquals(port.retired, []);
  assertEquals([report.landed, report.rejected, report.waiting], [0, 1, 1]);
  const after = await flush(port, [next]);
  assertEquals(after.landed, 1);
  assertEquals(port.settled, ["next"]);
});

Deno.test("flushOfflineEntries: serve's commit under a reused txnId that cannot be read stops the flush with the entry kept queued, and the next flush settles it (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.answers = [reused()];
  port.serveCommit = new Error("serve timed out");
  const entry = await offlineEntry(1, "q", 1);
  const next = await offlineEntry(2, "next", 2, {
    executedAt: "2026-10-30T09:01:00.000Z",
  });
  const report = await flush(port, [entry, next]);
  assertEquals([report.landed, report.rejected], [0, 0]);
  assertEquals(port.marks, []);
  assertEquals(port.settled, []);
  assertEquals(
    report.waitingWrites.map((write) => `${write.txnId} ${write.reason}`),
    ["q serve-unconfirmed", "next queued-behind"],
  );
  port.answers = [reused()];
  port.serveCommit = fixtureCommit({
    seq: 7,
    txnId: "q",
    ops: await saveOps({ name: "out", version: 2, text: "out@1" }),
  });
  const after = await flush(port, [entry, next]);
  assertEquals([after.landed, after.rejected], [2, 0]);
  assertEquals(port.settled, ["q", "next"]);
  assertEquals(port.retired.filter((one) => one.startsWith("q ")), [
    "q out 1->2",
  ]);
});

Deno.test("flushOfflineEntries: a reused txnId serve does not show, as past its replicated head, stops the flush with the entry kept, never settled (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.answers = [reused()];
  port.serveCommit = undefined;
  const report = await flush(port, [await offlineEntry(1, "q", 1)]);
  assertEquals([report.landed, report.rejected], [0, 0]);
  assertEquals([port.marks, port.settled, port.retired], [[], [], []]);
  assertEquals(
    report.waitingWrites.map((write) => write.reason),
    ["serve-unconfirmed"],
  );
});

for (const landedSeq of [undefined, 6]) {
  Deno.test(
    `flushOfflineEntries: a reused txnId serve compacted through 5, landed ${
      landedSeq === undefined ? "at a seq serve does not name" : "at seq 6"
    }, is not settled: the entry waits for the next command (swamp-club#5321)`,
    async () => {
      const port = new FakePort();
      port.answers = [reused(landedSeq)];
      port.serveCommit = { compactedThrough: 5 };
      const report = await flush(port, [await offlineEntry(1, "q", 1)]);
      assertEquals([report.landed, report.rejected], [0, 0]);
      assertEquals([port.marks, port.settled, port.retired], [[], [], []]);
      assertEquals(
        report.waitingWrites.map((write) => write.reason),
        ["serve-unconfirmed"],
      );
    },
  );
}

Deno.test("flushOfflineEntries: a reused txnId that landed at or below the seq serve compacted through settles as landed unverified and retires every number the entry queued (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.answers = [reused(5)];
  port.serveCommit = { compactedThrough: 5 };
  const report = await flush(port, [await offlineEntry(1, "q", 1)]);
  assertEquals([report.landed, report.rejected], [1, 0]);
  assertEquals(port.marks, []);
  assertEquals(port.settled, ["q"]);
  assertEquals(port.retired, ["q out 1->?"]);
});

Deno.test("flushOfflineEntries: an abort while reading serve's commit under a reused txnId is rethrown, the entry left as it was (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.answers = [reused()];
  const abort = new AbortController();
  const reason = new DOMException("aborted", "AbortError");
  port.serveCommitOf = () => {
    abort.abort(reason);
    return Promise.reject(reason);
  };
  const entry = await offlineEntry(1, "q", 1);
  await assertRejects(() => flush(port, [entry], abort.signal));
  assertEquals([port.marks, port.settled, port.retired], [[], [], []]);
});

Deno.test("flushOfflineEntries: a reused txnId whose commits write no compared content on either side is not taken as landed (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.answers = [reused()];
  const latestOnly = async (text: string) =>
    (await saveOps({ name: "out", version: 1, text })).filter((op) =>
      "key" in op && op.key.toString().endsWith("/latest")
    );
  port.serveCommit = fixtureCommit({
    seq: 7,
    txnId: "q",
    ops: await latestOnly("theirs"),
  });
  const entry = await offlineEntry(1, "q", 1);
  const report = await flush(port, [{
    ...entry,
    commit: fixtureCommit({
      seq: 1,
      txnId: "q",
      ops: await latestOnly("mine"),
    }),
  }]);
  assertEquals([report.landed, report.rejected], [0, 1]);
  assertEquals(port.markCodes, ["q txn_id_reused"]);
});

Deno.test("flushOfflineEntries: an entry sent without an answer past serve's txnId retention, found landed under another number, has its queued number retired (swamp-club#5321)", async () => {
  const port = new FakePort();
  port.land(fixtureCommit({
    seq: 1,
    txnId: "old",
    ops: await saveOps({ name: "out", version: 2, text: "out@1" }),
  }));
  const report = await flush(port, [
    await offlineEntry(1, "old", 1, {
      sentMaybeAt: NOW - COMPACTED_TXN_RETENTION_MS - 1,
    }),
  ]);
  assertEquals([report.landed, report.rejected], [1, 0]);
  assertEquals(port.sends, []);
  assertEquals(port.retired, ["old out 1->2"]);
});

Deno.test("flushOfflineEntries: a partition serve does not show the member is sent on what the copy holds, recorded as sent first (swamp-club#6579)", async () => {
  const port = new FakePort();
  port.unreadable = true;
  const report = await flush(port, [await offlineEntry(1, "own", 1)]);
  assertEquals(report.landed, 1);
  assertEquals(port.sentMaybe, ["own 2026-10-30T12:00:00.000Z"]);
  assertEquals(port.settled, ["own"]);
});

Deno.test("flushOfflineEntries: an unreadable partition that moved at serve keeps the entry rejected, and the flush does not fail (swamp-club#6579)", async () => {
  const port = new FakePort();
  port.unreadable = true;
  port.answers = [UNREADABLE];
  const report = await flush(port, [await offlineEntry(1, "moved", 1)]);
  assertEquals(report.rejected, 1);
  assertEquals(port.marks, ["moved rejected"]);
  assertEquals(port.markCodes, ["moved unreadable-moved"]);
  assertEquals(port.settled, []);
});

Deno.test("flushOfflineEntries: a refusal after an unanswered send says the change may be in the datastore already (swamp-club#6579)", async () => {
  const port = new FakePort();
  port.unreadable = true;
  port.answers = [
    new ServeCommitRefusedError("forbidden", "forbidden", 0, "Not authorized"),
  ];
  const report = await flush(port, [
    await offlineEntry(1, "sent", 1, { sentMaybeAt: NOW - 1000 }),
  ]);
  assertEquals(report.rejected, 1);
  assertStringIncludes(
    report.rejectedWrites[0].reason,
    "may already be in the datastore",
  );
  assertEquals(port.cleared, [], "the first send may have landed");
});

Deno.test("flushOfflineEntries: a change refused for a grant in a partition its author may not read is kept and sent again, never quarantined, and its proven refusal takes back the sent mark (swamp-club#6579)", async () => {
  const port = new FakePort();
  port.unreadable = true;
  port.neverRan = true;
  port.answers = [
    new ServeCommitRefusedError(
      "forbidden",
      "forbidden",
      0,
      `Not authorized to run model:${behaviorId()} (auto-definition.save)`,
    ),
  ];
  const report = await flush(port, [
    await createEntry(1, "create", behaviorId()),
    await offlineEntry(2, "data", 1),
  ]);
  assertEquals(port.quarantinedEntries, [], "serve would refuse the deposit");
  assertEquals(port.marks, ["create rejected"]);
  assertEquals(port.markCodes, ["create grant-missing"]);
  assertEquals(port.cleared, ["create"]);
  const [write] = report.rejectedWrites;
  assertEquals(write.retryable, true);
  assertStringIncludes(write.reason, "--allow run --on behavior:a");
  assertStringIncludes(write.next, "Ask an admin");
  assertEquals(
    report.waitingWrites.map(({ txnId, reason }) => [txnId, reason]),
    [["data", "create-not-landed"]],
  );
});

Deno.test("flushOfflineEntries: an unreadable partition whose copy lacks a commit since the entry's base keeps it, never sends it (swamp-club#6579)", async () => {
  const port = new FakePort();
  port.unreadable = true;
  const theirs = async (seq: number) =>
    fixtureCommit({
      seq,
      txnId: `theirs-${seq}`,
      ops: await saveOps({ name: "other", version: seq }),
    });
  port.land(await theirs(1));
  port.land(await theirs(2));
  port.commits.splice(0, 1);
  const holed = await flush(port, [await offlineEntry(1, "mine", 1)]);
  assertEquals(holed.rejected, 1);
  assertEquals(port.sends, []);
  assertEquals(port.markCodes, ["mine unreadable-moved"]);

  assertStringIncludes(
    holed.rejectedWrites[0].reason,
    "swamp cannot confirm that nothing changed",
  );
  assertEquals(holed.rejectedWrites[0].retryable, true);

  // a hole the entry was queued after is not news to it
  const later = await flush(port, [
    await offlineEntry(2, "after", 1, { baseSeq: 2 }),
  ]);
  assertEquals(later.landed, 1);
});

Deno.test("flushOfflineEntries: a run that created a behavior and wrote no data is not recorded before the create lands (swamp-club#6580)", async () => {
  const create = await createEntry(1, "create", behaviorId());
  const run = {
    ...await offlineEntry(2, "run", 1),
    unitId: create.unitId,
    commit: Commit.create({
      seq: 1,
      partition: runPartition(),
      namespace: "",
      txnId: "run",
      writer: WRITER,
      at: "2026-10-30T10:00:00.000Z",
      ops: [await runPut("succeeded")],
    }),
  };
  const refused = new FakePort();
  refused.answers = [
    new ServeCommitRefusedError("bad", "content-refused", 0, "name is taken"),
  ];
  assertEquals((await flush(refused, [create, run])).rejected, 2);
  assertEquals(refused.sends, ["create lease=none"]);

  const waits = new FakePort();
  const report = await flushOfflineEntries(waits, [run], {
    writer: WRITER,
    fence: 1,
    clock: () => new Date(NOW),
    held: [{ ...create, state: "quarantined" }],
  });
  assertEquals(report.waiting, 1);
  assertEquals(waits.sends, []);
});

Deno.test("flushOfflineEntries: a batch of one run's records ends before the first whose create did not land (swamp-club#6580)", async () => {
  const create = await createEntry(1, "create", crypto.randomUUID());
  const record = async (sequence: number, txnId: string, unitId: string) => ({
    ...await offlineEntry(sequence, txnId, 1),
    unitId,
    commit: Commit.create({
      seq: sequence - 1,
      partition: runPartition(),
      namespace: "",
      txnId,
      writer: WRITER,
      at: "2026-10-30T10:00:00.000Z",
      ops: [await runPut("succeeded")],
    }),
  });
  const port = batching(new FakePort());
  // the fake's history is of a behavior's partition
  port.land = () => {};
  port.answers = [
    new ServeCommitRefusedError("bad", "content-refused", 0, "name is taken"),
  ];
  const report = await flush(port, [
    create,
    await record(2, "earlier", "another-unit"),
    await record(3, "names-it", create.unitId),
  ]);
  assertEquals(port.sends.map((sent) => sent.split(" ")[0]), [
    "create",
    "earlier",
  ]);
  assertEquals(report.rejected, 2);
});

function behaviorId(): string {
  const { identity } = modelPartition();
  if (identity.kind !== "model") throw new Error("not a model partition");
  return identity.id;
}

Deno.test("flushOfflineEntries: of two behaviors one run created, the refused one's data and the run record are kept, and the other's data lands (swamp-club#6580)", async () => {
  const theirs = crypto.randomUUID();
  const mine = behaviorId();
  const unitId = "both";
  const changes = new ModelChanges(MODEL_TYPE, theirs);
  const theirData = {
    ...await offlineEntry(2, "data-theirs", 1),
    unitId,
    commit: Commit.create({
      seq: 1,
      partition: changes.partition,
      namespace: "",
      txnId: "data-theirs",
      writer: WRITER,
      at: "2026-10-30T10:00:00.000Z",
      ops: await toOps([
        changes.writeEvaluatedDefinition(
          RecordKey.create(
            `definitions-evaluated/${MODEL_TYPE.normalized}/${theirs}.yaml`,
          ),
          new TextEncoder().encode(`id: ${theirs}\n`),
        ),
      ]),
    }),
  };
  const run = {
    ...await offlineEntry(5, "run", 1),
    unitId,
    commit: Commit.create({
      seq: 1,
      partition: runPartition(),
      namespace: "",
      txnId: "run",
      writer: WRITER,
      at: "2026-10-30T10:00:00.000Z",
      ops: [await runPut("succeeded")],
    }),
  };
  const port = new FakePort();
  const land = port.land.bind(port);
  // the fake holds one partition, and a create has its own
  port.land = (commit) => {
    if (commit.partition.identity.kind === "model") land(commit);
  };
  port.answers = [
    new ServeCommitRefusedError("bad", "content-refused", 0, "name is taken"),
  ];
  const report = await flush(port, [
    { ...await createEntry(1, "create-theirs", theirs), unitId },
    theirData,
    { ...await createEntry(3, "create-mine", mine), unitId },
    { ...await offlineEntry(4, "data-mine", 1), unitId },
    run,
  ]);
  assertEquals(port.settled, ["create-mine", "data-mine"]);
  assertEquals(report.landed, 2);
  assertEquals(report.rejected, 3);
  assertEquals(port.markCodes, [
    "data-theirs create-refused",
    "run create-refused",
  ]);
  assertEquals(port.sends.map((sent) => sent.split(" ")[0]), [
    "create-theirs",
    "create-mine",
    "data-mine",
  ]);
});

async function createEntry(sequence: number, txnId: string, id: string) {
  const entry = await offlineEntry(sequence, txnId, 1);
  return {
    ...entry,
    commit: Commit.create({
      seq: 1,
      partition: partitionOf({ kind: "definition", id }),
      namespace: "",
      txnId,
      writer: WRITER,
      at: "2026-10-30T10:00:00.000Z",
      ops: [
        await putOp({
          intent: createIntent({
            kind: "auto-definition.save",
            autoDefinition: { id },
          }),
          key: RecordKey.create("auto-definitions/a/probe.yaml"),
          inline: btoa(`id: ${id}\nname: probe\n`),
        }),
      ],
    }),
  };
}

Deno.test("flushOfflineEntries: data recorded under a behavior whose create serve refused is kept, never sent (swamp-club#6580)", async () => {
  const id = behaviorId();
  const port = new FakePort();
  port.answers = [
    new ServeCommitRefusedError("bad", "content-refused", 0, "name is taken"),
  ];
  const report = await flush(port, [
    await createEntry(1, "create", id),
    await offlineEntry(2, "data", 1),
  ]);
  assertEquals(report.rejected, 2);
  assertEquals(port.sends, ["create lease=none"]);
  assertEquals(port.marks, ["create rejected", "data rejected"]);
  assertEquals(port.markCodes.at(-1), "data create-refused");
});

Deno.test("flushOfflineEntries: a create refused by an earlier flush still holds the data queued under it since (swamp-club#6580)", async () => {
  const id = behaviorId();
  const port = new FakePort();
  const report = await flushOfflineEntries(port, [
    await offlineEntry(2, "data", 1),
  ], {
    writer: WRITER,
    fence: 1,
    clock: () => new Date(NOW),
    held: [{
      ...await createEntry(1, "create", id),
      state: "rejected",
      stateReason: "name is taken",
    }],
  });
  assertEquals(report.rejected, 1);
  assertEquals(port.sends, []);
  assertEquals(port.markCodes, ["data create-refused"]);
});

Deno.test("flushOfflineEntries: data under a create an admin has yet to accept waits, never sent and never rejected (swamp-club#6580)", async () => {
  const port = new FakePort();
  const report = await flushOfflineEntries(port, [
    await offlineEntry(2, "data", 1),
  ], {
    writer: WRITER,
    fence: 1,
    clock: () => new Date(NOW),
    held: [{
      ...await createEntry(1, "create", behaviorId()),
      state: "quarantined",
      stateReason: "Not authorized",
    }],
  });
  assertEquals(report.waiting, 1);
  assertEquals(report.waitingWrites.map((w) => w.reason), [
    "create-not-landed",
  ]);
  assertEquals(port.sends, []);
  assertEquals(port.marks, []);
});

for (const kind of ["data", "definition"] as const) {
  Deno.test(`flushOfflineEntries: ${kind} queued on a head the copy does not hold is kept, never sent: serve may only have named it, over a change the member cannot see (swamp-club#6579)`, async () => {
    const port = new FakePort();
    port.unreadable = true;
    port.land(fixtureCommit({
      seq: 1,
      txnId: "seen",
      ops: await saveOps({ name: "out", version: 1 }),
    }));
    const entry = kind === "data"
      ? await offlineEntry(1, "mine", 3, { baseSeq: 2 })
      : {
        ...await createEntry(1, "mine", behaviorId()),
        base: { seq: 2, txnId: undefined },
      };
    const report = await flush(port, [entry]);
    assertEquals(report.rejected, 1);
    assertEquals(port.sends, []);
    assertEquals(port.sentMaybe, []);
    // no grant shows a member a definition, so only data is tried again
    assertEquals(port.markCodes, [
      kind === "data" ? "mine unreadable-moved" : "mine unreadable-definition",
    ]);
    assertEquals(report.rejectedWrites[0].retryable, kind === "data");
  });
}

Deno.test("flushOfflineEntries: an unreadable partition whose copy compacted the entry's base away keeps it, never sends it (swamp-club#6579)", async () => {
  const port = new FakePort();
  port.unreadable = true;
  port.land(fixtureCommit({
    seq: 1,
    txnId: "folded",
    ops: await saveOps({ name: "out", version: 1 }),
  }));
  port.commits.splice(0);
  port.compactedSeq = 1;
  const report = await flush(port, [
    await offlineEntry(1, "mine", 2, { baseSeq: 1 }),
  ]);
  assertEquals(report.rejected, 1);
  assertEquals(port.sends, []);
  assertEquals(port.markCodes, ["mine unreadable-moved"]);
});

Deno.test("flushOfflineEntries: a refusal names the access serve asked for: admin for a restricted type, the behavior for its data (swamp-club#6579)", async () => {
  const reasonOf = async (entry: OutboxEntry, refusal: string) => {
    const port = new FakePort();
    port.unreadable = true;
    port.answers = [
      new ServeCommitRefusedError("forbidden", "forbidden", 0, refusal),
    ];
    const report = await flush(port, [entry]);
    assertEquals(port.markCodes, [`${entry.commit.txnId} grant-missing`]);
    return report.rejectedWrites[0].reason;
  };
  const restricted = await reasonOf(
    await createEntry(1, "create", behaviorId()),
    "Not authorized to admin access:* (auto-definition.save)",
  );
  assertStringIncludes(restricted, "admin on access:*");
  assertEquals(restricted.includes("--allow run"), false);
  assertStringIncludes(
    await reasonOf(
      await offlineEntry(1, "data", 1),
      "Not authorized to run model:warm (data.save)",
    ),
    "--allow run --on behavior:warm",
  );
});

/** an authored behavior's create; no command queues one offline today */
async function authoredEntry(
  sequence: number,
  txnId: string,
  content: { readonly inline: string } | { readonly blob: BlobRef },
) {
  return {
    ...await offlineEntry(sequence, txnId, 1),
    commit: Commit.create({
      seq: 1,
      partition: partitionOf({
        kind: "config",
        definitionKind: "model",
        name: "probe",
      }),
      namespace: "",
      txnId,
      writer: WRITER,
      at: "2026-10-30T10:00:00.000Z",
      ops: [
        await putOp({
          intent: createIntent({
            kind: "definition.create",
            definition: { kind: "model", name: "probe" },
          }),
          key: RecordKey.create("config/models/a/probe.yaml"),
          ...content,
        }),
      ],
    }),
  };
}

Deno.test("flushOfflineEntries: data recorded under an authored behavior serve refused is kept, by the id its content declares, also once another behavior is in its partition (swamp-club#6580)", async () => {
  const text = `id: ${behaviorId()}\nname: probe\n`;
  const blob = BlobRef.create({ sha256: "a".repeat(64), size: text.length });
  for (const content of [{ inline: btoa(text) }, { blob }]) {
    const port = new FakePort();
    port.readContent = () => Promise.resolve(new TextEncoder().encode(text));
    port.answers = [
      new ServeCommitRefusedError("taken", "name-taken", 0, "name is taken"),
    ];
    const create = await authoredEntry(1, "create", content);
    const data = await offlineEntry(2, "data", 1);
    assertEquals((await flush(port, [create, data])).rejected, 2);
    assertEquals(port.sends.length, 1);
    assertEquals(port.markCodes.at(-1), "data create-refused");

    const later = new FakePort();
    later.readContent = port.readContent;
    later.head = (_namespace, partition) =>
      Promise.resolve(partition.identity.kind === "config" ? 1 : 0);
    const report = await flushOfflineEntries(later, [data], {
      writer: WRITER,
      fence: 1,
      clock: () => new Date(NOW),
      held: [{ ...create, state: "rejected", stateReason: "name is taken" }],
    });
    assertEquals(report.rejected, 1);
    assertEquals(later.sends, []);
  }
});

Deno.test("flushOfflineEntries: a refused file that would have taken over a behavior a run created holds none of its data (swamp-club#6580)", async () => {
  const port = new FakePort();
  port.head = (_namespace, partition) =>
    Promise.resolve(partition.identity.kind === "definition" ? 1 : 0);
  const report = await flushOfflineEntries(
    port,
    [await offlineEntry(2, "data", 1)],
    {
      writer: WRITER,
      fence: 1,
      clock: () => new Date(NOW),
      held: [{
        ...await authoredEntry(1, "create", {
          inline: btoa(`id: ${behaviorId()}\nname: probe\n`),
        }),
        state: "rejected",
        stateReason: "name is taken",
      }],
    },
  );
  assertEquals(report.landed, 1);
});

Deno.test("flushOfflineEntries: an entry the copy shows landed is settled at serve, though the copy lacks a commit before it (swamp-club#6579)", async () => {
  const port = new FakePort();
  port.unreadable = true;
  const seen = async (seq: number, txnId: string) =>
    port.land(fixtureCommit({
      seq,
      txnId,
      ops: await saveOps({ name: "out", version: seq }),
    }));
  await seen(1, "theirs");
  await seen(2, "mine");
  port.commits.splice(0, 1);
  // serve answers a txnId it holds, and lands nothing
  port.land = () => {};
  const report = await flush(port, [
    await offlineEntry(1, "mine", 2, { baseSeq: 1 }),
  ]);
  assertEquals(report.landed, 1);
  assertEquals(port.settled, ["mine"]);
  assertEquals(port.marks, []);
});

Deno.test("flushOfflineEntries: data recorded with an authored behavior whose content cannot be read is held until that behavior lands (swamp-club#6580)", async () => {
  const blob = BlobRef.create({ sha256: "a".repeat(64), size: 9 });
  const create = await authoredEntry(1, "create", { blob });
  const data = { ...await offlineEntry(2, "data", 1), unitId: create.unitId };
  const later = { ...await offlineEntry(3, "later", 2), unitId: "later" };
  const unread = () => {
    const port = new FakePort();
    port.readContent = () => Promise.reject(new Error("no such chunk"));
    return port;
  };
  const refused = unread();
  refused.answers = [
    new ServeCommitRefusedError("taken", "name-taken", 0, "name is taken"),
  ];
  const report = await flush(refused, [create, data, later]);
  assertEquals([report.rejected, report.landed], [2, 0]);
  assertEquals(refused.sends.length, 1);
  assertEquals(refused.markCodes.at(-1), "data create-refused");

  // and what another command recorded under it, at the next flush
  const next = unread();
  await flushOfflineEntries(next, [later], {
    writer: WRITER,
    fence: 1,
    clock: () => new Date(NOW),
    held: [create, data].map((entry) => ({
      ...entry,
      state: "rejected",
      stateReason: "name is taken",
    })),
  });
  assertEquals(next.sends, []);
  assertEquals(next.markCodes, ["later create-refused"]);

  const taken = unread();
  // the fake holds one partition, and a create has its own
  const land = taken.land.bind(taken);
  taken.land = (commit) => {
    if (commit.partition.identity.kind === "model") land(commit);
  };
  assertEquals((await flush(taken, [create, data])).landed, 2);
  assertEquals(taken.settled, ["create", "data"]);
  assertEquals(taken.marks, []);
});
