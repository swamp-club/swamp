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
import { dirname, join } from "@std/path";
import {
  type ConnectOptions,
  createInMemoryRemote,
  type InMemoryRemote,
  type InMemoryRemoteOptions,
  type InMemorySyncService,
} from "../../../../packages/testing/in_memory_remote.ts";
import type {
  DatastoreSyncService,
  LocalSyncState,
  RemoteIndexEntry,
} from "../../../domain/datastore/datastore_sync_service.ts";
import { compareFreezePoint } from "./freeze_point_compare.ts";
import {
  readBucketControlPlane,
  readFreezePointOnly,
  readV2BucketTree,
  type ReadV2BucketTreeOptions,
  V2BucketReadRefusedError,
} from "./v2_bucket_reader.ts";

const encode = (text: string) => new TextEncoder().encode(text);

interface World extends AsyncDisposable {
  remote: InMemoryRemote;
  writer: InMemorySyncService;
  writerCache: string;
  reader: InMemorySyncService;
  cacheRoot: string;
  scratch: string;
  push(files: Record<string, string>, namespace?: string): Promise<void>;
  /** objects whose stored bytes differ from the index, as fetchContent serves them */
  objects: Map<string, Uint8Array>;
  /** the reader service with fetchContent serving stored objects */
  service(overrides?: Partial<DatastoreSyncService>): DatastoreSyncService;
  read(
    overrides?: Partial<ReadV2BucketTreeOptions>,
  ): ReturnType<typeof readV2BucketTree>;
}

async function world(
  setup: {
    remote?: InMemoryRemoteOptions;
    reader?: ConnectOptions;
  } = {},
): Promise<World> {
  const root = await Deno.makeTempDir({ prefix: "v2-bucket-reader-" });
  const remote = createInMemoryRemote({ controlPlane: true, ...setup.remote });
  const writerCache = join(root, "writer");
  const cacheRoot = join(root, "cache");
  await Deno.mkdir(writerCache);
  await Deno.mkdir(cacheRoot);
  const writer = remote.connect(writerCache);
  const reader = remote.connect(cacheRoot, setup.reader);
  const objects = new Map<string, Uint8Array>();
  // The fake's push manifest is its own type; the reader never pushes.
  const base = reader as unknown as DatastoreSyncService;
  const service = (
    overrides: Partial<DatastoreSyncService> = {},
  ): DatastoreSyncService => ({
    ...base,
    fetchContent: async (key: string, options?: { namespace?: string }) =>
      objects.get(key)?.slice() ?? await reader.fetchContent!(key, options),
    ...overrides,
  });
  const scratch = join(root, "tree");
  return {
    remote,
    writer,
    writerCache,
    reader,
    cacheRoot,
    scratch,
    objects,
    service,
    push: async (files, namespace) => {
      for (const [rel, text] of Object.entries(files)) {
        const path = join(
          writerCache,
          ...(namespace ? [namespace] : []),
          ...rel.split("/"),
        );
        await Deno.mkdir(dirname(path), { recursive: true });
        await Deno.writeTextFile(path, text);
      }
      const options = namespace ? { namespace } : undefined;
      await writer.markDirty(options);
      await writer.pushChanged(options);
    },
    read: (overrides = {}) =>
      readV2BucketTree({
        service: service(),
        source: { cacheRoot },
        scratchDir: scratch,
        mode: "authoritative",
        ...overrides,
      }),
    [Symbol.asyncDispose]: async () => {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    },
  };
}

/** the reader service with its local state rewritten */
function withState(
  w: World,
  change: (state: LocalSyncState) => Partial<LocalSyncState>,
): DatastoreSyncService {
  return w.service({
    localSyncState: async (options) => {
      const state = await w.reader.localSyncState!(options);
      return { ...state, ...change(state) };
    },
  });
}

/** the reader service with each listed entry rewritten */
function withEntries(
  w: World,
  change: (entry: RemoteIndexEntry) => RemoteIndexEntry,
  base: DatastoreSyncService = w.service(),
): DatastoreSyncService {
  return {
    ...base,
    readRemoteIndex: async (options) => {
      const snapshot = await w.reader.readRemoteIndex!(options);
      const entries: RemoteIndexEntry[] = [];
      for await (const entry of snapshot.entries) entries.push(change(entry));
      return {
        fingerprint: snapshot.fingerprint,
        entries: (async function* () {
          yield* entries;
        })(),
      };
    },
  };
}

