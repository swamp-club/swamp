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

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createHash } from "node:crypto";
import type {
  ChunkDirectorySync,
  ChunkQuarantine,
  DatastoreStorage,
  QuarantinedChunk,
  StoredChunk,
  TempFileSweeper,
} from "../datastore/datastore_storage.ts";
import { restoreNamespace, SOLO_NAMESPACE } from "../data/namespace.ts";
import {
  CHUNK_COLLECTION_BATCH,
  ChunkCollector,
  type ChunkCollectorOptions,
  DEFAULT_CHUNK_GRACE_MS,
  SWEEP_BATCH_BUDGET_MS,
} from "./chunk_collector.ts";
import { ChunkStore } from "./chunk_store.ts";
import type { CommitStore } from "./commit_store.ts";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-10-11T12:00:00.000Z");
const OLD = new Date(NOW.getTime() - DEFAULT_CHUNK_GRACE_MS - HOUR);
const FRESH = new Date(NOW.getTime() - HOUR);

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

class AgedStorage implements DatastoreStorage {
  readonly contract = "storage/1" as const;
  readonly chunks = new Map<string, { bytes: Uint8Array; at: Date }>();
  readonly deleted: string[] = [];
  readonly events: string[] = [];
  clock = () => NOW;
  onListed: (sha256: string) => Promise<void> | void = () => {};

  capabilities() {
    return { maxChunkBytes: 1024, touch: true };
  }

  seed(namespace: string, text: string, at: Date): string {
    const bytes = bytesOf(text);
    const sha256 = sha256Hex(bytes);
    this.chunks.set(`${namespace}/${sha256}`, { bytes, at });
    return sha256;
  }

  seedDamaged(namespace: string, sha256: string, at: Date): void {
    this.chunks.set(`${namespace}/${sha256}`, { bytes: bytesOf("rot"), at });
  }

  stored(namespace: string): string[] {
    return [...this.chunks.keys()]
      .filter((key) => key.startsWith(`${namespace}/`))
      .map((key) => key.slice(namespace.length + 1))
      .sort();
  }

  has(namespace: string, hashes: readonly string[], signal: AbortSignal) {
    signal.throwIfAborted();
    return Promise.resolve(
      new Set(hashes.filter((h) => this.chunks.has(`${namespace}/${h}`))),
    );
  }

  put(
    namespace: string,
    sha256: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    this.chunks.set(`${namespace}/${sha256}`, {
      bytes: bytes.slice(),
      at: this.clock(),
    });
    return Promise.resolve();
  }

  get(namespace: string, sha256: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.events.push("get");
    const chunk = this.chunks.get(`${namespace}/${sha256}`);
    return Promise.resolve(chunk === undefined ? null : chunk.bytes.slice());
  }

  touch(namespace: string, hashes: readonly string[], signal: AbortSignal) {
    signal.throwIfAborted();
    const missing = new Set<string>();
    for (const sha256 of hashes) {
      const chunk = this.chunks.get(`${namespace}/${sha256}`);
      if (chunk === undefined) missing.add(sha256);
      else chunk.at = this.clock();
    }
    return Promise.resolve(missing);
  }

  async *list(namespace: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.events.push("list");
    // A snapshot of the keys, then each chunk's current state, as a real
    // listing reads a directory and then each entry.
    for (const key of [...this.chunks.keys()]) {
      if (!key.startsWith(`${namespace}/`)) continue;
      const chunk = this.chunks.get(key);
      if (chunk === undefined) continue;
      const sha256 = key.slice(namespace.length + 1);
      yield { sha256, lastModified: chunk.at } satisfies StoredChunk;
      await this.onListed(sha256);
    }
  }

  delete(namespace: string, sha256: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.chunks.delete(`${namespace}/${sha256}`);
    this.deleted.push(sha256);
    this.events.push("delete");
    return Promise.resolve();
  }
}

/**
 * AgedStorage that moves chunks aside and syncs their directories, as the
 * filesystem storage does; beforeMove runs before a chunk is moved aside,
 * beforeRead before its moved-aside bytes are read
 */
