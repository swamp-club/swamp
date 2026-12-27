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

import { ReplicaRoot } from "./replica_root.ts";
import { assertEquals, assertThrows } from "@std/assert";
import {
  collectableLineages,
  compareTxid,
  copyNeverRestored,
  copyStateAdvances,
  currentLineage,
  decideChunkCollection,
  decideLocalCopy,
  type LineageHead,
  lineagesKeptForFork,
  mayContinueLineage,
  normalizeTxid,
  outrankingForeignLineage,
  parseLineageConfirmed,
  parseLineageHead,
  parseLineageStarted,
  parseLocalCopyState,
  type PublishedLineage,
  restartLineage,
  serializeLineageRecord,
} from "./published_lineage.ts";
import type { ReplicationLineage } from "./replication_lineage.ts";

const ROOT = "file:/replica";
const AT = "2026-10-14T00:00:00.000Z";

function txid(n: number): string {
  return n.toString(16).padStart(16, "0");
}

function head(fence: number, at: number, cursor = at): LineageHead {
  return {
    fence,
    txid: txid(at),
    writerFence: fence,
    mark: cursor === 0 ? { cursor: 0 } : {
      cursor,
      commit: {
        namespace: "",
        partition: "data/a",
        seq: cursor,
        txnId: `t${cursor}`,
      },
    },
    publishedAt: AT,
  };
}

function published(
  fence: number,
  options: {
    confirmed?: number;
    head?: number;
    root?: string;
  } = {},
): PublishedLineage {
  return {
    fence,
    started: {
      fence,
      holder: "me@host",
      replicaRoot: options.root ?? ROOT,
      startedAt: AT,
    },
    ...(options.confirmed !== undefined
      ? {
        confirmed: { fence, txid: txid(options.confirmed), confirmedAt: AT },
      }
      : {}),
    ...(options.head !== undefined ? { head: head(fence, options.head) } : {}),
  };
}

function own(
  lineageFence: number,
  lastFence = lineageFence,
): ReplicationLineage {
  return { replicaRoot: ROOT, lineageFence, lastFence, previousLineages: [] };
}

Deno.test("currentLineage: the highest confirmed lineage under the root", () => {
  const lineages = [
    published(3, { confirmed: 1, head: 4 }),
    published(7, { confirmed: 1, head: 2 }),
    published(9),
    published(11, { confirmed: 1, root: "file:/other" }),
  ];
  assertEquals(currentLineage(lineages, ReplicaRoot.of(ROOT))?.fence, 7);
});

Deno.test("currentLineage: nothing confirmed is no current state", () => {
  assertEquals(currentLineage([published(3)], ReplicaRoot.of(ROOT)), undefined);
  assertEquals(currentLineage([], ReplicaRoot.of(ROOT)), undefined);
});

Deno.test("copyNeverRestored: a missing copy, or one no restore or writer recorded, never held the state", () => {
  assertEquals(copyNeverRestored(undefined), true);
  assertEquals(copyNeverRestored({}), true);
});

Deno.test("copyNeverRestored: a restored copy, or a writer's own, held the state", () => {
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  assertEquals(copyNeverRestored({ copy }), false);
  assertEquals(copyNeverRestored({ lineage: own(4) }), false);
  assertEquals(copyNeverRestored({ copy, lineage: own(4) }), false);
});

Deno.test("decideLocalCopy: nothing published leaves the copy as it is", () => {
  assertEquals(
    decideLocalCopy(undefined, [published(3)], ReplicaRoot.of(ROOT)),
    {
      kind: "none",
    },
  );
});

Deno.test("decideLocalCopy: a missing copy restores the current lineage at its head", () => {
  const decision = decideLocalCopy(
    undefined,
    [published(3, { confirmed: 2, head: 5 })],
    ReplicaRoot.of(ROOT),
  );
  assertEquals(decision.kind, "missing");
  if (decision.kind === "missing") {
    assertEquals(decision.lineage.head.txid, txid(5));
  }
});

Deno.test("decideLocalCopy: a copy at the head is current and downloads nothing", () => {
  const lineages = [published(3, { confirmed: 2, head: 5 })];
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  assertEquals(decideLocalCopy({ copy }, lineages, ReplicaRoot.of(ROOT)), {
    kind: "current",
  });
  assertEquals(
    decideLocalCopy(
      { copy: { ...copy, txid: txid(9) } },
      lineages,
      ReplicaRoot.of(ROOT),
    ),
    { kind: "current" },
  );
});