async function treeFiles(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (rel: string) => {
    for await (const item of Deno.readDir(join(dir, ...rel.split("/")))) {
      const child = rel === "" ? item.name : `${rel}/${item.name}`;
      if (item.isDirectory) await walk(child);
      else {
        files.set(
          child,
          await Deno.readTextFile(join(dir, ...child.split("/"))),
        );
      }
    }
  };
  await walk("");
  return files;
}

async function cacheState(dir: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (rel: string) => {
    for await (const item of Deno.readDir(join(dir, ...rel.split("/")))) {
      const child = rel === "" ? item.name : `${rel}/${item.name}`;
      const info = await Deno.lstat(join(dir, ...child.split("/")));
      if (item.isDirectory) await walk(child);
      else {
        lines.push(
          `${child} ${info.size} ${info.mtime?.getTime()} ${info.ino} ${info.ctime?.getTime()} ${await Deno
            .readTextFile(join(dir, ...child.split("/")))}`,
        );
      }
    }
  };
  await walk("");
  return lines.sort().join("\n");
}

const DATA = { "data/m/1/raw": "one", "data/m/2/raw": "two" };
const NS = "team";

Deno.test("readV2BucketTree: a cache pulled with versions is trusted by version and the tree matches the remote", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  const { report, freezePoint } = await w.read();
  assertEquals(report.trustedByVersion, 2);
  assertEquals(report.fetched, 0);
  assertEquals(Object.fromEntries(await treeFiles(w.scratch)), DATA);
  assertEquals(freezePoint.entries.map((e) => e.relPath), Object.keys(DATA));
  assert(freezePoint.entries.every((e) => e.version !== undefined));
});

Deno.test("readV2BucketTree: a stale same-size cached file is fetched, never trusted by size", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  await w.push({ "data/m/1/raw": "ONE" });
  const { report } = await w.read();
  assertEquals(report.fetched, 1);
  assertEquals((await treeFiles(w.scratch)).get("data/m/1/raw"), "ONE");
});

Deno.test("readV2BucketTree: with no recorded version an exact MD5 trusts the cached file", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  const service = withState(w, (state) => ({
    fileRecord: (rel) => {
      const record = state.fileRecord(rel);
      return record && { ...record, readVersion: undefined };
    },
  }));
  const { report } = await w.read({ service });
  assertEquals(report.trustedByMd5, 2);
  assertEquals(report.trustedByVersion, 0);
});

Deno.test("readV2BucketTree: an md5 that is not a candidate proves nothing, so the file is fetched", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  const base = withState(w, (state) => ({
    fileRecord: (rel) => {
      const record = state.fileRecord(rel);
      return record && { ...record, readVersion: undefined };
    },
  }));
  const service = withEntries(
    w,
    (e) => ({
      ...e,
      object: { ...e.object!, md5: e.object!.md5!.toUpperCase() },
    }),
    base,
  );
  const { report } = await w.read({ service });
  assertEquals(report.trustedByMd5, 0);
  assertEquals(report.fetched, 2);
});

Deno.test("readV2BucketTree: a full read fetches everything into the tree", async () => {
  await using w = await world();
  await w.push(DATA);
  const { report } = await w.read({ source: "full-read" });
  assertEquals(report.fetched, 2);
  assertEquals(Object.fromEntries(await treeFiles(w.scratch)), DATA);
});

Deno.test("readV2BucketTree: a dirty, lazy or overflowed cache refuses, naming why", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  for (
    const [change, code] of [
      [{ lazy: true }, "cache_lazy"],
      [{ dirtyPathsOverflowed: true, dirty: true }, "cache_dirty"],
      [{ dirtyPaths: ["data/m/1/raw"], dirty: true }, "cache_dirty"],
      [{ dirty: true }, "cache_dirty"],
      [{ dirty: true, fingerprint: undefined }, "no_sync_state"],
      [{ fingerprint: undefined }, "no_sync_state"],
    ] as const
  ) {
    const err = await assertRejects(
      () => w.read({ service: withState(w, () => change) }),
      V2BucketReadRefusedError,
    );
    assertEquals(err.code, code);
  }
});