class QuarantineStorage extends AgedStorage
  implements ChunkQuarantine, ChunkDirectorySync {
  readonly aside = new Map<string, { bytes: Uint8Array; at: Date }>();
  readonly syncs: string[][] = [];
  beforeMove: (sha256: string) => Promise<void> | void = () => {};
  beforeRead: (sha256: string) => Promise<void> | void = () => {};

  async quarantineChunk(
    namespace: string,
    sha256: string,
    signal: AbortSignal,
  ): Promise<QuarantinedChunk | undefined> {
    signal.throwIfAborted();
    await this.beforeMove(sha256);
    const key = `${namespace}/${sha256}`;
    const chunk = this.chunks.get(key);
    if (chunk === undefined) return undefined;
    this.chunks.delete(key);
    this.aside.set(key, chunk);
    this.events.push("quarantine");
    return {
      read: async (readSignal) => {
        readSignal.throwIfAborted();
        await this.beforeRead(sha256);
        return this.aside.get(key)?.bytes.slice() ?? null;
      },
      remove: (removeSignal) => {
        removeSignal.throwIfAborted();
        this.aside.delete(key);
        this.deleted.push(sha256);
        this.events.push("remove");
        return Promise.resolve();
      },
      putBack: (putSignal) => {
        putSignal.throwIfAborted();
        const moved = this.aside.get(key);
        this.aside.delete(key);
        // Never over a chunk stored since it was moved aside.
        if (moved !== undefined && !this.chunks.has(key)) {
          this.chunks.set(key, moved);
        }
        this.events.push("put back");
        return Promise.resolve();
      },
    };
  }

  syncChunkDirectories(
    namespace: string,
    hashes: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    this.syncs.push(hashes.map((sha256) => `${namespace}/${sha256}`));
    this.events.push("sync");
    return Promise.resolve();
  }
}

class FakeRefs implements Pick<CommitStore, "referencedChunks"> {
  readonly refs = new Map<string, Set<string>>();
  readonly lookups: { namespace: string; count: number }[] = [];
  afterLookup: () => Promise<void> | void = () => {};

  add(namespace: string, sha256: string): void {
    const set = this.refs.get(namespace) ?? new Set();
    set.add(sha256);
    this.refs.set(namespace, set);
  }

  async referencedChunks(namespace: string, hashes: readonly string[]) {
    this.lookups.push({ namespace, count: hashes.length });
    const set = this.refs.get(namespace) ?? new Set();
    const found = new Set(hashes.filter((h) => set.has(h)));
    await this.afterLookup();
    return found;
  }
}

function collector(
  storage: AgedStorage,
  refs: FakeRefs,
  options: Partial<ChunkCollectorOptions> = {},
): ChunkCollector {
  return new ChunkCollector({
    commitStore: refs,
    storage,
    clock: () => NOW,
    ...options,
  });
}

const signal = new AbortController().signal;
const ACME = restoreNamespace("acme");
const UNNAMESPACED = SOLO_NAMESPACE;

Deno.test("ChunkCollector.collect: deletes old unreferenced chunks and keeps referenced or fresh ones", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const orphan = storage.seed("acme", "orphan", OLD);
  const named = storage.seed("acme", "named", new Date(0));
  const young = storage.seed("acme", "young", FRESH);
  refs.add("acme", named);

  const report = await collector(storage, refs).collect(ACME, { signal });

  assertEquals(storage.stored("acme"), [named, young].sort());
  assertEquals(storage.deleted, [orphan]);
  assertEquals(report, {
    namespace: "acme",
    scanned: 3,
    referenced: 1,
    deleted: 1,
    restored: 0,
    keptOverBudget: 0,
    keptTooNew: 1,
    verified: 0,
    damaged: [],
    tempFilesRemoved: 0,
  });
});

Deno.test('ChunkCollector.collect: the unnamespaced datastore sweeps _default against commit namespace ""', async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const named = storage.seed("_default", "named", OLD);
  const orphan = storage.seed("_default", "orphan", OLD);
  const other = storage.seed("acme", "orphan", OLD);
  refs.add("", named);
  // A ref in another namespace does not keep a chunk here.
  refs.add("acme", orphan);

  const report = await collector(storage, refs).collect(UNNAMESPACED, {
    signal,
  });

  assertEquals(report.namespace, "_default");
  assertEquals(storage.stored("_default"), [named]);
  assertEquals(storage.stored("acme"), [other]);
  assertEquals(refs.lookups.map((l) => l.namespace), ["", ""]);
});

