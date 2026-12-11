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
import { createInMemoryRemote } from "../../../../packages/testing/in_memory_remote.ts";
import type { DatastoreStorage } from "../../../domain/datastore/datastore_storage.ts";
import type { WritableDatastoreControlPlaneStore } from "../../../domain/datastore/control_plane_store.ts";
import {
  ensureReplicaIdentity,
  REPLICA_NAMESPACE,
  ReplicaBridge,
  ReplicaBridgeError,
} from "./replica_bridge.ts";

const signal = () => AbortSignal.timeout(10_000);

interface Rig {
  readonly storage: DatastoreStorage;
  readonly controlPlane: WritableDatastoreControlPlaneStore;
  readonly ops: string[];
  failPutAfter(count: number): void;
  setChunkBytes(bytes: number): void;
}

function rig(): Rig {
  const remote = createInMemoryRemote({ controlPlane: true, storage: true });
  const inner = remote.storage!() as unknown as DatastoreStorage;
  const cp = remote
    .datastoreControlPlaneStore!() as unknown as WritableDatastoreControlPlaneStore;
  const ops: string[] = [];
  let failAfter: number | undefined;
  let chunkBytes: number | undefined;
  const storage: DatastoreStorage = {
    contract: inner.contract,
    capabilities: () => ({
      ...inner.capabilities(),
      ...(chunkBytes !== undefined ? { maxChunkBytes: chunkBytes } : {}),
    }),
    has: (ns, hashes, s) => inner.has(ns, hashes, s),
    get: (ns, sha, s) => inner.get(ns, sha, s),
    list: (ns, s) => inner.list(ns, s),
    put: (ns, sha, bytes, s) => {
      if (failAfter !== undefined && failAfter-- <= 0) {
        return Promise.reject(new Error("storage refused the put"));
      }
      ops.push(`put ${ns}`);
      return inner.put(ns, sha, bytes, s);
    },
    delete: (ns, sha, s) => {
      ops.push(`delete ${ns}`);
      return inner.delete(ns, sha, s);
    },
  };
  const controlPlane: WritableDatastoreControlPlaneStore = {
    get: (key, o) => cp.get(key, o),
    list: (prefix) => cp.list(prefix),
    putIfAbsent: (key, data) => cp.putIfAbsent(key, data),
    put: (key, data) => {
      ops.push(`record ${key}`);
      return cp.put(key, data);
    },
    delete: (key) => {
      ops.push(`unrecord ${key}`);
      return cp.delete(key);
    },
  };
  return {
    storage,
    controlPlane,
    ops,
    failPutAfter: (count) => failAfter = count,
    setChunkBytes: (bytes) => chunkBytes = bytes,
  };
}

async function withDirs(
  fn: (a: string, b: string) => Promise<void>,
): Promise<void> {
  const a = await Deno.makeTempDir({ prefix: "swamp-bridge-a-" });
  const b = await Deno.makeTempDir({ prefix: "swamp-bridge-b-" });
  try {
    await fn(a, b);
  } finally {
    for (const dir of [a, b]) {
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    }
  }
}

async function writeReplicaFile(
  root: string,
  fence: number,
  rel: string,
  bytes: Uint8Array,
): Promise<void> {
  const path = join(
    root,
    "_litestream",
    String(fence).padStart(12, "0"),
    ...rel.split("/"),
  );
  await Deno.mkdir(join(path, ".."), { recursive: true });
  await Deno.writeFile(path, bytes);
}

function readReplicaFile(root: string, fence: number, rel: string) {
  return Deno.readFile(
    join(
      root,
      "_litestream",
      String(fence).padStart(12, "0"),
      ...rel.split("/"),
    ),
  );
}

const bytesOf = (size: number, seed: number) =>
  Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed) % 251);

Deno.test("ReplicaBridge: ships every chunk before the record that names it, and another machine hydrates the same bytes", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    const file = bytesOf(5000, 1);
    await writeReplicaFile(
      a,
      1,
      "ltx/0/0000000000000001-0000000000000002.ltx",
      file,
    );
    await new ReplicaBridge(r, a).ship(1, signal());
    const record = r.ops.findIndex((op) => op.startsWith("record "));
    assert(record > 0, `a record after its chunks: ${r.ops.join(", ")}`);
    assert(
      r.ops.slice(0, record).every((op) => op === `put ${REPLICA_NAMESPACE}`),
    );
    await new ReplicaBridge(r, b).hydrate(1, signal());
    assertEquals(
      await readReplicaFile(
        b,
        1,
        "ltx/0/0000000000000001-0000000000000002.ltx",
      ),
      file,
    );
  });
});