Deno.test("readV2BucketTree: a pending publish refuses, parseable or not", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  const pending = `${w.cacheRoot}.pending-publish`;
  await Deno.mkdir(pending);
  await Deno.writeTextFile(join(pending, "run.json"), "not json");
  const err = await assertRejects(() => w.read(), V2BucketReadRefusedError);
  assertEquals(err.code, "pending_publish");
  assertEquals(err.paths, ["run.json"]);
});

Deno.test("readV2BucketTree: a peer-deleted file is dropped, but one also marked dirty refuses", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  await Deno.writeTextFile(join(w.cacheRoot, "data", "m", "9"), "kept");
  const dropped = await w.read({
    service: withState(w, () => ({ peerDeleted: ["data/m/9"] })),
  });
  assertEquals(dropped.report.droppedFromCache, ["data/m/9"]);
  await Deno.remove(w.scratch, { recursive: true });
  const err = await assertRejects(
    () =>
      w.read({
        service: withState(w, () => ({
          peerDeleted: ["data/m/9"],
          dirtyPaths: ["data/m/9"],
          dirty: true,
        })),
      }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "cache_dirty");
});

Deno.test("readV2BucketTree: a cache file a peer deleted after the last pull is dropped; one never pushed refuses", async () => {
  await using w = await world();
  await w.push({ ...DATA, "data/m/3/raw": "three" });
  await w.reader.pullChanged();
  // As the remote reads once a peer has deleted the file.
  const base = w.service();
  const service: DatastoreSyncService = {
    ...base,
    readRemoteIndex: async (options) => {
      const snapshot = await base.readRemoteIndex!(options);
      const entries: RemoteIndexEntry[] = [];
      for await (const entry of snapshot.entries) {
        if (entry.relPath !== "data/m/3/raw") entries.push(entry);
      }
      return {
        fingerprint: snapshot.fingerprint,
        entries: (async function* () {
          yield* entries;
        })(),
      };
    },
  };
  const stale = await w.read({ service });
  assertEquals(stale.report.droppedFromCache, ["data/m/3/raw"]);
  await Deno.remove(w.scratch, { recursive: true });
  await Deno.writeTextFile(join(w.cacheRoot, "data", "m", "new"), "local");
  const err = await assertRejects(
    () => w.read({ service }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "unpushed_files");
  assertEquals(err.paths, ["data/m/new"]);
});

Deno.test("readV2BucketTree: a cached file edited outside swamp refuses; one whose object also moved is replaced and reported", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  const edited = join(w.cacheRoot, "data", "m", "1", "raw");
  await Deno.writeTextFile(edited, "ONE");
  // An edit within the pull's own mtime tick cannot be seen by stat.
  const later = new Date(Date.now() + 60_000);
  await Deno.utime(edited, later, later);
  const err = await assertRejects(() => w.read(), V2BucketReadRefusedError);
  assertEquals(err.code, "edited_outside_swamp");
  assertEquals(err.paths, ["data/m/1/raw"]);
  await Deno.remove(w.scratch, { recursive: true });
  await w.push({ "data/m/1/raw": "uno" });
  const { report } = await w.read();
  assertEquals(report.replacedUnproven, ["data/m/1/raw"]);
  assertEquals((await treeFiles(w.scratch)).get("data/m/1/raw"), "uno");
});

Deno.test("readV2BucketTree: each coded refusal from the provider refuses with its paths", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  const coded = Object.assign(new Error("shard gone"), {
    code: "index_shard_missing",
    missing: ["_index/data--m.json"],
  });
  const err = await assertRejects(
    () =>
      w.read({
        service: w.service({ readRemoteIndex: () => Promise.reject(coded) }),
      }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "index_shard_missing");
  assertEquals(err.paths, ["_index/data--m.json"]);
  const rejected = Object.assign(new Error("foreign"), {
    code: "root_candidate_rejected",
    rejected: [{ relPath: "x/y", rootKey: "x/y", namespaceDir: "x" }],
  });
  await Deno.remove(w.scratch, { recursive: true });
  const err2 = await assertRejects(
    () =>
      w.read({
        service: w.service({ readRemoteIndex: () => Promise.reject(rejected) }),
      }),
    V2BucketReadRefusedError,
  );
  assertEquals(err2.paths, ["x/y"]);
});