Deno.test("decideLocalCopy: a copy below the head is behind", () => {
  const decision = decideLocalCopy(
    { copy: { replicaRoot: ROOT, lineageFence: 3, txid: txid(4) } },
    [published(3, { confirmed: 2, head: 5 })],
    ReplicaRoot.of(ROOT),
  );
  assertEquals(decision.kind, "behind");
});

Deno.test("decideLocalCopy: a copy of another lineage or root is foreign", () => {
  const lineages = [
    published(3, { confirmed: 2, head: 2 }),
    published(6, {
      confirmed: 1,
      head: 2,
    }),
  ];
  for (
    const copy of [
      { replicaRoot: ROOT, lineageFence: 3, txid: txid(9) },
      { replicaRoot: "file:/other", lineageFence: 6, txid: txid(9) },
      undefined,
    ]
  ) {
    assertEquals(
      decideLocalCopy(
        { ...(copy ? { copy } : {}) },
        lineages,
        ReplicaRoot.of(ROOT),
      ).kind,
      "foreign",
    );
  }
});

Deno.test("decideLocalCopy: a writer's own newest pending lineage is current", () => {
  const lineages = [published(3, { confirmed: 2, head: 5 }), published(8)];
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  assertEquals(
    decideLocalCopy(
      { copy, lineage: own(8, 9) },
      lineages,
      ReplicaRoot.of(ROOT),
    ),
    {
      kind: "current",
    },
  );
  // A fenced writer published a later head on the old lineage since: it
  // covers nothing acknowledged, and the copy stays current.
  assertEquals(
    decideLocalCopy(
      { copy: { ...copy, txid: txid(4) }, lineage: own(8, 9) },
      [published(3, { confirmed: 2, head: 7 }), published(8)],
      ReplicaRoot.of(ROOT),
    ),
    { kind: "current" },
  );
  // Another writer started after it: this copy's pending commits were never
  // acknowledged, and the current state is restored.
  assertEquals(
    decideLocalCopy(
      { copy: { ...copy, txid: txid(4) }, lineage: own(8, 9) },
      [...lineages, published(10)],
      ReplicaRoot.of(ROOT),
    ).kind,
    "behind",
  );
});

Deno.test("decideLocalCopy: a following copy holding commits past the head's mark restores them away; a writer's or reader's keeps them (swamp-club#5145)", () => {
  // The head acknowledges cursor 5: commits 6 and 7 are this checkout's own,
  // landed but never replicated.
  const lineages = [published(3, { confirmed: 2, head: 5 })];
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  const decision = decideLocalCopy(
    { copy, held: 7 },
    lineages,
    ReplicaRoot.of(ROOT),
    { following: true },
  );
  assertEquals(decision.kind, "unreplicated");
  if (decision.kind === "unreplicated") {
    assertEquals(decision.lineage.head.mark.cursor, 5);
  }
  // they replicate when this checkout's writer continues its lineage
  assertEquals(
    decideLocalCopy({ copy, held: 7 }, lineages, ReplicaRoot.of(ROOT)),
    { kind: "current" },
  );
});

Deno.test("decideLocalCopy: a following copy at or below the head's mark is current, so a restore is not repeated (swamp-club#5145)", () => {
  const lineages = [published(3, { confirmed: 2, head: 5 })];
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  for (const held of [5, 3, 0]) {
    assertEquals(
      decideLocalCopy({ copy, held }, lineages, ReplicaRoot.of(ROOT), {
        following: true,
      }),
      { kind: "current" },
    );
  }
});

Deno.test("decideLocalCopy: a following copy whose high-water cannot be read restores (swamp-club#5145)", () => {
  const lineages = [published(3, { confirmed: 2, head: 5 })];
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  assertEquals(
    decideLocalCopy({ copy }, lineages, ReplicaRoot.of(ROOT), {
      following: true,
    }).kind,
    "unreplicated",
  );
});