Deno.test("ReplicaBridge: a file larger than the storage's chunk size is split, and joined on hydrate", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    r.setChunkBytes(1000);
    const file = bytesOf(4321, 2);
    await writeReplicaFile(
      a,
      1,
      "ltx/9/0000000000000001-0000000000000009.ltx",
      file,
    );
    await new ReplicaBridge(r, a).ship(1, signal());
    assertEquals(r.ops.filter((op) => op.startsWith("put ")).length, 5);
    await new ReplicaBridge(r, b).hydrate(1, signal());
    assertEquals(
      await readReplicaFile(
        b,
        1,
        "ltx/9/0000000000000001-0000000000000009.ltx",
      ),
      file,
    );
  });
});

Deno.test("ReplicaBridge: a failed upload leaves no record, and the next ship completes it", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    r.setChunkBytes(1000);
    await writeReplicaFile(
      a,
      1,
      "ltx/0/0000000000000001-0000000000000001.ltx",
      bytesOf(2500, 3),
    );
    r.failPutAfter(1);
    const bridge = new ReplicaBridge(r, a);
    await assertRejects(() => bridge.ship(1, signal()), Error, "refused");
    assertEquals(r.ops.filter((op) => op.startsWith("record ")), []);
    r.failPutAfter(Infinity);
    await bridge.ship(1, signal());
    await new ReplicaBridge(r, b).hydrate(1, signal());
    assertEquals(
      await readReplicaFile(
        b,
        1,
        "ltx/0/0000000000000001-0000000000000001.ltx",
      ),
      bytesOf(2500, 3),
    );
  });
});

Deno.test("ReplicaBridge: hydrate refuses a chunk that does not match its hash", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    await writeReplicaFile(
      a,
      1,
      "ltx/0/0000000000000001-0000000000000001.ltx",
      bytesOf(100, 4),
    );
    await new ReplicaBridge(r, a).ship(1, signal());
    for await (const chunk of r.storage.list(REPLICA_NAMESPACE, signal())) {
      await r.storage.put(
        REPLICA_NAMESPACE,
        chunk.sha256,
        bytesOf(100, 9),
        signal(),
      );
    }
    await assertRejects(
      () => new ReplicaBridge(r, b).hydrate(1, signal()),
      Error,
      "missing or damaged",
    );
  });
});

Deno.test("ReplicaBridge: a file Litestream compacted away goes only once a shipped snapshot covers it", async () => {
  await withDirs(async (a) => {
    const r = rig();
    const bridge = new ReplicaBridge(r, a);
    const old = "ltx/0/0000000000000001-0000000000000003.ltx";
    await writeReplicaFile(a, 1, old, bytesOf(10, 5));
    await bridge.ship(1, signal());
    await Deno.remove(
      join(
        a,
        "_litestream",
        "000000000001",
        "ltx",
        "0",
        "0000000000000001-0000000000000003.ltx",
      ),
    );
    await bridge.ship(1, signal());
    assertEquals(
      r.ops.filter((op) => op.startsWith("unrecord ")),
      [],
      "no snapshot yet: kept",
    );
    // compacted away too, but newer than any snapshot: kept
    const newer = "ltx/0/0000000000000005-0000000000000005.ltx";
    await writeReplicaFile(a, 1, newer, bytesOf(10, 10));
    await bridge.ship(1, signal());
    await Deno.remove(
      join(
        a,
        "_litestream",
        "000000000001",
        "ltx",
        "0",
        "0000000000000005-0000000000000005.ltx",
      ),
    );
    await writeReplicaFile(
      a,
      1,
      "ltx/9/0000000000000001-0000000000000004.ltx",
      bytesOf(20, 6),
    );
    await bridge.ship(1, signal());
    assertEquals(
      r.ops.filter((op) => op.startsWith("unrecord ")),
      [`unrecord replica/lineages/000000000001/${old}`],
    );
  });
});

Deno.test("ReplicaBridge: removing a lineage drops each record before its chunks, then the local copy", async () => {
  await withDirs(async (a) => {
    const r = rig();
    const bridge = new ReplicaBridge(r, a);
    await writeReplicaFile(
      a,
      1,
      "ltx/0/0000000000000001-0000000000000001.ltx",
      bytesOf(10, 7),
    );
    await writeReplicaFile(
      a,
      2,
      "ltx/0/0000000000000002-0000000000000002.ltx",
      bytesOf(10, 8),
    );
    await bridge.ship(1, signal());
    await bridge.ship(2, signal());
    const paths = bridge.pathStore();
    assertEquals(await paths.list(signal()), ["000000000001", "000000000002"]);
    r.ops.length = 0;
    await paths.removePath("000000000001", signal());
    assertEquals(r.ops, [
      "unrecord replica/lineages/000000000001/ltx/0/0000000000000001-0000000000000001.ltx",
      `delete ${REPLICA_NAMESPACE}`,
    ]);
    assertEquals(await paths.list(signal()), ["000000000002"]);
    await assertRejects(() =>
      Deno.stat(join(a, "_litestream", "000000000001"))
    );
    await assertRejects(
      () => paths.removePath("1", signal()),
      Error,
      "12 digits",
    );
  });
});