Deno.test("readV2BucketTree: writes nothing to the cache or the remote", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  w.remote.seedControlPlane("schedules/a", encode("a"));
  await Deno.writeTextFile(join(w.cacheRoot, "data", "m", "1", "raw"), "uno");
  await w.push({ "data/m/1/raw": "ONE" });
  const before = await cacheState(w.cacheRoot);
  const writes = w.remote.writeCount();
  await w.read();
  assertEquals(await cacheState(w.cacheRoot), before);
  assertEquals(w.remote.writeCount(), writes);
});

Deno.test("readV2BucketTree: a cached file that changes during its copy is not trusted by version", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  const service = withEntries(w, (e) => ({
    ...e,
    object: { size: e.object!.size, version: e.object!.version },
  }));
  const { report } = await w.read({
    service,
    afterCopy: async (rel) => {
      if (rel !== "data/m/1/raw") return;
      const path = join(w.cacheRoot, "data", "m", "1", "raw");
      await Deno.writeTextFile(path, "one");
      const later = new Date(Date.now() + 60_000);
      await Deno.utime(path, later, later);
    },
  });
  assertEquals(report.trustedByVersion, 1);
  assertEquals(report.fetched, 1);
});

Deno.test("readV2BucketTree: copies the control plane without heartbeats, writer leases, lineage or the format marker", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  for (
    const key of [
      "schedules/a",
      "heartbeats/serve-1",
      "writer/lease",
      "lineage/0001/x.json",
      "datastore-format",
    ]
  ) {
    // The format marker has to be one a v2 sync can read.
    w.remote.seedControlPlane(
      key,
      encode(key === "datastore-format" ? '{"format":2}' : key),
    );
  }
  const { report, freezePoint } = await w.read();
  assertEquals(report.controlPlaneFiles, 1);
  assertEquals(Object.keys(freezePoint.controlPlane), ["schedules/a"]);
  assertEquals(
    await Deno.readTextFile(join(w.scratch, "_control", "schedules", "a")),
    "schedules/a",
  );
});

Deno.test("readV2BucketTree: the scratch tree must be fresh, private and apart from the cache", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  await Deno.mkdir(w.scratch, { mode: 0o700 });
  await Deno.writeTextFile(join(w.scratch, "x"), "x");
  assertEquals(
    (await assertRejects(() => w.read(), V2BucketReadRefusedError)).code,
    "scratch_not_fresh",
  );
  assertEquals(
    (await assertRejects(
      () => w.read({ scratchDir: join(w.cacheRoot, "tree") }),
      V2BucketReadRefusedError,
    )).code,
    "scratch_overlaps_cache",
  );
  if (Deno.build.os !== "windows") {
    const open = join(dirname(w.scratch), "open");
    await Deno.mkdir(open);
    await Deno.chmod(open, 0o755);
    assertEquals(
      (await assertRejects(
        () => w.read({ scratchDir: open }),
        V2BucketReadRefusedError,
      )).code,
      "scratch_mode",
    );
  }
});

