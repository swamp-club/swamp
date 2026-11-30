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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { DatastoreStorage } from "../../domain/datastore/datastore_storage.ts";
import {
  CHUNK_BYTES,
  ChunkStore,
} from "../../domain/datastore_v3/chunk_store.ts";
import { sha256Of } from "../../domain/datastore_v3/v3_test_helpers.ts";
import { SOLO_NAMESPACE } from "../../domain/data/namespace.ts";
import {
  CachedServeStorage,
  MISSING_CHUNK_MEMORY_MS,
  SERVE_STORAGE_UNSUPPORTED_CODE,
  ServeChunkStorage,
  ServeStorageUnsupportedError,
  storageNamespaceOf,
} from "./serve_datastore_storage.ts";
import { FakeServe, removeTempDir } from "./serve_upstream_test_helpers.ts";
import { ChunkBatchUnsupportedError } from "./serve_datastore_client.ts";
import {
  ServeRateLimitedError,
  ServeUnreachableError,
} from "./serve_upstream_errors.ts";

const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

const live = () => new AbortController().signal;

function aborted(): AbortSignal {
  const controller = new AbortController();
  controller.abort(new Error("closing"));
  return controller.signal;
}

async function chunk(text: string) {
  return {
    sha256: await sha256Of(text),
    bytes: new TextEncoder().encode(text),
  };
}

async function withCache(
  fn: (cache: CachedServeStorage, serve: FakeServe) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-storage-" });
  const serve = new FakeServe();
  try {
    await fn(
      new CachedServeStorage(
        join(dir, "datastore"),
        new ServeChunkStorage(serve),
        NO_SYNC,
      ),
      serve,
    );
  } finally {
    await removeTempDir(dir);
  }
}

Deno.test("storageNamespaceOf: the solo namespace is _default, a named one is itself", () => {
  assertEquals(storageNamespaceOf(""), "_default");
  assertEquals(storageNamespaceOf("_default"), "_default");
  assertEquals(storageNamespaceOf("team-a"), "team-a");
});

Deno.test("ServeChunkStorage: has, get and put go to serve for the namespace it is bound to", async () => {
  const serve = new FakeServe();
  const storage = new ServeChunkStorage(serve);
  const a = await chunk("a");
  const b = await chunk("b");
  serve.chunks.set(a.sha256, a.bytes);

  for (const namespace of ["", "_default"]) {
    assertEquals(
      await storage.has(namespace, [a.sha256, b.sha256], live()),
      new Set([a.sha256]),
    );
    assertEquals(await storage.get(namespace, a.sha256, live()), a.bytes);
    assertEquals(await storage.get(namespace, b.sha256, live()), null);
  }
  await storage.put("", b.sha256, b.bytes, live());
  assertEquals(serve.uploads, [{ sha256: b.sha256, partition: undefined }]);
  assertEquals(serve.requests.hasChunks, 2);
  assertEquals(serve.requests.getChunk, 4);
});

Deno.test("ServeChunkStorage: another namespace holds nothing and asks serve nothing", async () => {
  const serve = new FakeServe("team-a");
  const storage = new ServeChunkStorage(serve);
  const a = await chunk("a");
  serve.chunks.set(a.sha256, a.bytes);

  assertEquals(
    await storage.has("team-a", [a.sha256], live()),
    new Set([a.sha256]),
  );
  assertEquals(await storage.has("", [a.sha256], live()), new Set());
  assertEquals(await storage.has("team-b", [a.sha256], live()), new Set());
  assertEquals(await storage.get("_default", a.sha256, live()), null);
  await assertRejects(
    () => storage.put("team-b", a.sha256, a.bytes, live()),
    Error,
    "serves namespace team-a, not team-b",
  );
  assertEquals(serve.requests.hasChunks, 1);
  assertEquals(serve.requests.getChunk, 0);
  assertEquals(serve.requests.putChunk, 0);
});

Deno.test("ServeChunkStorage: has of no hashes asks serve nothing", async () => {
  const serve = new FakeServe();
  assertEquals(
    await new ServeChunkStorage(serve).has("", [], live()),
    new Set(),
  );
  assertEquals(serve.requests.hasChunks, 0);
});