Deno.test("decideLocalCopy: a following copy gets no exemption for its own newest pending lineage (swamp-club#5145)", () => {
  const lineages = [published(3, { confirmed: 2, head: 5 }), published(8)];
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  assertEquals(
    decideLocalCopy(
      { copy, lineage: own(8, 9), held: 9 },
      lineages,
      ReplicaRoot.of(ROOT),
      { following: true },
    ).kind,
    "unreplicated",
  );
  assertEquals(
    decideLocalCopy(
      { copy: { ...copy, txid: txid(4) }, lineage: own(8, 9), held: 9 },
      lineages,
      ReplicaRoot.of(ROOT),
      { following: true },
    ).kind,
    "behind",
  );
});

Deno.test("currentLineage: a confirmed lineage without a head is not the current state", () => {
  // Its writer crashed between the head and the confirmation, or a record
  // was lost: the lineage before it still holds every acknowledged commit.
  const lineages = [
    published(2, { confirmed: 1, head: 3 }),
    published(4, { confirmed: 3 }),
  ];
  assertEquals(currentLineage(lineages, ReplicaRoot.of(ROOT))?.fence, 2);
  assertEquals(
    decideLocalCopy(
      undefined,
      [published(4, { confirmed: 3 })],
      ReplicaRoot.of(ROOT),
    ),
    {
      kind: "none",
    },
  );
});

Deno.test("mayContinueLineage: only a published lineage nothing started after", () => {
  const lineages = [published(3, { confirmed: 1, head: 1 }), published(5)];
  assertEquals(
    mayContinueLineage(own(5, 6), lineages, ReplicaRoot.of(ROOT)),
    true,
  );
  assertEquals(
    mayContinueLineage(own(3, 4), lineages, ReplicaRoot.of(ROOT)),
    false,
  );
  // Recorded by a recovery hold, never published.
  assertEquals(
    mayContinueLineage(own(7), lineages, ReplicaRoot.of(ROOT)),
    false,
  );
  assertEquals(
    mayContinueLineage(undefined, lineages, ReplicaRoot.of(ROOT)),
    false,
  );
  assertEquals(
    mayContinueLineage(
      { ...own(5), replicaRoot: "file:/other" },
      lineages,
      ReplicaRoot.of(ROOT),
    ),
    false,
  );
});

Deno.test("restartLineage: keeps the replaced lineage for collection", () => {
  assertEquals(restartLineage(own(3, 4), ReplicaRoot.of(ROOT), 9), {
    replicaRoot: ROOT,
    lineageFence: 9,
    lastFence: 9,
    previousLineages: [{ replicaRoot: ROOT, fence: 3 }],
  });
  assertEquals(
    restartLineage(undefined, ReplicaRoot.of(ROOT), 2).previousLineages,
    [],
  );
  assertThrows(() => restartLineage(undefined, ReplicaRoot.of(ROOT), 0));
});

Deno.test("collectableLineages: below the current one, under the root only", () => {
  const lineages = [
    published(2, { confirmed: 1 }),
    published(4),
    published(5, { root: "file:/other" }),
    published(6, { confirmed: 1 }),
    published(8),
  ];
  assertEquals(
    collectableLineages(lineages, [1, 6, 7], ReplicaRoot.of(ROOT), 6),
    [1, 2, 4],
  );
});

Deno.test("compareTxid and normalizeTxid: numeric order across renderings", () => {
  assertEquals(normalizeTxid(10), "000000000000000a");
  assertEquals(normalizeTxid("A"), "000000000000000a");
  assertEquals(normalizeTxid("xyz"), undefined);
  assertEquals(normalizeTxid(-1), undefined);
  assertEquals(compareTxid("a", "0000000000000009"), 1);
  assertEquals(compareTxid("1", "0000000000000001"), 0);
  assertThrows(() => compareTxid("g", "1"));
});

Deno.test("parse*: records round-trip and malformed ones are dropped", () => {
  const started = published(3).started!;
  const reread = (record: Parameters<typeof serializeLineageRecord>[0]) =>
    JSON.parse(serializeLineageRecord(record));
  assertEquals(parseLineageStarted(reread(started)), started);
  const confirmed = {
    fence: 3,
    txid: txid(2),
    confirmedAt: AT,
  };
  assertEquals(parseLineageConfirmed(reread(confirmed)), confirmed);
  assertEquals(parseLineageHead(reread(head(3, 5))), head(3, 5));
  assertEquals(parseLineageHead(reread(head(3, 5, 0))), head(3, 5, 0));
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(1) };
  assertEquals(parseLocalCopyState(reread(copy)), copy);

  assertEquals(parseLineageStarted({ ...started }), undefined, "no format");
  assertEquals(
    parseLineageStarted({ ...reread(started), fence: 0 }),
    undefined,
  );
  assertEquals(
    parseLineageHead({
      ...reread(head(3, 5)),
      mark: { cursor: 4, commit: { seq: 1 } },
    }),
    undefined,
  );
  assertEquals(
    parseLineageConfirmed({ ...reread(confirmed), txid: "../x" }),
    undefined,
  );
  assertEquals(parseLocalCopyState([]), undefined);
});