Deno.test("ChunkCollector.collect: checks references and deletes a batch at a time", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const total = CHUNK_COLLECTION_BATCH * 2 + 5;
  for (let i = 0; i < total; i++) storage.seed("acme", `chunk ${i}`, OLD);

  const report = await collector(storage, refs).collect(ACME, { signal });

  assertEquals(report.deleted, total);
  assertEquals(storage.stored("acme"), []);
  assertEquals(refs.lookups.map((l) => l.count), [
    CHUNK_COLLECTION_BATCH,
    CHUNK_COLLECTION_BATCH,
    CHUNK_COLLECTION_BATCH,
    CHUNK_COLLECTION_BATCH,
    5,
    5,
  ]);
});

Deno.test("ChunkCollector.collect: the grace period is measured from the collector's now", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const atCutoff = storage.seed(
    "acme",
    "at cutoff",
    new Date(NOW.getTime() - 2 * HOUR),
  );
  const pastCutoff = storage.seed(
    "acme",
    "past cutoff",
    new Date(NOW.getTime() - 2 * HOUR - 1),
  );

  await collector(storage, refs, { graceMs: 2 * HOUR }).collect(ACME, {
    signal,
  });

  assertEquals(storage.stored("acme"), [atCutoff]);
  assertEquals(storage.deleted, [pastCutoff]);
});

Deno.test("ChunkCollector.collect: a chunk refreshed by a write before the listing reaches it is kept", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const first = storage.seed("acme", "first", OLD);
  const second = storage.seed("acme", "second", OLD);
  const chunks = new ChunkStore(storage);
  storage.onListed = async (sha256) => {
    // A unit stores the second chunk's content while the sweep runs: the
    // chunk store finds it present and touches it.
    if (sha256 === first) await chunks.write(ACME, bytesOf("second"), signal);
  };

  const report = await collector(storage, refs).collect(ACME, { signal });

  assertEquals(storage.stored("acme"), [second]);
  assertEquals(report.keptTooNew, 1);
});

Deno.test("ChunkCollector.collect: a chunk whose commit lands before its batch's reference check is kept", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const chunk = storage.seed("acme", "landing", OLD);
  // Listed as old and unreferenced; the commit naming it lands next.
  storage.onListed = () => refs.add("acme", chunk);

  const report = await collector(storage, refs).collect(ACME, { signal });

  assertEquals(storage.stored("acme"), [chunk]);
  assertEquals(report.referenced, 1);
});

Deno.test("ChunkCollector.collect: a commit landing between a batch's reference check and its delete is caught by the re-check, and the chunk put back", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const content = bytesOf("reused");
  const chunk = storage.seed("acme", "reused", OLD);
  const chunks = new ChunkStore(storage);
  let lookups = 0;
  refs.afterLookup = async () => {
    // After the first check finds it unreferenced, a unit dedups against
    // the old chunk (has() finds it, touch() refreshes it) and commits.
    if (++lookups !== 1) return;
    await chunks.write(ACME, content, signal);
    refs.add("acme", chunk);
  };

  const report = await collector(storage, refs).collect(ACME, { signal });

  assertEquals(storage.deleted, [chunk]);
  assertEquals(storage.stored("acme"), [chunk]);
  assertEquals(storage.chunks.get(`acme/${chunk}`)?.bytes, content);
  assertEquals([report.deleted, report.restored], [0, 1]);
});

Deno.test("ChunkCollector.collect: a commit landing after the re-check finds its chunk deleted, and the writer's post-commit check stores it again", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const content = bytesOf("reused");
  const chunk = storage.seed("acme", "reused", OLD);
  const chunks = new ChunkStore(storage);
  let ref: Awaited<ReturnType<ChunkStore["write"]>> | undefined;
  let lookups = 0;
  refs.afterLookup = async () => {
    // The unit refreshes the chunk before the sweep's first check; its
    // commit lands only after the re-check.
    if (++lookups === 1) ref = await chunks.write(ACME, content, signal);
  };

  const report = await collector(storage, refs).collect(ACME, { signal });
  assertEquals([report.deleted, report.restored], [1, 0]);
  assertEquals(storage.stored("acme"), []);

  // The commit lands, then the writer checks its chunks (what
  // commit_log_unit_of_work does after every append) and stores the
  // missing one again.
  refs.add("acme", chunk);
  assertEquals(await chunks.missing(ACME, ref!, signal), [chunk]);
  await chunks.write(ACME, content, signal);
  assertEquals(await chunks.missing(ACME, ref!, signal), []);
});