Deno.test("ensureReplicaIdentity: processes that race to make the identity all read the one that won", async () => {
  const r = rig();
  const ids = await Promise.all(
    Array.from({ length: 8 }, () => ensureReplicaIdentity(r.controlPlane)),
  );
  assertEquals(new Set(ids).size, 1);
  assertEquals(await ensureReplicaIdentity(r.controlPlane), ids[0]);
});

Deno.test("ReplicaBridge: removing a lineage keeps a chunk another lineage's file still names", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    const bridge = new ReplicaBridge(r, a);
    const same = bytesOf(300, 11);
    const rel = "ltx/0/0000000000000001-0000000000000001.ltx";
    await writeReplicaFile(a, 1, rel, same);
    await writeReplicaFile(a, 2, rel, same);
    await bridge.ship(1, signal());
    await bridge.ship(2, signal());
    r.ops.length = 0;
    await bridge.pathStore().removePath("000000000001", signal());
    assertEquals(
      r.ops.filter((op) => op.startsWith("delete ")),
      [],
      "the shared chunk is kept",
    );
    await new ReplicaBridge(r, b).hydrate(2, signal());
    assertEquals(await readReplicaFile(b, 2, rel), same);
  });
});

Deno.test("ReplicaBridge: dropping a compacted file keeps the chunk the covering snapshot shares with it", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    const bridge = new ReplicaBridge(r, a);
    const pages = bytesOf(500, 12);
    const old = "ltx/0/0000000000000001-0000000000000003.ltx";
    const snapshot = "ltx/9/0000000000000001-0000000000000004.ltx";
    await writeReplicaFile(a, 1, old, pages);
    await bridge.ship(1, signal());
    await Deno.remove(
      join(a, "_litestream", "000000000001", ...old.split("/")),
    );
    await writeReplicaFile(a, 1, snapshot, pages);
    await bridge.ship(1, signal());
    assert(
      r.ops.includes(`unrecord replica/lineages/000000000001/${old}`),
      "the covered file's record is dropped",
    );
    await new ReplicaBridge(r, b).hydrate(1, signal());
    assertEquals(await readReplicaFile(b, 1, snapshot), pages);
  });
});

function racingRig(): Rig & { onFirstRead(hook: () => Promise<void>): void } {
  const base = rig();
  let hook: (() => Promise<void>) | undefined;
  const once = async () => {
    const run = hook;
    hook = undefined;
    await run?.();
  };
  return {
    ...base,
    storage: {
      ...base.storage,
      has: async (ns, hashes, s) => {
        await once();
        return await base.storage.has(ns, hashes, s);
      },
      get: async (ns, sha, s) => {
        await once();
        return await base.storage.get(ns, sha, s);
      },
    },
    onFirstRead: (h) => hook = h,
  };
}

Deno.test("ReplicaBridge: a file dropped as covered while a check runs is not reported missing, nor fails a hydrate", async () => {
  await withDirs(async (a, b) => {
    const r = racingRig();
    const rel = "ltx/0/0000000000000001-0000000000000001.ltx";
    const keep = "ltx/9/0000000000000001-0000000000000002.ltx";
    await writeReplicaFile(a, 1, rel, bytesOf(200, 13));
    await writeReplicaFile(a, 1, keep, bytesOf(200, 14));
    const bridge = new ReplicaBridge(r, a);
    await bridge.ship(1, signal());
    // a concurrent drop: the record goes first, then its chunk
    const drop = async () => {
      const key = `replica/lineages/000000000001/${rel}`;
      const record = JSON.parse(
        new TextDecoder().decode((await r.controlPlane.get(key))!),
      ) as { chunks: string[] };
      await r.controlPlane.delete(key);
      for (const chunk of record.chunks) {
        await r.storage.delete(REPLICA_NAMESPACE, chunk, signal());
      }
    };
    r.onFirstRead(drop);
    assertEquals(await bridge.missingChunks(1, signal()), undefined);

    await writeReplicaFile(a, 1, rel, bytesOf(200, 13));
    await new ReplicaBridge(r, a).ship(1, signal());
    r.onFirstRead(drop);
    await new ReplicaBridge(r, b).hydrate(1, signal());
    assertEquals(await readReplicaFile(b, 1, keep), bytesOf(200, 14));
  });
});