Deno.test("readV2BucketTree: a namespaced source refuses when the provider cannot read its control plane", async () => {
  await using w = await world();
  const err = await assertRejects(
    () =>
      w.read({
        namespace: "team",
        service: w.service({ readControlPlane: undefined }),
      }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "namespaced_source_unsupported");
});

Deno.test("readV2BucketTree: a namespaced source reads its cache under the namespace and copies its own control plane", async () => {
  await using w = await world();
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  w.remote.seedControlPlane("schedules/own", encode("own"), { namespace: NS });
  w.remote.seedControlPlane("schedules/root", encode("root"));
  const { report, freezePoint } = await w.read({ namespace: NS });
  assertEquals(report.trustedByVersion, 2);
  assertEquals(report.fetched, 0);
  const tree = await treeFiles(w.scratch);
  assertEquals(tree.get("data/m/1/raw"), "one");
  assertEquals(tree.get("_control/schedules/own"), "own");
  assertEquals(tree.has("_control/schedules/root"), false);
  assert(freezePoint.controlPlane["schedules/own"].version !== undefined);
  assert(freezePoint.indexVersions !== undefined);
});

Deno.test("readV2BucketTree: unmoved root control-plane keys refuse with the push to run, even when they match the namespace's copy", async () => {
  await using w = await world({ remote: { monolithIndex: true } });
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  w.remote.seedControlPlane("schedules/root", encode("root"));
  w.remote.seedControlPlane("schedules/same", encode("same"));
  w.remote.seedControlPlane("schedules/same", encode("same"), {
    namespace: NS,
  });
  const err = await assertRejects(
    () => w.read({ namespace: NS }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "control_plane_unmoved");
  assertEquals(err.paths, [
    "_control/schedules/root",
    "_control/schedules/same",
  ]);
  assert(err.message.includes("swamp datastore sync --push"));
});

Deno.test("readV2BucketTree: after a confirmed move, a matching root copy is left out but frozen, and a root key the namespace lacks refuses", async () => {
  await using w = await world({ remote: { monolithIndex: true } });
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  w.remote.seedControlPlane("schedules/same", encode("same"));
  w.remote.seedControlPlane("schedules/same", encode("same"), {
    namespace: NS,
  });
  const moved = () => withState(w, () => ({ controlPlaneKeysMigrated: true }));
  const { report, freezePoint } = await w.read({
    namespace: NS,
    service: moved(),
  });
  assertEquals(report.controlPlaneFiles, 1);
  assertEquals(Object.keys(freezePoint.rootControlPlane ?? {}), [
    "_control/schedules/same",
  ]);
  await Deno.remove(w.scratch, { recursive: true });
  w.remote.seedControlPlane("schedules/late", encode("late"));
  const err = await assertRejects(
    () => w.read({ namespace: NS, service: moved() }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "control_plane_root_after_move");
  assertEquals(err.paths, ["_control/schedules/late"]);
});

Deno.test("readV2BucketTree: a root key that differs from the namespace's copy refuses as a conflict, never with the push remedy", async () => {
  await using w = await world({ remote: { monolithIndex: true } });
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  w.remote.seedControlPlane("schedules/a", encode("root copy"));
  w.remote.seedControlPlane("schedules/a", encode("namespace copy"), {
    namespace: NS,
  });
  const err = await assertRejects(
    () => w.read({ namespace: NS }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "control_plane_conflict");
  assertEquals(err.paths, ["_control/schedules/a / _control/schedules/a"]);
  assertEquals(err.message.includes("--push"), false);
});

Deno.test("readV2BucketTree: control-plane keys the tree cannot hold refuse", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  w.remote.seedControlPlane("schedules", encode("file"));
  w.remote.seedControlPlane("schedules/a", encode("below"));
  w.remote.seedControlPlane("x.tmp", encode("temp"));
  const err = await assertRejects(() => w.read(), V2BucketReadRefusedError);
  assertEquals(err.code, "control_plane_key_unsupported");
  assertEquals(err.paths, ["schedules", "x.tmp"]);
});

Deno.test("readV2BucketTree: a doubled namespace path an old hydrate left is skipped, as push skips it", async () => {
  await using w = await world();
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  const stray = join(w.cacheRoot, NS, NS, "data", "m", "1", "raw");
  await Deno.mkdir(dirname(stray), { recursive: true });
  await Deno.writeTextFile(stray, "one");
  const { report } = await w.read({ namespace: NS });
  assertEquals(report.trustedByVersion, 2);
});

Deno.test("readV2BucketTree: an object gone on both fetches refuses, as does one over the size cap", async () => {
  await using w = await world();
  await w.push(DATA);
  let fetches = 0;
  const service = w.service({
    fetchContent: () => {
      fetches++;
      return Promise.resolve(null);
    },
  });
  const err = await assertRejects(
    () => w.read({ service, source: "full-read", fetchConcurrency: 1 }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "object_vanished");
  assertEquals(fetches, 2, "fetched once more before refusing");
  await Deno.remove(w.scratch, { recursive: true });
  assertEquals(
    (await assertRejects(
      () => w.read({ source: "full-read", maxObjectBytes: 2 }),
      V2BucketReadRefusedError,
    )).code,
    "object_too_large",
  );
});

Deno.test("readV2BucketTree: an object under a top-level name the v2 layout lacks refuses before any write", async () => {
  await using w = await world();
  await w.push({ "weird/x": "x" });
  const err = await assertRejects(
    () => w.read({ source: "full-read" }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "path_unclassified");
  assertEquals([...(await treeFiles(w.scratch)).keys()], []);
});

Deno.test("readV2BucketTree: the object's bytes win over the index's sha256, which is reported", async () => {
  await using w = await world();
  await w.push(DATA);
  w.remote.storeObject("data/m/1/raw", encode("eno"));
  w.objects.set("data/m/1/raw", encode("eno"));
  const { report } = await w.read({ source: "full-read" });
  assertEquals(report.indexDisagreements, ["data/m/1/raw"]);
  assertEquals((await treeFiles(w.scratch)).get("data/m/1/raw"), "eno");
});

Deno.test("readV2BucketTree: an object larger than the fetch budget runs alone rather than waiting forever", async () => {
  await using w = await world();
  await w.push({ "data/m/1/raw": "x".repeat(64), "data/m/2/raw": "y" });
  const { report } = await w.read({
    source: "full-read",
    fetchBudgetBytes: 8,
  });
  assertEquals(report.fetched, 2);
});

Deno.test("readV2BucketTree: a cached file whose object the bucket lost refuses, naming it", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  w.remote.removeObject("data/m/1/raw");
  const err = await assertRejects(() => w.read(), V2BucketReadRefusedError);
  assertEquals(err.code, "object_missing_cached");
  assertEquals(err.paths, ["data/m/1/raw"]);
});

Deno.test("readV2BucketTree: a cached catalog export the bucket lost is not moved anyway, so it is listed rather than refused", async () => {
  await using w = await world();
  await w.push({ ...DATA, ".catalog-export.json": "{}" });
  await w.reader.pullChanged();
  w.remote.removeObject(".catalog-export.json");
  const { report } = await w.read();
  assertEquals(report.missingNotMoved, [".catalog-export.json"]);
});

Deno.test("readV2BucketTree: an abort leaves no fetch still writing once the read rejects", async () => {
  await using w = await world();
  await w.push({ ...DATA, "data/m/3/raw": "three" });
  const controller = new AbortController();
  let pending = 0;
  const base = w.service();
  const service = w.service({
    fetchContent: async (key, options) => {
      pending++;
      try {
        // The first fetch aborts and returns at once; a later one is still in
        // flight when the loop sees the abort.
        if (controller.signal.aborted) {
          for (let turn = 0; turn < 5; turn++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }
        controller.abort();
        return await base.fetchContent!(key, options);
      } finally {
        pending--;
      }
    },
  });
  await assertRejects(() =>
    w.read({
      service,
      source: "full-read",
      // a second slot leaves one fetch running when the abort lands
      fetchConcurrency: 2,
      signal: controller.signal,
    })
  );
  assertEquals(pending, 0, "every fetch had settled");
});

Deno.test("readV2BucketTree: an object under a path that is itself a file refuses before any write", async () => {
  await using w = await world();
  await w.push(DATA);
  const base = w.service();
  const service: DatastoreSyncService = {
    ...base,
    readRemoteIndex: async (options) => {
      const snapshot = await base.readRemoteIndex!(options);
      const entries: RemoteIndexEntry[] = [];
      for await (const entry of snapshot.entries) entries.push(entry);
      const first = entries[0];
      entries.push({
        ...first,
        relPath: `${first.relPath}/below`,
        objectKey: `${first.objectKey}/below`,
      });
      return {
        fingerprint: snapshot.fingerprint,
        entries: (async function* () {
          yield* entries;
        })(),
      };
    },
  };
  const err = await assertRejects(
    () => w.read({ service, source: "full-read" }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "path_conflict");
  assertEquals([...(await treeFiles(w.scratch)).keys()], []);
});

Deno.test("readV2BucketTree: a symlinked cache file refuses, naming it", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  await Deno.symlink(
    join(w.cacheRoot, "data", "m", "1", "raw"),
    join(w.cacheRoot, "data", "m", "link"),
    { type: "file" },
  );
  const err = await assertRejects(() => w.read(), V2BucketReadRefusedError);
  assertEquals(err.code, "cache_symlink");
  assertEquals(err.paths, ["data/m/link"]);
});

Deno.test("readV2BucketTree: serve-owned control-plane keys stay out even when the provider ignores the skip prefixes", async () => {
  await using w = await world();
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  w.remote.seedControlPlane("heartbeats/serve-1", encode("beat"), {
    namespace: NS,
  });
  w.remote.seedControlPlane("schedules/a", encode("a"), { namespace: NS });
  const base = w.service();
  const service = w.service({
    readControlPlane: (options) =>
      base.readControlPlane!({ ...options, skipPrefixes: [] }),
  });
  const { freezePoint } = await w.read({ namespace: NS, service });
  assertEquals(Object.keys(freezePoint.controlPlane), ["schedules/a"]);
});

Deno.test("readV2BucketTree: a coded refusal from readControlPlane refuses with its code", async () => {
  await using w = await world();
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  const coded = Object.assign(new Error("versions gone"), {
    code: "versions_unavailable",
  });
  const err = await assertRejects(
    () =>
      w.read({
        namespace: NS,
        service: w.service({ readControlPlane: () => Promise.reject(coded) }),
      }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "versions_unavailable");
});

Deno.test("readFreezePointOnly: with nothing written since, equals the freeze point the authoritative read recorded, and fetches no data (swamp-club#5512)", async () => {
  for (const namespace of [undefined, NS]) {
    await using w = await world({ remote: { monolithIndex: true } });
    await w.push(DATA, namespace);
    await w.reader.pullChanged(namespace ? { namespace } : undefined);
    w.remote.seedControlPlane("schedules/a", encode("a"), { namespace });
    const { freezePoint } = await w.read({ namespace });
    let fetched = 0;
    const now = await readFreezePointOnly(
      w.service({
        fetchContent: () => {
          fetched++;
          return Promise.resolve(null);
        },
      }),
      { namespace },
    );
    assertEquals(now, freezePoint);
    assertEquals(fetched, 0);
    assertEquals(compareFreezePoint(freezePoint, now), []);
  }
});

Deno.test("readFreezePointOnly then compareFreezePoint: each late write v2 would serve is reported, naming its key (swamp-club#5512)", async () => {
  const cases: Array<{
    name: string;
    write: (w: World, objectKey: string) => Promise<void>;
    expect: Array<[string, string]>;
  }> = [
    {
      name: "an index commit",
      write: (w) => w.push({ "data/m/3/raw": "three" }),
      expect: [["entry", "data/m/3/raw"], ["fingerprint", ""]],
    },
    {
      name: "an upload over an indexed key whose commit never ran",
      write: (w, objectKey) => {
        w.remote.storeObject(objectKey, encode("late"));
        return Promise.resolve();
      },
      expect: [["entry", "data/m/1/raw"]],
    },
    {
      name: "an object deleted without the index",
      write: (w, objectKey) => {
        w.remote.removeObject(objectKey);
        return Promise.resolve();
      },
      expect: [["entry", "data/m/1/raw"]],
    },
    {
      name: "a control-plane key",
      write: (w) => {
        w.remote.seedControlPlane("schedules/late", encode("late"));
        return Promise.resolve();
      },
      expect: [["control_plane", "schedules/late"]],
    },
  ];
  for (const c of cases) {
    await using w = await world({ remote: { monolithIndex: true } });
    await w.push(DATA);
    await w.reader.pullChanged();
    const { freezePoint } = await w.read();
    const objectKey = freezePoint.entries.find((e) =>
      e.relPath === "data/m/1/raw"
    )!.objectKey;
    await c.write(w, objectKey);
    const changes = compareFreezePoint(
      freezePoint,
      await readFreezePointOnly(w.service()),
    );
    for (const [kind, key] of c.expect) {
      assert(
        changes.some((change) => change.kind === kind && change.key === key),
        `${c.name}: ${kind} ${key} not in ${JSON.stringify(changes)}`,
      );
    }
  }
});

Deno.test("readFreezePointOnly: a root control-plane key written after the namespace's move refuses, as the frozen read would (swamp-club#5512)", async () => {
  await using w = await world({ remote: { monolithIndex: true } });
  await w.push(DATA, NS);
  await w.reader.pullChanged({ namespace: NS });
  const moved = withState(w, () => ({ controlPlaneKeysMigrated: true }));
  await w.read({ namespace: NS, service: moved });
  w.remote.seedControlPlane("schedules/late", encode("late"));
  const err = await assertRejects(
    () => readFreezePointOnly(moved, { namespace: NS }),
    V2BucketReadRefusedError,
  );
  assertEquals(err.code, "control_plane_root_after_move");
  assertEquals(err.paths, ["_control/schedules/late"]);
});

Deno.test("readV2BucketTree: objects the index does not list are reported by top-level path, left out of the tree, and none is an empty checked list (swamp-club#5566)", async () => {
  await using w = await world();
  await w.push(DATA);
  const clean = await w.read({ source: "full-read" });
  assertEquals(clean.report.orphans, { checked: true, groups: [] });
  await Deno.remove(w.scratch, { recursive: true });
  w.remote.storeObject("data/orphan/one", new Uint8Array(10));
  w.remote.storeObject("data/orphan/two", new Uint8Array(5));
  w.remote.storeObject("outputs/stray", new Uint8Array(100));
  w.remote.storeObject(".datastore-index.json.bak/never", new Uint8Array(1));
  w.remote.storeObject("_index/shard.json", new Uint8Array(1));
  const { report } = await w.read({ source: "full-read" });
  assertEquals(report.orphans, {
    checked: true,
    groups: [
      { prefix: "outputs", count: 1, bytes: 100 },
      { prefix: "data", count: 2, bytes: 15 },
      { prefix: ".datastore-index.json.bak", count: 1, bytes: 1 },
    ],
  });
  assertEquals(
    [...(await treeFiles(w.scratch)).keys()].sort(),
    Object.keys(DATA).sort(),
  );
});

Deno.test("readV2BucketTree: orphans are 'not checked', never none, when the extension does not list them or its listing fails (swamp-club#5566)", async () => {
  for (const unindexedListing of ["absent", "fails"] as const) {
    await using w = await world({ reader: { unindexedListing } });
    await w.push(DATA);
    w.remote.storeObject("data/orphan/one", new Uint8Array(10));
    const { report } = await w.read({ source: "full-read" });
    assertEquals(report.orphans, { checked: false, groups: [] });
  }
});

Deno.test("readV2BucketTree: a dead serve's active-run records are not carried into v3; the rest of its plane is (swamp-club#5574)", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  for (
    const key of ["active-runs/run-1", "waits/w1", "claims/pending-runs/r"]
  ) {
    w.remote.seedControlPlane(key, encode(key));
  }
  const { freezePoint } = await w.read();
  assertEquals(Object.keys(freezePoint.controlPlane).sort(), [
    "claims/pending-runs/r",
    "waits/w1",
  ]);
  assertEquals(
    (await treeFiles(w.scratch)).has("_control/active-runs/run-1"),
    false,
  );
});

Deno.test("readBucketControlPlane: reads the plane and its heartbeats apart, writing nothing (swamp-club#5591)", async () => {
  await using w = await world();
  await w.push(DATA);
  await w.reader.pullChanged();
  for (const key of ["waits/w1", "heartbeats/serve-1", "datastore-format"]) {
    w.remote.seedControlPlane(
      key,
      encode(key === "datastore-format" ? '{"format":2}' : key),
    );
  }
  const before = w.remote.writeCount();
  const plane = await readBucketControlPlane(w.service(), undefined);
  assertEquals([...plane.entries.keys()], ["waits/w1"]);
  assertEquals([...plane.heartbeats.keys()], ["heartbeats/serve-1"]);
  assertEquals(w.remote.writeCount(), before);
});

Deno.test("readBucketControlPlane: a key with a backslash or a drive letter is refused, so it never becomes a path (swamp-club#5591)", async () => {
  for (const key of ["pending-runs/x\\..\\..\\evil", "C:/evil"]) {
    await using w = await world();
    await w.push(DATA);
    await w.reader.pullChanged();
    w.remote.seedControlPlane(key, encode("bad"));
    await assertRejects(
      () => readBucketControlPlane(w.service(), undefined),
      V2BucketReadRefusedError,
      "cannot be laid out as files",
    );
  }
});