Deno.test("ChunkCollector.collect: a sweep aborted between deletes still re-checks what it deleted and puts back a chunk a commit landed on", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const first = storage.seed("acme", "first", OLD);
  const second = storage.seed("acme", "second", OLD);
  const controller = new AbortController();
  const del = storage.delete.bind(storage);
  storage.delete = async (namespace, sha256, sig) => {
    await del(namespace, sha256, sig);
    // A commit naming the chunk landed before its delete (its writer's
    // check saw it present), and then the sweep is aborted.
    refs.add("acme", sha256);
    controller.abort();
  };

  await assertRejects(() =>
    collector(storage, refs).collect(ACME, { signal: controller.signal })
  );

  assertEquals(storage.stored("acme"), [first, second].sort());
  assertEquals(storage.deleted.length, 1);
});

Deno.test("ChunkCollector.collect: candidates past the read budget are kept, never deleted unread", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  for (let i = 0; i < 5; i++) storage.seed("acme", `ten bytes${i}`, OLD);

  const report = await collector(storage, refs).collect(ACME, {
    sweepReadBytes: 25,
    signal,
  });

  assertEquals([report.deleted, report.keptOverBudget], [3, 2]);
  assertEquals(storage.stored("acme").length, 2);
  const none = await collector(storage, refs).collect(ACME, {
    sweepReadBytes: 0,
    signal,
  });
  assertEquals([none.deleted, none.keptOverBudget], [0, 2]);
});

Deno.test("ChunkCollector.collect: a damaged candidate is deleted and reported, never put back", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const rotten = "e".repeat(64);
  storage.seedDamaged("acme", rotten, OLD);

  const report = await collector(storage, refs).collect(ACME, { signal });

  assertEquals(storage.stored("acme"), []);
  assertEquals(report.damaged, [{ sha256: rotten, referenced: false }]);
  assertEquals([report.deleted, report.restored], [0, 0]);
});

Deno.test("ChunkCollector.collect: deletes a damaged chunk whatever its age, and a later write stores it again", async () => {
  const storage = new QuarantineStorage();
  const refs = new FakeRefs();
  const good = storage.seed("acme", "good", FRESH);
  const content = bytesOf("damaged in place");
  const rotten = sha256Hex(content);
  const rottenOrphan = "f".repeat(64);
  storage.seedDamaged("acme", rotten, FRESH);
  storage.seedDamaged("acme", rottenOrphan, OLD);
  refs.add("acme", rotten);

  const report = await collector(storage, refs).collect(ACME, {
    verifyBytes: 1024,
    signal,
  });

  assertEquals(storage.stored("acme"), [good]);
  assertEquals(report.verified, 3);
  assertEquals(
    [...report.damaged].sort((a, b) => a.sha256.localeCompare(b.sha256)),
    [
      { sha256: rotten, referenced: true },
      { sha256: rottenOrphan, referenced: false },
    ].sort((a, b) => a.sha256.localeCompare(b.sha256)),
  );
  assertEquals(report.deleted, 0);

  // Writes trust has(): with the damaged chunk gone, the write puts it.
  await new ChunkStore(storage).write(ACME, content, signal);
  assertEquals(storage.chunks.get(`acme/${rotten}`)?.bytes, content);
});

Deno.test("ChunkCollector.collect: without a way to move chunks aside, verifying reports damage and deletes nothing (swamp-club#3617)", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const rotten = sha256Hex(bytesOf("damaged in place"));
  storage.seedDamaged("acme", rotten, FRESH);
  refs.add("acme", rotten);

  const report = await collector(storage, refs).collect(ACME, {
    verifyBytes: 1024,
    signal,
  });

  assertEquals(storage.stored("acme"), [rotten]);
  assertEquals(storage.deleted, []);
  assertEquals(report.damaged, [{ sha256: rotten, referenced: true }]);
});