Deno.test("ReplicaBridge: a snapshot too large for one sync's deadline ships over several, every sync confirming its level-0 files, and no chunk is put twice", async () => {
  await withDirs(async (a, b) => {
    const base = rig();
    base.setChunkBytes(100);
    let cut: AbortController | undefined;
    let putsBeforeCut = 0;
    const putHashes: string[] = [];
    const r: Rig = {
      ...base,
      storage: {
        ...base.storage,
        put: async (ns, sha, bytes, s) => {
          s.throwIfAborted();
          await base.storage.put(ns, sha, bytes, s);
          putHashes.push(sha);
          // the deadline arrives after a few puts of each sync
          if (--putsBeforeCut <= 0) cut?.abort(new Error("deadline"));
        },
      },
    };
    const bridge = new ReplicaBridge(r, a);
    // its TXID is also in a level-0 file, so deferring it loses nothing
    const snapshot = "ltx/9/0000000000000001-0000000000000001.ltx";
    await writeReplicaFile(a, 1, snapshot, bytesOf(1000, 21));
    let syncs = 0;
    for (let txid = 1; txid <= 12; txid++) {
      const l0 = `ltx/0/${String(txid).padStart(16, "0")}-${
        String(txid).padStart(16, "0")
      }.ltx`;
      await writeReplicaFile(a, 1, l0, bytesOf(50, txid));
      cut = new AbortController();
      putsBeforeCut = 3;
      // every sync confirms: its level-0 file lands though the snapshot does not
      await bridge.ship(1, cut.signal);
      syncs++;
      assert(
        (await r.controlPlane.list("replica/lineages/000000000001/ltx/0/"))
          .length === txid,
        `sync ${syncs} shipped its level-0 file`,
      );
      if (
        await r.controlPlane.get(`replica/lineages/000000000001/${snapshot}`)
      ) {
        break;
      }
    }
    assert(
      await r.controlPlane.get(`replica/lineages/000000000001/${snapshot}`),
      "the snapshot shipped within the syncs",
    );
    assertEquals(
      putHashes.length,
      new Set(putHashes).size,
      "an interrupted upload resumes rather than putting chunks again",
    );
    await new ReplicaBridge(r, b).hydrate(1, signal());
    assertEquals(await readReplicaFile(b, 1, snapshot), bytesOf(1000, 21));
  });
});

Deno.test("ReplicaBridge: hydrate refuses a record whose name would leave the lineage, writing nothing", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    await writeReplicaFile(
      a,
      1,
      "ltx/0/0000000000000001-0000000000000001.ltx",
      bytesOf(10, 30),
    );
    await new ReplicaBridge(r, a).ship(1, signal());
    const record = (await r.controlPlane.get(
      "replica/lineages/000000000001/ltx/0/0000000000000001-0000000000000001.ltx",
    ))!;
    for (
      const planted of [
        "ltx/..\\..\\..\\escaped.ltx",
        "C:/escaped.ltx",
        "ltx/./x.ltx",
      ]
    ) {
      const key = `replica/lineages/000000000002/${planted}`;
      await r.controlPlane.put(key, record);
      await assertRejects(
        () => new ReplicaBridge(r, b).hydrate(2, signal()),
        Error,
        "names no file",
      );
      await r.controlPlane.delete(key);
    }
    const written: string[] = [];
    for await (const e of Deno.readDir(b)) written.push(e.name);
    assertEquals(written, [], "nothing was written");
  });
});

Deno.test({
  name:
    "ReplicaBridge: a file shipped before is not read again by a later sync, in this process or the next",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withDirs(async (a) => {
      const r = rig();
      const rel = "ltx/9/0000000000000001-0000000000000005.ltx";
      await writeReplicaFile(a, 1, rel, bytesOf(400, 40));
      await new ReplicaBridge(r, a).ship(1, signal());
      const path = join(a, "_litestream", "000000000001", ...rel.split("/"));
      const { mtime } = await Deno.stat(path);
      // before the chmod: Deno 2.9.9 opens the file to set its times
      await Deno.utime(path, mtime!, mtime!);
      await Deno.chmod(path, 0o000);
      try {
        // a read would now fail: both ships skip it by its size and mtime
        await new ReplicaBridge(r, a).ship(1, signal());
      } finally {
        await Deno.chmod(path, 0o644);
      }
    });
  },
});