Deno.test("ServeChunkStorage: an aborted signal is refused before any request", async () => {
  const serve = new FakeServe();
  const storage = new ServeChunkStorage(serve);
  const a = await chunk("a");
  await assertRejects(
    () => storage.has("", [a.sha256], aborted()),
    Error,
    "closing",
  );
  await assertRejects(
    () => storage.get("", a.sha256, aborted()),
    Error,
    "closing",
  );
  await assertRejects(
    () => storage.put("", a.sha256, a.bytes, aborted()),
    Error,
    "closing",
  );
  assertEquals(serve.requests, {
    changes: 0,
    partitionCommits: 0,
    postCommit: 0,
    hasChunks: 0,
    putChunk: 0,
    getChunk: 0,
  });
});

Deno.test("ServeChunkStorage: list and delete are refused as unsupported", async () => {
  const storage = new ServeChunkStorage(new FakeServe());
  const listed = await assertRejects(
    async () => {
      for await (const _ of storage.list("", live())) {
        // Never reached.
      }
    },
    ServeStorageUnsupportedError,
  );
  assertEquals(listed.code, SERVE_STORAGE_UNSUPPORTED_CODE);
  assertEquals(listed.method, "list");
  const deleted = await assertRejects(
    async () => storage.delete("", (await chunk("a")).sha256, live()),
    ServeStorageUnsupportedError,
  );
  assertEquals(deleted.code, "datastore_v3_serve_storage_unsupported");
  assertEquals(deleted.method, "delete");
});

Deno.test("ServeChunkStorage: list and delete honour an aborted signal first", async () => {
  const storage = new ServeChunkStorage(new FakeServe());
  await assertRejects(
    async () => {
      for await (const _ of storage.list("", aborted())) {
        // Never reached.
      }
    },
    Error,
    "closing",
  );
  await assertRejects(
    () => storage.delete("", "0".repeat(64), aborted()),
    Error,
    "closing",
  );
});

Deno.test("ServeChunkStorage: offers no touch, so a chunk store takes it", () => {
  const storage = new ServeChunkStorage(new FakeServe());
  assertEquals(storage.capabilities(), {
    maxChunkBytes: CHUNK_BYTES,
    touch: false,
  });
  assertEquals("touch" in storage, false);
  new ChunkStore(storage);
});

Deno.test("CachedServeStorage.get: a chunk read from serve is kept, and the next read asks serve nothing", async () => {
  await withCache(async (cache, serve) => {
    const a = await chunk("a");
    serve.chunks.set(a.sha256, a.bytes);

    assertEquals(await cache.get("_default", a.sha256, live()), a.bytes);
    assertEquals(serve.requests.getChunk, 1);
    serve.chunks.clear();
    assertEquals(await cache.get("_default", a.sha256, live()), a.bytes);
    assertEquals(serve.requests.getChunk, 1);
  });
});

Deno.test("CachedServeStorage.get: a chunk serve lacks is null and nothing is kept", async () => {
  await withCache(async (cache, serve) => {
    const a = await chunk("a");
    assertEquals(await cache.get("_default", a.sha256, live()), null);
    assertEquals(
      await cache.statChunks("_default", [a.sha256], live()),
      new Map(),
    );
    assertEquals(serve.requests.getChunk, 1);
  });
});

Deno.test("CachedServeStorage.has: the cache's and serve's, asking serve only for what the cache lacks", async () => {
  await withCache(async (cache, serve) => {
    const local = await chunk("local");
    const remote = await chunk("remote");
    const neither = await chunk("neither");
    await cache.put("_default", local.sha256, local.bytes, live());
    serve.chunks.set(remote.sha256, remote.bytes);

    assertEquals(
      await cache.has(
        "_default",
        [local.sha256, remote.sha256, neither.sha256],
        live(),
      ),
      new Set([local.sha256, remote.sha256]),
    );
    assertEquals(serve.hasAsked, [[remote.sha256, neither.sha256]]);

    assertEquals(
      await cache.has("_default", [local.sha256], live()),
      new Set([local.sha256]),
    );
    assertEquals(serve.requests.hasChunks, 1, "the cache held them all");
  });
});