Deno.test("ChunkCollector.collect: a chunk stored good again between the damage check and the move is put back, not deleted, and its directory synced (swamp-club#3617)", async () => {
  const storage = new QuarantineStorage();
  const refs = new FakeRefs();
  const content = bytesOf("restored by a checkout");
  const sha256 = sha256Hex(content);
  storage.seedDamaged("acme", sha256, FRESH);
  refs.add("acme", sha256);
  // The checkout-copy guard puts the content back after the verify read.
  storage.beforeMove = async (hash) => {
    await storage.put("acme", hash, content, signal);
  };

  const report = await collector(storage, refs).collect(ACME, {
    verifyBytes: 1024,
    signal,
  });

  assertEquals(storage.chunks.get(`acme/${sha256}`)?.bytes, content);
  assertEquals(storage.deleted, []);
  assertEquals(report.damaged, []);
  assertEquals(storage.syncs, [[`acme/${sha256}`]]);
  const moved = storage.events.indexOf("quarantine");
  assertEquals(storage.events.slice(moved, moved + 3), [
    "quarantine",
    "put back",
    "sync",
  ]);
});

Deno.test("ChunkCollector.collect: a damaged chunk is moved aside, hashed again there and removed, inside the sweep's batch (swamp-club#3617)", async () => {
  const storage = new QuarantineStorage();
  const refs = new FakeRefs();
  const rotten = "a".repeat(64);
  storage.seedDamaged("acme", rotten, FRESH);
  const events: string[] = [];
  let inBatch = false;
  const original = storage.quarantineChunk.bind(storage);
  storage.quarantineChunk = (namespace, sha256, signal) => {
    events.push(inBatch ? "move in batch" : "move outside");
    return original(namespace, sha256, signal);
  };
  const report = await collector(storage, refs, {
    sweep: {
      begin: () => Promise.resolve(),
      heartbeat: () => Promise.resolve(),
      end: () => Promise.resolve(),
      async batch(run) {
        inBatch = true;
        try {
          await run();
        } finally {
          inBatch = false;
        }
      },
    },
  }).collect(ACME, { verifyBytes: 1024, signal });

  assertEquals(events, ["move in batch"]);
  assertEquals(storage.stored("acme"), []);
  assertEquals(storage.aside.size, 0);
  assertEquals(storage.deleted, [rotten]);
  assertEquals(storage.syncs, [], "nothing put back, nothing synced");
  assertEquals(report.damaged, [{ sha256: rotten, referenced: false }]);
  // the report keeps the key set that datastore gc's json output exposes
  assertEquals(Object.keys(report).sort(), [
    "damaged",
    "deleted",
    "keptOverBudget",
    "keptTooNew",
    "namespace",
    "referenced",
    "restored",
    "scanned",
    "tempFilesRemoved",
    "verified",
  ]);
});

Deno.test("ChunkCollector.collect: a moved-aside chunk gone before its re-hash is done, and one whose read fails is put back and synced (swamp-club#3617)", async () => {
  const storage = new QuarantineStorage();
  const refs = new FakeRefs();
  const gone = "b".repeat(64);
  storage.seedDamaged("acme", gone, FRESH);
  // Another process's temp-file sweep removes the moved-aside file.
  storage.beforeRead = (sha256) => {
    storage.aside.delete(`acme/${sha256}`);
  };
  const report = await collector(storage, refs).collect(ACME, {
    verifyBytes: 1024,
    signal,
  });
  assertEquals(report.damaged, [{ sha256: gone, referenced: false }]);
  assertEquals(storage.syncs, []);

  const unread = "c".repeat(64);
  storage.seedDamaged("acme", unread, FRESH);
  storage.beforeRead = () => {
    throw new Error("EIO");
  };
  await assertRejects(
    () => collector(storage, refs).collect(ACME, { verifyBytes: 1024, signal }),
    Error,
    "EIO",
  );
  assertEquals(storage.stored("acme"), [unread], "put back, never lost");
  assertEquals(storage.syncs, [[`acme/${unread}`]]);
});