Deno.test("ReplicaBridge: a record naming a chunk that is not a hash is refused, and never reaches storage", async () => {
  await withDirs(async (a, b) => {
    const r = rig();
    const key = "replica/lineages/000000000003/ltx/0/x.ltx";
    await r.controlPlane.put(
      key,
      new TextEncoder().encode(JSON.stringify({
        v: 1,
        size: 1,
        sha256: "0".repeat(64),
        chunks: ["../_default/" + "a".repeat(64)],
      })),
    );
    await assertRejects(
      () => new ReplicaBridge(r, b).hydrate(3, signal()),
      Error,
      "not readable",
    );
    r.ops.length = 0;
    await assertRejects(
      () =>
        new ReplicaBridge(r, a).pathStore().removePath(
          "000000000003",
          signal(),
        ),
      Error,
      "not readable",
    );
    assertEquals(r.ops.filter((op) => op.startsWith("delete ")), []);
  });
});

Deno.test("ReplicaBridge: a file whose record would exceed the 64 KiB control-plane limit is refused before any chunk is put", async () => {
  await withDirs(async (a) => {
    const r = rig();
    r.setChunkBytes(64);
    // about 19,000 chunks: a record naming them all is far over 64 KiB
    await writeReplicaFile(
      a,
      1,
      "ltx/9/0000000000000001-0000000000000002.ltx",
      bytesOf(1_200_000, 50),
    );
    await assertRejects(
      () => new ReplicaBridge(r, a).ship(1, signal()),
      Error,
      "too small to replicate a file of 1200000 bytes",
    );
    assertEquals(r.ops.filter((op) => op.startsWith("put ")), []);
    assertEquals(r.ops.filter((op) => op.startsWith("record ")), []);
  });
});

Deno.test("ReplicaBridge: an abort among later levels is unconfirmed while an unshipped file holds TXIDs no shipped file does", async () => {
  await withDirs(async (a) => {
    const base = rig();
    base.setChunkBytes(100);
    let cut: AbortController | undefined;
    const r: Rig = {
      ...base,
      storage: {
        ...base.storage,
        put: async (ns, sha, bytes, s) => {
          s.throwIfAborted();
          await base.storage.put(ns, sha, bytes, s);
          cut?.abort(new Error("deadline"));
        },
      },
    };
    // after an outage, TXIDs 1-5 left level 0 for this unshipped level-1 file
    await writeReplicaFile(
      a,
      1,
      "ltx/1/0000000000000001-0000000000000005.ltx",
      bytesOf(1000, 7),
    );
    await writeReplicaFile(
      a,
      1,
      "ltx/0/0000000000000006-0000000000000006.ltx",
      bytesOf(50, 6),
    );
    cut = new AbortController();
    // the level-0 file lands, then the deadline cuts the level-1 upload
    await assertRejects(() => new ReplicaBridge(r, a).ship(1, cut!.signal));
    assertEquals(
      (await r.controlPlane.list("replica/lineages/000000000001/")).length,
      1,
    );
    // the next sync, uncut, ships the level-1 file and confirms
    cut = undefined;
    await new ReplicaBridge(r, a).ship(1, signal());
    assertEquals(
      (await r.controlPlane.list("replica/lineages/000000000001/")).length,
      2,
    );
  });
});

Deno.test("ReplicaBridge: a record that is not JSON is unreadable, not a passing error", async () => {
  await withDirs(async (a) => {
    const r = rig();
    await r.controlPlane.put(
      "replica/lineages/000000000001/ltx/0/0000000000000001-0000000000000001.ltx",
      new TextEncoder().encode("{not json"),
    );
    await assertRejects(
      () => new ReplicaBridge(r, a).hydrate(1, signal()),
      ReplicaBridgeError,
      "not readable",
    );
  });
});

Deno.test("ReplicaBridge: a ship's own error is kept when saving its stamps fails too", async () => {
  await withDirs(async (a) => {
    const r = rig();
    await writeReplicaFile(
      a,
      1,
      "ltx/0/0000000000000001-0000000000000001.ltx",
      bytesOf(50, 1),
    );
    // the stamps file cannot be written where a directory stands
    await Deno.mkdir(join(a, "shipped-000000000001.json"), { recursive: true });
    r.failPutAfter(0);
    const error = await assertRejects(() =>
      new ReplicaBridge(r, a).ship(1, signal())
    );
    assert(
      !(error instanceof Deno.errors.IsADirectory),
      `the put's error, not the stamp write's: ${error}`,
    );
  });
});