Deno.test("copyStateAdvances: only a newer lineage, or a newer TXID on the same one", () => {
  const at = (lineageFence: number, n: number, replicaRoot = ROOT) => ({
    replicaRoot,
    lineageFence,
    txid: txid(n),
  });
  assertEquals(copyStateAdvances(undefined, at(3, 1)), true);
  assertEquals(copyStateAdvances(at(3, 5), at(3, 6)), true);
  assertEquals(copyStateAdvances(at(3, 5), at(3, 5)), false);
  assertEquals(copyStateAdvances(at(3, 5), at(3, 4)), false);
  assertEquals(copyStateAdvances(at(3, 5), at(4, 1)), true);
  // A fenced process publishing late on an older lineage never moves it back.
  assertEquals(copyStateAdvances(at(4, 1), at(3, 9)), false);
  assertEquals(copyStateAdvances(at(4, 9, "file:/other"), at(3, 1)), true);
});

Deno.test("decideChunkCollection: only from the current lineage's head, with nothing else restorable", () => {
  const copy = { replicaRoot: ROOT, lineageFence: 7, txid: txid(4) };
  const current = published(7, { confirmed: 1, head: 4 });
  assertEquals(
    decideChunkCollection(copy, [current], ReplicaRoot.of(ROOT)).kind,
    "collect",
  );
  assertEquals(
    decideChunkCollection(
      copy,
      [published(3, { confirmed: 1, head: 9, root: "file:/other" }), current],
      ReplicaRoot.of(ROOT),
    ).kind,
    "collect",
  );
  const deferred = (
    held: typeof copy | undefined,
    lineages: PublishedLineage[],
  ) => decideChunkCollection(held, lineages, ReplicaRoot.of(ROOT)).kind;
  assertEquals(deferred(copy, []), "defer");
  assertEquals(deferred(copy, [published(7)]), "defer");
  assertEquals(deferred(undefined, [current]), "defer");
  assertEquals(deferred({ ...copy, txid: txid(3) }, [current]), "defer");
  assertEquals(deferred({ ...copy, lineageFence: 5 }, [current]), "defer");
  // An older lineage under the root still restorable, a newer one that may
  // yet be confirmed, and one whose start was not read.
  assertEquals(
    deferred(copy, [published(5, { confirmed: 1, head: 9 }), current]),
    "defer",
  );
  assertEquals(deferred(copy, [current, published(9)]), "defer");
  assertEquals(deferred(copy, [{ fence: 5 }, current]), "defer");
  const unreadable = decideChunkCollection(
    copy,
    [{ fence: 5 }, current],
    ReplicaRoot.of(ROOT),
  );
  assertEquals(
    unreadable.kind === "defer" &&
      unreadable.reason.includes("_control/lineage/000000000005/"),
    true,
  );
});

const S3_OWN = ReplicaRoot.s3("http://localhost:47441", "bucket", "prefix");
const S3_OTHER_SPELLING = "s3:http://localhost:47411/:bucket:prefix";

Deno.test("currentLineage: a lineage another spelling of the S3 endpoint started is this replica's (swamp-club#3801)", () => {
  const lineages = [
    published(3, { confirmed: 1, head: 1, root: S3_OTHER_SPELLING }),
  ];
  assertEquals(currentLineage(lineages, S3_OWN)?.fence, 3);
  assertEquals(
    decideLocalCopy(undefined, lineages, S3_OWN),
    { kind: "missing", lineage: currentLineage(lineages, S3_OWN)! },
  );
  assertEquals(
    currentLineage(lineages, ReplicaRoot.s3(undefined, "bucket", "other")),
    undefined,
  );
});