Deno.test("ChunkCollector.collect: verifying starts at verifyFrom, then wraps round to the chunks before it, a listing each (swamp-club#3617)", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const hashes: string[] = [];
  for (let i = 0; i < 12; i++) {
    hashes.push(
      storage.seed("acme", `chunk-${String(i).padStart(4, "0")}`, FRESH),
    );
  }
  const read: string[] = [];
  const originalGet = storage.get.bind(storage);
  storage.get = (namespace, sha256, signal) => {
    read.push(sha256);
    return originalGet(namespace, sha256, signal);
  };
  const sorted = [...hashes].sort();
  const from = sorted[6].slice(0, 2);
  const after = hashes.filter((sha256) => sha256 >= from);
  const before = hashes.filter((sha256) => sha256 < from);

  await collector(storage, refs).collect(ACME, {
    verifyBytes: after.length * 10,
    verifyFrom: from,
    signal,
  });
  assertEquals(read, after);
  assertEquals(storage.events.filter((e) => e === "list").length, 2);

  read.length = 0;
  storage.events.length = 0;
  const report = await collector(storage, refs).collect(ACME, {
    verifyBytes: 1024,
    verifyFrom: from,
    signal,
  });
  assertEquals(read, [...after, ...before]);
  assertEquals(report.verified, 12);
  assertEquals(storage.events.filter((e) => e === "list").length, 3);

  await assertRejects(
    () =>
      collector(storage, refs).collect(ACME, {
        verifyBytes: 10,
        verifyFrom: "XY",
        signal,
      }),
    Error,
    "verifyFrom",
  );
});

Deno.test("ChunkCollector.collect: verifies chunks only until the byte budget is spent", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  for (let i = 0; i < 5; i++) storage.seed("acme", `ten bytes${i}`, FRESH);

  const none = await collector(storage, refs).collect(ACME, { signal });
  assertEquals(none.verified, 0);
  const some = await collector(storage, refs).collect(ACME, {
    verifyBytes: 25,
    signal,
  });
  assertEquals(some.verified, 3);
});

Deno.test("ChunkCollector.collect: verifies in a pass of its own, before the sweep reads its candidates", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  for (let i = 0; i < 4; i++) storage.seed("acme", `chunk ${i}`, OLD);

  await collector(storage, refs).collect(ACME, {
    verifyBytes: 1024,
    signal,
  });

  assertEquals(storage.events, [
    "list",
    "get",
    "get",
    "get",
    "get",
    "list",
    "get",
    "get",
    "get",
    "get",
    "delete",
    "delete",
    "delete",
    "delete",
  ]);
});

Deno.test("ChunkCollector.collect: removes stale temp files with the grace cutoff", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const calls: { namespace: string; olderThan: Date }[] = [];
  const tempFiles: TempFileSweeper = {
    removeStaleTempFiles: (namespace, olderThan) => {
      calls.push({ namespace, olderThan });
      return Promise.resolve(2);
    },
  };

  const report = await collector(storage, refs, {
    tempFiles,
    graceMs: HOUR,
  }).collect(UNNAMESPACED, { signal });

  assertEquals(report.tempFilesRemoved, 2);
  assertEquals(calls, [{
    namespace: "_default",
    olderThan: new Date(NOW.getTime() - HOUR),
  }]);
});

Deno.test("ChunkCollector.collect: rejects when aborted, keeping what it has not reached", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  for (let i = 0; i < 3; i++) storage.seed("acme", `chunk ${i}`, OLD);
  const controller = new AbortController();
  storage.onListed = () => controller.abort();

  await assertRejects(() =>
    collector(storage, refs).collect(ACME, { signal: controller.signal })
  );
  assertEquals(storage.stored("acme").length, 3);
  await assertRejects(() =>
    collector(storage, refs).collect(ACME, { signal: controller.signal })
  );
});

Deno.test("ChunkCollector: refuses a grace period or verify budget that is not a non-negative integer", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  for (const graceMs of [-1, 1.5, Number.NaN]) {
    assertThrows(() => collector(storage, refs, { graceMs }), Error, "graceMs");
  }
  await assertRejects(
    () => collector(storage, refs).collect(ACME, { verifyBytes: -1, signal }),
    Error,
    "verifyBytes",
  );
});

Deno.test("ChunkCollector.collect: marks the sweep in progress with a heartbeat per batch, and ends it when the sweep fails", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  for (let i = 0; i < CHUNK_COLLECTION_BATCH + 1; i++) {
    storage.seed("acme", `orphan-${i}`, OLD);
  }
  const calls: string[] = [];
  const sweep = {
    begin: () => Promise.resolve(void calls.push("begin")),
    heartbeat: () => Promise.resolve(void calls.push("heartbeat")),
    end: () => Promise.resolve(void calls.push("end")),
  };
  await collector(storage, refs, { sweep }).collect(ACME, { signal });
  assertEquals(calls[0], "begin");
  assertEquals(calls.at(-1), "end");
  assertEquals(calls.filter((call) => call === "heartbeat").length >= 2, true);

  calls.length = 0;
  storage.seed("acme", "another", OLD);
  refs.afterLookup = () => {
    throw new Error("store gone");
  };
  await assertRejects(
    () => collector(storage, refs, { sweep }).collect(ACME, { signal }),
    Error,
    "store gone",
  );
  assertEquals(calls[0], "begin");
  assertEquals(calls.at(-1), "end");
});