Deno.test("CachedServeStorage.put: lands in the cache only", async () => {
  await withCache(async (cache, serve) => {
    const a = await chunk("a");
    await cache.put("_default", a.sha256, a.bytes, live());
    assertEquals(serve.requests.putChunk, 0);
    assertEquals(serve.chunks.size, 0);
    assertEquals(await cache.get("_default", a.sha256, live()), a.bytes);
    assertEquals(serve.requests.getChunk, 0);
  });
});

Deno.test("CachedServeStorage: list and delete are the cache's", async () => {
  await withCache(async (cache, serve) => {
    const a = await chunk("a");
    await cache.put("_default", a.sha256, a.bytes, live());
    const listed: string[] = [];
    for await (const stored of cache.list("_default", live())) {
      listed.push(stored.sha256);
    }
    assertEquals(listed, [a.sha256]);
    await cache.delete("_default", a.sha256, live());
    assertEquals(
      await cache.statChunks("_default", [a.sha256], live()),
      new Map(),
    );
    assertEquals(serve.requests.putChunk + serve.requests.getChunk, 0);
  });
});

Deno.test("ServeStorageUnsupportedError: names the method refused", () => {
  assertThrows(
    () => {
      throw new ServeStorageUnsupportedError("delete");
    },
    ServeStorageUnsupportedError,
    "no way to delete chunks",
  );
});

/** a remote whose reads wait on a gate, counting how many run at once */
function gatedRemote(
  chunks: ReadonlyMap<string, Uint8Array>,
  fail: ReadonlySet<string> = new Set(),
) {
  let inFlight = 0;
  const seen = { reads: 0, mostAtOnce: 0 };
  const gate = Promise.withResolvers<void>();
  const remote = {
    async get(_namespace: string, sha256: string): Promise<Uint8Array | null> {
      seen.reads++;
      seen.mostAtOnce = Math.max(seen.mostAtOnce, ++inFlight);
      try {
        await gate.promise;
        if (fail.has(sha256)) {
          throw new ServeUnreachableError(
            "http://serve.invalid",
            "never",
            new Error("request timed out"),
          );
        }
        return chunks.get(sha256) ?? null;
      } finally {
        inFlight--;
      }
    },
    has: () => Promise.resolve(new Set<string>()),
  } as unknown as DatastoreStorage;
  return { remote, seen, open: () => gate.resolve() };
}

async function withGatedCache(
  remote: DatastoreStorage,
  fn: (cache: CachedServeStorage) => Promise<void>,
  offline = false,
  now?: () => number,
) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-storage-" });
  try {
    await fn(
      new CachedServeStorage(join(dir, "datastore"), remote, {
        ...NO_SYNC,
        offline: () => offline,
        ...(now === undefined ? {} : { now }),
      }),
    );
  } finally {
    await removeTempDir(dir);
  }
}