Deno.test("outrankingForeignLineage: only a lineage under another root that would decide the state (swamp-club#3801)", () => {
  const foreign = "s3:http://localhost:47441:other:prefix";
  assertEquals(outrankingForeignLineage([], S3_OWN), undefined);
  assertEquals(
    outrankingForeignLineage(
      [published(4, { confirmed: 1, head: 1, root: S3_OTHER_SPELLING })],
      S3_OWN,
    ),
    undefined,
  );
  assertEquals(
    outrankingForeignLineage(
      [published(2, { confirmed: 1, head: 1, root: foreign })],
      S3_OWN,
    )?.fence,
    2,
  );
  // Above this replica's newest start, even unconfirmed: a writer may be
  // about to confirm it. The highest one is named.
  assertEquals(
    outrankingForeignLineage(
      [
        published(9, { root: foreign }),
        published(7, { root: foreign }),
        published(5, { confirmed: 1, head: 1, root: S3_OTHER_SPELLING }),
      ],
      S3_OWN,
    )?.fence,
    9,
  );
  assertEquals(
    outrankingForeignLineage(
      [
        published(6, { root: S3_OWN.value }),
        published(5, { confirmed: 1, head: 1, root: foreign }),
      ],
      S3_OWN,
    ),
    undefined,
  );
  // A lineage whose start was not read names no root: never refused.
  assertEquals(
    outrankingForeignLineage([{ fence: 8 }], S3_OWN),
    undefined,
  );
});

const SPELLED = "s3::bucket:prefix";
const PROXIED = "s3:http://proxy:1:bucket:prefix";

function startOf(
  fence: number,
  replicaRoot: string,
  chain?: { follows?: number },
) {
  return {
    fence,
    holder: "h",
    replicaRoot,
    startedAt: AT,
    ...(chain?.follows !== undefined ? { follows: chain.follows } : {}),
    ...(chain !== undefined ? { chained: true as const } : {}),
  };
}

function keptOf(
  list: ReturnType<typeof startOf>[],
  current: number,
  options: { incomplete?: number[]; marked?: number[] } = {},
): Set<number> {
  return lineagesKeptForFork(
    new Map(list.map((s) => [s.fence, s])),
    current,
    {
      complete: new Set(
        list.map((s) => s.fence).filter((fence) =>
          !options.incomplete?.includes(fence)
        ),
      ),
      marked: new Set(options.marked ?? []),
    },
  );
}

Deno.test("lineagesKeptForFork: one history is collected whatever the spellings, a fenced writer's lineage included (swamp-club#3801)", () => {
  assertEquals(
    keptOf([
      startOf(1, SPELLED),
      startOf(2, SPELLED),
      startOf(5, PROXIED, { follows: 2 }),
      startOf(6, SPELLED, { follows: 5 }),
    ], 6),
    new Set(),
  );
  assertEquals(
    keptOf([
      startOf(7, SPELLED, {}),
      startOf(8, SPELLED, { follows: 7 }),
      startOf(9, PROXIED, { follows: 7 }),
    ], 9),
    new Set(),
  );
});

Deno.test("lineagesKeptForFork: a fork older swamps left keeps the side the current state lacks, in every round (swamp-club#3801)", () => {
  const fork = [startOf(3, SPELLED), startOf(4, PROXIED)];
  const first = keptOf([...fork, startOf(6, PROXIED, { follows: 4 })], 6);
  assertEquals(first, new Set([3]));
  // The next round: 4 was collected, so only the record shows 3's fork.
  assertEquals(
    keptOf(
      [
        startOf(3, SPELLED),
        startOf(6, PROXIED, { follows: 4 }),
        startOf(8, SPELLED, { follows: 6 }),
      ],
      8,
      { marked: [...first] },
    ),
    new Set([3]),
  );
});

Deno.test("lineagesKeptForFork: an upgraded checkout's lineage an older swamp superseded without seeing it is kept (swamp-club#3801)", () => {
  assertEquals(
    keptOf([
      startOf(1, SPELLED),
      startOf(2, SPELLED),
      startOf(3, SPELLED),
      // The upgraded checkout continued 3 through its proxy.
      startOf(5, PROXIED, { follows: 3 }),
      // The older swamp, blind to 5, continued its own 3.
      startOf(6, SPELLED),
      startOf(7, PROXIED, { follows: 6 }),
    ], 7),
    new Set([5]),
  );
});