Deno.test("ChunkCollector.collect: a sweeper that may not delete deletes nothing, and one that loses the lease mid-batch puts the batch back", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  const orphans = [
    storage.seed("acme", "orphan-1", OLD),
    storage.seed("acme", "orphan-2", OLD),
  ];
  await assertRejects(
    () =>
      collector(storage, refs, {
        assertMayDelete: () => {
          throw new Error("fenced");
        },
      }).collect(ACME, { signal }),
    Error,
    "fenced",
  );
  assertEquals(storage.deleted, []);

  // Current before the deletes, lost by the re-check after them.
  let checks = 0;
  await assertRejects(
    () =>
      collector(storage, refs, {
        assertMayDelete: () => {
          if (++checks > 1) throw new Error("fenced");
        },
      }).collect(ACME, { signal }),
    Error,
    "fenced",
  );
  assertEquals(storage.deleted.length, 2);
  assertEquals(storage.stored("acme"), [...orphans].sort());
});

Deno.test("ChunkCollector.collect: a sweeper that may not delete leaves a damaged candidate in place (swamp-club#3617)", async () => {
  for (const storage of [new AgedStorage(), new QuarantineStorage()]) {
    const refs = new FakeRefs();
    const rotten = "e".repeat(64);
    storage.seedDamaged("acme", rotten, OLD);
    await assertRejects(
      () =>
        collector(storage, refs, {
          assertMayDelete: () => {
            throw new Error("fenced");
          },
        }).collect(ACME, { signal }),
      Error,
      "fenced",
    );
    assertEquals(storage.stored("acme"), [rotten]);
    assertEquals(storage.deleted, []);
  }
});

Deno.test("ChunkCollector.collect: a sweep monitor that fails to end leaves the sweep's own error to the caller", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  storage.seed("acme", "orphan", OLD);
  refs.afterLookup = () => {
    throw new Error("store gone");
  };
  const sweep = {
    begin: () => Promise.resolve(),
    heartbeat: () => Promise.resolve(),
    end: () => Promise.reject(new Error("outbox locked")),
  };
  await assertRejects(
    () => collector(storage, refs, { sweep }).collect(ACME, { signal }),
    Error,
    "store gone",
  );
});

Deno.test("ChunkCollector.collect: each batch runs inside the sweep's batch, from its reference check through its re-check (swamp-club#3586)", async () => {
  const storage = new AgedStorage();
  const refs = new FakeRefs();
  storage.seed("acme", "orphan", OLD);
  const events: string[] = [];
  let inBatch = false;
  refs.afterLookup = () => {
    events.push(inBatch ? "lookup in batch" : "lookup outside");
  };
  const originalDelete = storage.delete.bind(storage);
  storage.delete = (namespace, sha256, signal) => {
    events.push(inBatch ? "delete in batch" : "delete outside");
    return originalDelete(namespace, sha256, signal);
  };
  await collector(storage, refs, {
    sweep: {
      begin: () => Promise.resolve(),
      heartbeat: () => Promise.resolve(),
      end: () => Promise.resolve(),
      async batch(run) {
        inBatch = true;
        try {
          await run();
        } finally {
          inBatch = false;
        }
      },
    },
  }).collect(ACME, { signal });
  assertEquals(events, [
    "lookup in batch",
    "delete in batch",
    "lookup in batch",
  ]);
});