Deno.test("CachedServeStorage.prefetch: fetches what the cache lacks, eight at a time, and later reads are local", async () => {
  const all = await Promise.all(
    Array.from({ length: 12 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const { remote, seen, open } = gatedRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
  );
  await withGatedCache(remote, async (cache) => {
    for (const held of all.slice(0, 2)) {
      await cache.put("_default", held.sha256, held.bytes, live());
    }
    const prefetched = cache.prefetch(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    await waitFor(() => seen.reads === 8, "eight reads in flight");
    open();
    await prefetched;
    assertEquals(seen, { reads: 10, mostAtOnce: 8 });
    for (const c of all) {
      assertEquals(await cache.get("_default", c.sha256, live()), c.bytes);
    }
    assertEquals(seen.reads, 10, "every read after the prefetch was local");
  });
});

Deno.test("CachedServeStorage.prefetch: a chunk it cannot fetch is left for its read, the rest are kept", async () => {
  const [good, bad] = await Promise.all([chunk("good"), chunk("bad")]);
  const { remote, seen, open } = gatedRemote(
    new Map([[good.sha256, good.bytes], [bad.sha256, bad.bytes]]),
    new Set([bad.sha256]),
  );
  open();
  await withGatedCache(remote, async (cache) => {
    await cache.prefetch("_default", [good.sha256, bad.sha256], live());
    assertEquals(seen.reads, 2);
    const held = await cache.statChunks(
      "_default",
      [good.sha256, bad.sha256],
      live(),
    );
    assertEquals([...held.keys()], [good.sha256]);
  });
});

Deno.test("CachedServeStorage.prefetch: an offline checkout fetches nothing", async () => {
  const [a, b] = await Promise.all([chunk("a"), chunk("b")]);
  const { remote, seen, open } = gatedRemote(
    new Map([[a.sha256, a.bytes], [b.sha256, b.bytes]]),
  );
  open();
  await withGatedCache(remote, async (cache) => {
    await cache.prefetch("_default", [a.sha256, b.sha256], live());
    assertEquals(seen.reads, 0);
  }, true);
});

Deno.test("CachedServeStorage.prefetch: stops when serve is unreachable, so a hung serve costs one timeout, not one per chunk", async () => {
  const all = await Promise.all(
    Array.from({ length: 20 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const { remote, seen, open } = gatedRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    new Set(all.map((c) => c.sha256)),
  );
  open();
  await withGatedCache(remote, async (cache) => {
    await cache.prefetch("_default", all.map((c) => c.sha256), live());
    assertEquals(seen.reads, 8, "only the reads already in flight");
  });
});

/** a remote answering each chunk from a script of outcomes, one per read */
function scriptedRemote(
  chunks: ReadonlyMap<string, Uint8Array>,
  outcome: (sha256: string, read: number) => Error | undefined,
) {
  const reads = new Map<string, number>();
  let inFlight = 0;
  const seen = { reads: 0, mostAtOnce: 0 };
  const remote = {
    async get(_namespace: string, sha256: string): Promise<Uint8Array | null> {
      seen.reads++;
      seen.mostAtOnce = Math.max(seen.mostAtOnce, ++inFlight);
      const read = (reads.get(sha256) ?? 0) + 1;
      reads.set(sha256, read);
      try {
        await Promise.resolve();
        const error = outcome(sha256, read);
        if (error !== undefined) throw error;
        return chunks.get(sha256) ?? null;
      } finally {
        inFlight--;
      }
    },
    has: () => Promise.resolve(new Set<string>()),
  } as unknown as DatastoreStorage;
  return { remote, seen };
}

Deno.test("CachedServeStorage.prefetch: one chunk it cannot fetch never stops the rest (swamp-club#5083)", async () => {
  const all = await Promise.all(
    Array.from({ length: 40 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const bad = all[0].sha256;
  const { remote, seen } = scriptedRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    (sha256) => sha256 === bad ? new Error("bad chunk") : undefined,
  );
  await withGatedCache(remote, async (cache) => {
    const report = await cache.prefetch(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    assertEquals(report, { requested: 40, fetched: 39, retries: 0, failed: 1 });
    const held = await cache.statChunks(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    assertEquals(held.size, 39);
    assertEquals(seen.mostAtOnce <= 8, true, "never more than eight at once");
  });
});

Deno.test("CachedServeStorage.prefetch: a chunk serve refused with 429 is tried again (swamp-club#5083)", async () => {
  const all = await Promise.all(
    Array.from({ length: 12 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const { remote } = scriptedRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    (_sha256, read) =>
      read === 1
        ? new ServeRateLimitedError("rate_limited", "chunk slots full", 0)
        : undefined,
  );
  await withGatedCache(remote, async (cache) => {
    const report = await cache.prefetch(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    assertEquals(report, {
      requested: 12,
      fetched: 12,
      retries: 12,
      failed: 0,
    });
  });
});

Deno.test("CachedServeStorage.prefetch: an unreachable serve stops it at once (swamp-club#5083)", async () => {
  const all = await Promise.all(
    Array.from({ length: 30 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const { remote, seen } = scriptedRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    () =>
      new ServeUnreachableError(
        "http://serve.invalid",
        "never",
        new Error("connection refused"),
      ),
  );
  await withGatedCache(remote, async (cache) => {
    await cache.prefetch("_default", all.map((c) => c.sha256), live());
    assertEquals(seen.reads <= 8, true, "only the reads already in flight");
  });
});

/** a remote with a batch read: defers past `perCall`, answers `undecided` as such */
function batchRemote(
  chunks: ReadonlyMap<string, Uint8Array>,
  options: {
    perCall?: number;
    undecided?: ReadonlySet<string>;
    batch?: boolean;
  } = {},
) {
  const seen = { batches: 0, singles: 0 };
  const remote = {
    getMany(_namespace: string, hashes: readonly string[]) {
      if (options.batch === false) return Promise.resolve(undefined);
      seen.batches++;
      const cap = options.perCall ?? hashes.length;
      const out = new Map<string, Uint8Array>();
      const undecided: string[] = [];
      const deferred: string[] = [];
      const missing: string[] = [];
      for (const hash of hashes) {
        if (options.undecided?.has(hash)) undecided.push(hash);
        else if (!chunks.has(hash)) missing.push(hash);
        else if (out.size >= cap) deferred.push(hash);
        else out.set(hash, chunks.get(hash)!);
      }
      return Promise.resolve({ chunks: out, missing, undecided, deferred });
    },
    get(_namespace: string, sha256: string): Promise<Uint8Array | null> {
      seen.singles++;
      return Promise.resolve(chunks.get(sha256) ?? null);
    },
    has: () => Promise.resolve(new Set<string>()),
  } as unknown as DatastoreStorage;
  return { remote, seen };
}

Deno.test("CachedServeStorage.prefetch: reads many chunks per request when serve has a batch read, and refetches deferred ones (swamp-club#5103)", async () => {
  const all = await Promise.all(
    Array.from({ length: 300 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const { remote, seen } = batchRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    { perCall: 100 },
  );
  await withGatedCache(remote, async (cache) => {
    const report = await cache.prefetch(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    assertEquals(report.fetched, 300);
    assertEquals(report.failed, 0);
    assertEquals(seen.singles, 0, "no chunk was read on its own");
    assertEquals(seen.batches <= 6, true, `${seen.batches} batch requests`);
    const held = await cache.statChunks(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    assertEquals(held.size, 300);
  });
});

Deno.test("CachedServeStorage.prefetch: a chunk a batch could not decide is read on its own (swamp-club#5103)", async () => {
  const all = await Promise.all(
    Array.from({ length: 20 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const undecided = new Set(all.slice(0, 3).map((c) => c.sha256));
  const { remote, seen } = batchRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    { undecided },
  );
  await withGatedCache(remote, async (cache) => {
    const report = await cache.prefetch(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    assertEquals(report.fetched, 20);
    assertEquals(seen.singles, 3);
  });
});

Deno.test("CachedServeStorage.prefetch: a batch reply that only defers falls back to single reads instead of asking again (swamp-club#5108)", async () => {
  const all = await Promise.all(
    Array.from({ length: 20 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const { remote, seen } = batchRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    { perCall: 0 },
  );
  await withGatedCache(remote, async (cache) => {
    const report = await cache.prefetch(
      "_default",
      all.map((c) => c.sha256),
      AbortSignal.timeout(10_000),
    );
    assertEquals(report.fetched, 20);
    assertEquals(seen.batches, 1, "the deferring batch is not asked again");
    assertEquals(seen.singles, 20);
  });
});

Deno.test("CachedServeStorage.prefetch: a serve without a batch read is read one chunk at a time (swamp-club#5103)", async () => {
  const all = await Promise.all(
    Array.from({ length: 12 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const { remote, seen } = batchRemote(
    new Map(all.map((c) => [c.sha256, c.bytes])),
    { batch: false },
  );
  await withGatedCache(remote, async (cache) => {
    const report = await cache.prefetch(
      "_default",
      all.map((c) => c.sha256),
      live(),
    );
    assertEquals(report.fetched, 12);
    assertEquals(seen.singles, 12);
  });
});

Deno.test("ServeChunkStorage.getMany: undefined for another namespace, a serve without the feature, or one that refuses the route (swamp-club#5103)", async () => {
  const a = "a".repeat(64);
  const batch = {
    chunks: new Map(),
    missing: [a],
    undecided: [],
    deferred: [],
  };
  const client = (takes: boolean, fail?: Error) => ({
    namespace: "_default",
    hasChunks: () => Promise.resolve(new Set<string>()),
    getChunk: () => Promise.resolve(null),
    putChunk: () => Promise.resolve(),
    takesChunkBatch: () => takes,
    getChunks: () => fail ? Promise.reject(fail) : Promise.resolve(batch),
  });
  const of = (c: ReturnType<typeof client>) =>
    new ServeChunkStorage(
      c as unknown as ConstructorParameters<typeof ServeChunkStorage>[0],
    );
  assertEquals(await of(client(true)).getMany("_default", [a], live()), batch);
  assertEquals(await of(client(true)).getMany("other", [a], live()), undefined);
  assertEquals(
    await of(client(false)).getMany("_default", [a], live()),
    undefined,
  );
  assertEquals(
    await of(client(true, new ChunkBatchUnsupportedError("http://s")))
      .getMany("_default", [a], live()),
    undefined,
  );
});

Deno.test("CachedServeStorage.prefetch: an unreachable serve stops batch reads at once; a 429 is retried; a failed batch's chunks are read one at a time (swamp-club#5103)", async () => {
  const all = await Promise.all(
    Array.from({ length: 10 }, (_, i) => chunk(`chunk-${i}`)),
  );
  const chunks = new Map(all.map((c) => [c.sha256, c.bytes]));
  const remoteWith = (fail: (call: number) => Error | undefined) => {
    const seen = { batches: 0, singles: 0 };
    const remote = {
      getMany(_namespace: string, hashes: readonly string[]) {
        seen.batches++;
        const error = fail(seen.batches);
        if (error !== undefined) return Promise.reject(error);
        return Promise.resolve({
          chunks: new Map(hashes.map((h) => [h, chunks.get(h)!])),
          missing: [],
          undecided: [],
          deferred: [],
        });
      },
      get(_namespace: string, sha256: string) {
        seen.singles++;
        return Promise.resolve(chunks.get(sha256) ?? null);
      },
      has: () => Promise.resolve(new Set<string>()),
    } as unknown as DatastoreStorage;
    return { remote, seen };
  };
  const hashes = all.map((c) => c.sha256);

  const unreachable = remoteWith(() =>
    new ServeUnreachableError("http://s", "never", new Error("down"))
  );
  await withGatedCache(unreachable.remote, async (cache) => {
    const report = await cache.prefetch("_default", hashes, live());
    assertEquals(report.fetched, 0);
    assertEquals(unreachable.seen.batches, 1);
    assertEquals(unreachable.seen.singles, 0, "nothing read singly after");
  });

  const limited = remoteWith((call) =>
    call === 1
      ? new ServeRateLimitedError("rate_limited", "slots full", 0)
      : undefined
  );
  await withGatedCache(limited.remote, async (cache) => {
    const report = await cache.prefetch("_default", hashes, live());
    assertEquals(report.fetched, 10);
    assertEquals(report.retries, 1);
  });

  const broken = remoteWith((call) =>
    call === 1 ? new Error("bad batch") : undefined
  );
  await withGatedCache(broken.remote, async (cache) => {
    const report = await cache.prefetch("_default", hashes, live());
    assertEquals(report.fetched, 10);
    assertEquals(broken.seen.singles, 10, "the failed batch was read singly");
  });
});

async function cached(cache: CachedServeStorage, sha256: string) {
  return (await cache.statChunks("_default", [sha256], live())).has(sha256);
}

Deno.test("CachedServeStorage.releaseFetched: drops what it read from serve, never a chunk this checkout stored (swamp-club#4457)", async () => {
  await withCache(async (cache, serve) => {
    const fetched = await chunk("fetched");
    const ownPut = await chunk("own put");
    const ownStaged = await chunk("own staged");
    const fetchedThenStored = await chunk("fetched, then stored");
    for (const c of [fetched, fetchedThenStored]) {
      serve.chunks.set(c.sha256, c.bytes);
      await cache.get("_default", c.sha256, live());
    }
    await cache.put("_default", ownPut.sha256, ownPut.bytes, live());
    const stage = cache.stageChunks("_default");
    await stage.put(ownStaged.sha256, ownStaged.bytes, live());
    await stage.put(fetchedThenStored.sha256, fetchedThenStored.bytes, live());
    await stage.commit(live());

    await cache.releaseFetched(live());
    assertEquals(await cached(cache, fetched.sha256), false);
    assertEquals(await cached(cache, ownPut.sha256), true);
    assertEquals(await cached(cache, ownStaged.sha256), true);
    assertEquals(await cached(cache, fetchedThenStored.sha256), true);

    // serve still holds what was dropped, so the next read fetches it again
    assertEquals(
      await cache.get("_default", fetched.sha256, live()),
      fetched.bytes,
    );
    assertEquals(serve.requests.getChunk, 3);
  });
});

Deno.test("CachedServeStorage.releaseFetched: a fetched chunk this checkout then writes with the same bytes survives release (swamp-club#4457)", async () => {
  await withCache(async (cache, serve) => {
    const bytes = new TextEncoder().encode(
      "the same bytes, fetched then written",
    );
    const sha256 = await sha256Of("the same bytes, fetched then written");
    serve.chunks.set(sha256, bytes);
    await cache.get("_default", sha256, live());

    // the write finds the bytes present and touches the chunk, not puts it
    const ref = await new ChunkStore(cache).write(
      SOLO_NAMESPACE,
      bytes,
      live(),
    );
    assertEquals(ref.sha256, sha256);

    await cache.releaseFetched(live());
    assertEquals(await cached(cache, sha256), true);
  });
});

Deno.test("CachedServeStorage.releaseFetched: a plain put after a fetch survives release (swamp-club#4457)", async () => {
  await withCache(async (cache, serve) => {
    const c = await chunk("put after a fetch");
    serve.chunks.set(c.sha256, c.bytes);
    await cache.get("_default", c.sha256, live());
    await cache.put("_default", c.sha256, c.bytes, live());

    await cache.releaseFetched(live());
    assertEquals(await cached(cache, c.sha256), true);
  });
});

Deno.test("CachedServeStorage.get: a chunk a batch reported missing is not asked for again until the page releases (swamp-club#5219)", async () => {
  const present = await chunk("present");
  const absent = await chunk("absent");
  const { remote, seen } = batchRemote(
    new Map([[present.sha256, present.bytes]]),
  );
  await withGatedCache(remote, async (cache) => {
    const report = await cache.prefetch(
      "_default",
      [present.sha256, absent.sha256],
      live(),
    );
    assertEquals(report.missing, 1);
    assertEquals(await cache.get("_default", absent.sha256, live()), null);
    assertEquals(await cache.get("_default", absent.sha256, live()), null);
    assertEquals(seen.singles, 0, "no single read of a reported-missing chunk");

    await cache.releaseFetched(live());
    assertEquals(await cache.get("_default", absent.sha256, live()), null);
    assertEquals(seen.singles, 1, "the next page asks serve again");
  });
});

Deno.test("CachedServeStorage.get: a missing report older than its memory is asked again, and a chunk that has since appeared is read (swamp-club#5219)", async () => {
  const late = await chunk("late");
  const held = new Map<string, Uint8Array>();
  const { remote, seen } = batchRemote(held);
  let now = 1_000_000;
  await withGatedCache(
    remote,
    async (cache) => {
      await cache.prefetch("_default", [late.sha256], live());
      held.set(late.sha256, late.bytes);
      now += MISSING_CHUNK_MEMORY_MS - 1;
      assertEquals(await cache.get("_default", late.sha256, live()), null);
      assertEquals(seen.singles, 0);

      now += 1;
      assertEquals(
        await cache.get("_default", late.sha256, live()),
        late.bytes,
      );
      assertEquals(seen.singles, 1);
    },
    false,
    () => now,
  );
});