Deno.test("lineagesKeptForFork: an older swamp continues only a complete lineage of its spelling (swamp-club#3801)", () => {
  // 2 was never confirmed, so 3 (an older swamp's) began from nothing and
  // never held 1's commits.
  assertEquals(
    keptOf(
      [
        startOf(1, PROXIED),
        startOf(2, SPELLED, { follows: 1 }),
        startOf(3, SPELLED),
        startOf(4, SPELLED, { follows: 3 }),
      ],
      4,
      { incomplete: [2] },
    ),
    new Set([1]),
  );
});

Deno.test("lineagesKeptForFork: a first lineage this swamp began with nothing to follow is not an older swamp's (swamp-club#3801)", () => {
  assertEquals(
    keptOf(
      [
        // Never confirmed; a checkout through the proxy began again.
        startOf(1, SPELLED, {}),
        startOf(2, PROXIED, {}),
        startOf(3, PROXIED, { follows: 2 }),
      ],
      3,
      { incomplete: [1] },
    ),
    new Set(),
  );
});

Deno.test("lineagesKeptForFork: one checkout that changed its spelling under an older swamp is kept too, costing storage, never commits", () => {
  assertEquals(
    keptOf([
      startOf(3, SPELLED),
      startOf(5, PROXIED),
      startOf(6, PROXIED, { follows: 5 }),
    ], 6),
    new Set([3]),
  );
});

Deno.test("parseLineageStarted: reads a lower follows fence, and drops one that is not", () => {
  const base = { fence: 5, holder: "h", replicaRoot: ROOT, startedAt: AT };
  const read = (record: Record<string, unknown>) =>
    parseLineageStarted(
      JSON.parse(serializeLineageRecord(record as typeof base)),
    );
  assertEquals(read({ ...base, follows: 3 })?.follows, 3);
  assertEquals(read({ ...base, follows: 5 })?.follows, undefined);
  assertEquals(read({ ...base, follows: "3" })?.follows, undefined);
  assertEquals(read(base), base);
});

Deno.test("decideLocalCopy: a booting follower's copy that is a prefix of the lineage trails; anything else restores (swamp-club#6449)", () => {
  // The head acknowledges cursor 9, written under fence 3.
  const lineages = [published(3, { confirmed: 2, head: 9 })];
  const copy = { replicaRoot: ROOT, lineageFence: 3, txid: txid(5) };
  const marked = head(3, 9).mark.commit!;
  const local = { copy, held: 7, writerFence: 3 };
  const decide = (
    changed: Partial<NonNullable<Parameters<typeof decideLocalCopy>[0]>>,
    options = { following: true, mayTrail: true },
  ) =>
    decideLocalCopy(
      { ...local, ...changed },
      lineages,
      ReplicaRoot.of(ROOT),
      options,
    ).kind;

  assertEquals(decide({}), "trailing");
  assertEquals(decide({ lineage: own(2) }), "trailing", "led long before");
  assertEquals(decide({ held: 9, heldCommit: marked }), "trailing");

  assertEquals(decide({}, { following: true, mayTrail: false }), "behind");
  assertEquals(decide({}, { following: false, mayTrail: true }), "behind");
  assertEquals(decide({ held: 10 }), "behind", "past the mark");
  assertEquals(decide({ held: undefined }), "behind", "unreadable");
  assertEquals(decide({ held: 0 }), "behind", "holds nothing");
  assertEquals(decide({ held: 9 }), "behind", "the mark's commit is unknown");
  for (
    const other of [
      { namespace: "x" },
      { partition: "data/b" },
      { seq: 8 },
      { txnId: "other" },
    ]
  ) {
    assertEquals(
      decide({ held: 9, heldCommit: { ...marked, ...other } }),
      "behind",
      "another commit at the mark",
    );
  }
  assertEquals(decide({ writerFence: 2 }), "behind", "the writer changed");
  assertEquals(decide({ writerFence: undefined }), "behind");
  assertEquals(decide({ lineage: own(3) }), "behind", "it wrote this lineage");
  assertEquals(decide({ lineage: own(4) }), "behind", "it wrote one since");
  assertEquals(
    decide({ copy: { ...copy, lineageFence: 2 } }),
    "foreign",
    "another lineage",
  );
});