Deno.test("ChunkCollector.collect: a sweep batch stops taking candidates once its storage calls pass a second, so a writer waiting on the batch waits about that long (swamp-club#5374)", async () => {
  // each storage call costs 100 ms, as a bucket's does
  let now = NOW.getTime();
  class SlowStorage extends AgedStorage {
    override get(namespace: string, sha256: string, signal: AbortSignal) {
      now += 100;
      return super.get(namespace, sha256, signal);
    }
    override delete(namespace: string, sha256: string, signal: AbortSignal) {
      now += 100;
      return super.delete(namespace, sha256, signal);
    }
  }
  const storage = new SlowStorage();
  const refs = new FakeRefs();
  for (let i = 0; i < 300; i++) storage.seed("acme", `chunk ${i}`, OLD);
  const deletesPerBatch: number[] = [];
  const report = await collector(storage, refs, {
    clock: () => new Date(now),
    sweep: {
      begin: () => Promise.resolve(),
      heartbeat: () => Promise.resolve(),
      end: () => Promise.resolve(),
      async batch(run) {
        const before = storage.deleted.length;
        await run();
        deletesPerBatch.push(storage.deleted.length - before);
      },
    },
  }).collect(ACME, { signal });
  assertEquals(report.deleted, 300);
  assertEquals(storage.stored("acme"), []);
  // a get and a delete per candidate, 100 ms each
  const perCandidateMs = 200;
  assertEquals(
    Math.max(...deletesPerBatch) <= SWEEP_BATCH_BUDGET_MS / perCandidateMs + 1,
    true,
    `${deletesPerBatch}`,
  );
});

Deno.test("ChunkCollector.collect: a writer that starts waiting mid-sweep waits for one batch's storage calls at most, and the sweep pauses between batches for a writer polling its section (swamp-club#5374)", async () => {
  let now = NOW.getTime();
  let calls = 0;
  class SlowStorage extends AgedStorage {
    override get(namespace: string, sha256: string, signal: AbortSignal) {
      now += 100;
      calls++;
      return super.get(namespace, sha256, signal);
    }
    override delete(namespace: string, sha256: string, signal: AbortSignal) {
      now += 100;
      calls++;
      return super.delete(namespace, sha256, signal);
    }
  }
  const storage = new SlowStorage();
  for (let i = 0; i < 300; i++) storage.seed("acme", `chunk ${i}`, OLD);
  let inFlight: Promise<void> | undefined;
  let batches = 0;
  let pauses = 0;
  const waited: number[] = [];
  const report = await collector(storage, new FakeRefs(), {
    clock: () => new Date(now),
    sweep: {
      begin: () => Promise.resolve(),
      heartbeat: () => Promise.resolve(),
      end: () => Promise.resolve(),
      async batch(run) {
        batches++;
        const done = run();
        inFlight = done;
        // a writer arriving in the middle of every third batch
        if (batches % 3 === 0) {
          const from = calls;
          await inFlight;
          waited.push(calls - from);
        }
        await done;
      },
      betweenBatches: () => {
        pauses++;
        return Promise.resolve();
      },
    },
  }).collect(ACME, { signal });
  assertEquals(report.deleted, 300);
  assert(waited.length > 0);
  assertEquals(
    Math.max(...waited) <= SWEEP_BATCH_BUDGET_MS / 100 + 2,
    true,
    `${waited}`,
  );
  // a pause after every batch the budget cut; the 300 come in two listings
  assertEquals(pauses, batches - 2);
});

Deno.test("ChunkCollector.collect: a candidate a budget-cut batch carried, referenced before the next batch runs, is kept (swamp-club#5374)", async () => {
  let now = NOW.getTime();
  class SlowStorage extends AgedStorage {
    override get(namespace: string, sha256: string, signal: AbortSignal) {
      now += 100;
      return super.get(namespace, sha256, signal);
    }
    override delete(namespace: string, sha256: string, signal: AbortSignal) {
      now += 100;
      return super.delete(namespace, sha256, signal);
    }
  }
  const storage = new SlowStorage();
  // the first batch's last candidate is carried; a commit names it between
  // that batch's reference check and the next
  let carried: string | undefined;
  class RefsNamingCarried extends FakeRefs {
    override async referencedChunks(
      namespace: string,
      hashes: readonly string[],
    ) {
      const found = await super.referencedChunks(namespace, hashes);
      if (carried === undefined) {
        carried = hashes.at(-1);
        this.add("acme", carried!);
      }
      return found;
    }
  }
  const refs = new RefsNamingCarried();
  for (let i = 0; i < 40; i++) storage.seed("acme", `chunk ${i}`, OLD);
  const report = await collector(storage, refs, {
    clock: () => new Date(now),
  }).collect(ACME, { signal });
  assertEquals(storage.stored("acme"), [carried]);
  assertEquals(report.deleted, 39);
  // kept by the next batch's own check, never deleted and put back
  assertEquals(storage.deleted.includes(carried!), false);
  assertEquals(report.restored, 0);
});
