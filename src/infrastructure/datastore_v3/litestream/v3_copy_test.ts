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

import { ReplicaRoot } from "../../../domain/datastore_v3/replica_root.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { walk } from "@std/fs";
import {
  V3ChunkCollectionDeferredError,
  V3ReplicaRootMismatchError,
  V3ReplicationError,
} from "../../../domain/datastore_v3/litestream_replication.ts";
import { replicaPathFor } from "../../../domain/datastore_v3/replication_lineage.ts";
import { currentLineage } from "../../../domain/datastore_v3/published_lineage.ts";
import { withMockedEnv } from "../../persistence/path_test_helpers.ts";
import {
  replicaRootOf,
  V3_REPLICA_ENV,
  type V3ReplicaSetting,
} from "./replica_setting.ts";
import type { ReplicaPathStore } from "../../../domain/datastore/replica_path_store.ts";
import {
  ensureSharedDir,
  readCopyState,
  readLineage,
  replicationPathsFor,
  writeCopyState,
  writeLineage,
  writeReplicaVerification,
} from "./replication_files.ts";
import { BlobRef } from "../../../domain/datastore_v3/blob_ref.ts";
import {
  blobPut,
  modelCommit,
} from "../../../domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import {
  v3ControlPlaneAt,
  wrapV3ControlPlaneForTesting,
} from "../v3_datastore_binding.ts";
import {
  acquireV3WriterLock,
  advanceV3WriterLease,
  checkV3WriterLease,
  v3WriterFence,
} from "../v3_writer_lock.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { fenceKey } from "../../../domain/datastore_v3/writer_lease.ts";
import {
  type ControlPlaneRequest,
  countingControlPlane,
} from "../counting_control_plane_test_helpers.ts";
import { LineageRegistry } from "./lineage_registry.ts";
import {
  assertV3ChunksCollectable,
  clearV3LineageSnapshots,
  collectV3Lineages,
  lineageRegistryFor,
  makeV3CopyCurrent,
  prepareV3WriterLineage,
  pruneV3Heads,
  publishV3Head,
  quickCheck,
  recordV3LeaseFence,
  restartsBrokenLineage,
  V3_HEAD_PRUNE_EVERY,
  type V3Copy,
  v3KeptLineages,
  V3LineageOutrankedError,
} from "./v3_copy.ts";
import { setV3ReplicationForTesting, v3PrivateRoot } from "./v3_replication.ts";

const AT = "2026-10-14T00:00:00.000Z";

const UNIX = Deno.build.os !== "windows";

interface Env {
  readonly copy: V3Copy;
  readonly replica: string;
  readonly root: string;
  readonly dir: string;
}

async function withCopy(
  fn: (env: Env) => Promise<void>,
  options: { readonly setting?: V3ReplicaSetting } = {},
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-copy-" }),
  );
  const replica = join(dir, "replica");
  const datastorePath = join(dir, "ds");
  await Deno.mkdir(datastorePath);
  const copy = {
    datastorePath,
    repoDir: join(dir, "repo"),
    commitsDb: join(dir, "repo", ".swamp", "copies", "commits.db"),
  };
  // the copy's private dirs stay under the test dir, never the real
  // /tmp/swamp-<uid>
  setV3ReplicationForTesting({ privateRoot: join(dir, "priv") });
  try {
    const setting = options.setting ??
      { type: "file" as const, path: replica };
    await withMockedEnv(
      { [V3_REPLICA_ENV]: JSON.stringify(setting) },
      () => fn({ copy, replica, root: replicaRootOf(setting).value, dir }),
    );
  } finally {
    setV3ReplicationForTesting(undefined);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function publish(
  env: Env,
  fence: number,
  options: { confirmed?: boolean; root?: string; follows?: number } = {},
): Promise<void> {
  const registry = lineageRegistryFor(env.copy.datastorePath);
  await registry.start({
    fence,
    holder: "test",
    replicaRoot: options.root ?? env.root,
    startedAt: AT,
    ...(options.follows !== undefined
      ? { follows: options.follows, chained: true as const }
      : {}),
  });
  if (options.confirmed === true) {
    await registry.publishHead({
      fence,
      txid: "0000000000000001",
      writerFence: fence,
      mark: { cursor: 0 },
      publishedAt: AT,
    });
    await registry.confirm({
      fence,
      txid: "0000000000000001",
      confirmedAt: AT,
    });
  }
}

async function lineageOf(env: Env) {
  return await readLineage(await pathsOf(env));
}

async function pathsOf(env: Env) {
  await Deno.mkdir(dirname(env.copy.commitsDb), { recursive: true });
  const paths = await replicationPathsFor(env.copy.commitsDb, v3PrivateRoot());
  await ensureSharedDir(paths);
  return paths;
}

async function startOf(env: Env, fence: number) {
  const started = await lineageRegistryFor(env.copy.datastorePath).started(
    fence,
  );
  return typeof started === "object" ? started : undefined;
}

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

Deno.test({
  name:
    "prepareV3WriterLineage: a first writer claims a new lineage at its fence",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 3, { restored: false });
      assertEquals((await lineageOf(env))?.lineageFence, 3);
      const started = await startOf(env, 3);
      assertEquals(started?.replicaRoot, env.root);
    });
  },
});

Deno.test({
  name:
    "prepareV3WriterLineage: continues its own published lineage at the next fence",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 3, { restored: false });
      await prepareV3WriterLineage(env.copy, 4, { restored: false });
      const lineage = await lineageOf(env);
      assertEquals([lineage?.lineageFence, lineage?.lastFence], [3, 4]);
    });
  },
});

Deno.test({
  name:
    "prepareV3WriterLineage: restarts after a restore, or once another writer started a lineage",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 3, { restored: false });
      await prepareV3WriterLineage(env.copy, 4, { restored: true });
      assertEquals((await lineageOf(env))?.lineageFence, 4);
      await publish(env, 5);
      await prepareV3WriterLineage(env.copy, 6, { restored: false });
      const lineage = await lineageOf(env);
      assertEquals(lineage?.lineageFence, 6);
      assertEquals(lineage?.previousLineages.map((old) => old.fence), [3, 4]);
    });
  },
});

Deno.test({
  name:
    "prepareV3WriterLineage: refuses a lineage another writer already claimed",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 7);
      await assertRejects(
        () => prepareV3WriterLineage(env.copy, 7, { restored: false }),
        V3ReplicationError,
        "already claimed",
      );
    });
  },
});

Deno.test({
  name:
    "prepareV3WriterLineage: refuses to start a lineage below one a newer writer started (swamp-club#3565)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 4, { confirmed: true });
      for (const restored of [true, false]) {
        const error = await assertRejects(
          () => prepareV3WriterLineage(env.copy, 3, { restored }),
          V3ReplicationError,
          "was started by a newer writer than this one, at fence 3",
        );
        assert(error.cause instanceof V3LineageOutrankedError);
      }
      assertEquals(await startOf(env, 3), undefined, "nothing was started");
      // another root's newer lineage is refused, never forked beside, and
      // nothing is started
      await publish(env, 9, { root: "file:/elsewhere" });
      for (const restored of [true, false]) {
        await assertRejects(
          () => prepareV3WriterLineage(env.copy, 5, { restored }),
          V3ReplicaRootMismatchError,
          "was started under replica root file:/elsewhere",
        );
      }
      assertEquals(await startOf(env, 5), undefined, "nothing was started");
      await publish(env, 10);
      await prepareV3WriterLineage(env.copy, 11, { restored: true });
      assertEquals((await lineageOf(env))?.lineageFence, 11);
    });
  },
});

Deno.test({
  name: "recordV3LeaseFence: continues only a lineage nothing started after",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 3, { restored: false });
      await recordV3LeaseFence(env.copy, 4);
      assertEquals((await lineageOf(env))?.lastFence, 4);
      await publish(env, 5);
      await recordV3LeaseFence(env.copy, 6);
      const lineage = await lineageOf(env);
      assertEquals([lineage?.lineageFence, lineage?.lastFence], [3, 4]);
    });
  },
});

Deno.test({
  name:
    "collectV3Lineages: removes replaced lineages under the root, never another root's",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      for (const fence of [1, 2]) {
        await publish(env, fence, { confirmed: true });
        await Deno.mkdir(replicaPathFor(env.replica, fence), {
          recursive: true,
        });
      }
      await publish(env, 3, { confirmed: true, root: "file:/elsewhere" });
      await publish(env, 4, { confirmed: true });
      await Deno.mkdir(replicaPathFor(env.replica, 4), { recursive: true });
      await writeLineage(await pathsOf(env), {
        replicaRoot: env.root,
        lineageFence: 4,
        lastFence: 4,
        previousLineages: [
          { replicaRoot: env.root, fence: 2 },
          { replicaRoot: "file:/elsewhere", fence: 3 },
        ],
      });
      await collectV3Lineages(env.copy, 4);
      assertEquals(await exists(replicaPathFor(env.replica, 1)), false);
      assertEquals(await exists(replicaPathFor(env.replica, 2)), false);
      assertEquals(await exists(replicaPathFor(env.replica, 4)), true);
      assertEquals(await startOf(env, 1), undefined);
      assertEquals((await startOf(env, 3))?.replicaRoot, "file:/elsewhere");
      assertEquals((await startOf(env, 4))?.replicaRoot, env.root);
      assertEquals((await lineageOf(env))?.previousLineages, []);
    });
  },
});

Deno.test({
  name:
    "collectV3Lineages: leaves a symlinked lineage path and its records alone",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      const outside = join(env.dir, "outside");
      await Deno.mkdir(outside);
      await Deno.mkdir(join(env.replica, "_litestream"), { recursive: true });
      await Deno.symlink(outside, replicaPathFor(env.replica, 1), {
        type: "dir",
      });
      await publish(env, 1, { confirmed: true });
      await publish(env, 2, { confirmed: true });
      await collectV3Lineages(env.copy, 2);
      assertEquals(await exists(outside), true);
      assertEquals(
        (await startOf(env, 1))?.fence,
        1,
      );
    });
  },
});

Deno.test({
  name:
    "collectV3Lineages: does nothing unless the lineage is the current state",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await Deno.mkdir(replicaPathFor(env.replica, 1), { recursive: true });
      await publish(env, 2);
      await collectV3Lineages(env.copy, 2);
      assertEquals(await exists(replicaPathFor(env.replica, 1)), true);
    });
  },
});

Deno.test({
  name:
    "collectV3Lineages: leaves a lineage whose start does not parse, records included",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await Deno.mkdir(replicaPathFor(env.replica, 1), { recursive: true });
      await Deno.writeTextFile(
        join(
          env.copy.datastorePath,
          "_control",
          "lineage",
          "000000000001",
          "started.json",
        ),
        "{torn",
      );
      await publish(env, 2, { confirmed: true });
      await collectV3Lineages(env.copy, 2);
      assertEquals(await exists(replicaPathFor(env.replica, 1)), true);
      assertEquals(
        await lineageRegistryFor(env.copy.datastorePath).started(1),
        "unreadable",
      );
    });
  },
});

const BUCKET_REPLICA: V3ReplicaSetting = {
  type: "s3",
  bucket: "bucket",
  path: "team/root",
};

function recordingStore(
  options: {
    readonly listed?: string[];
    readonly failRemove?: ReadonlySet<string>;
    readonly failList?: boolean;
  } = {},
) {
  const removed: string[] = [];
  const store: ReplicaPathStore = {
    list: () =>
      options.failList === true
        ? Promise.reject(new Error("listing failed"))
        : Promise.resolve([...(options.listed ?? [])]),
    removePath: (fence) => {
      if (options.failRemove?.has(fence)) {
        return Promise.reject(new Error("removal failed"));
      }
      removed.push(fence);
      return Promise.resolve();
    },
  };
  return { store, removed };
}

Deno.test({
  name:
    "collectV3Lineages: a bucket replica removes replaced lineages through the provider's store, never another root's",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await publish(env, 2, { confirmed: true });
      await publish(env, 3, { confirmed: true, root: "file:/elsewhere" });
      await publish(env, 4, { confirmed: true });
      await writeLineage(await pathsOf(env), {
        replicaRoot: env.root,
        lineageFence: 4,
        lastFence: 4,
        previousLineages: [{ replicaRoot: env.root, fence: 2 }],
      });
      const { store, removed } = recordingStore();
      await collectV3Lineages(env.copy, 4, {
        replicaPaths: { root: env.root, store },
      });
      assertEquals(removed, ["000000000001", "000000000002"]);
      assertEquals(await startOf(env, 1), undefined);
      assertEquals(await startOf(env, 2), undefined);
      assertEquals((await startOf(env, 3))?.replicaRoot, "file:/elsewhere");
      assertEquals((await startOf(env, 4))?.replicaRoot, env.root);
      assertEquals((await lineageOf(env))?.previousLineages, []);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: a bucket path that cannot be removed keeps its records, and the others are collected",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      for (const fence of [1, 2, 3]) {
        await publish(env, fence, { confirmed: true });
      }
      const { store, removed } = recordingStore({
        failRemove: new Set(["000000000001"]),
      });
      await collectV3Lineages(env.copy, 3, {
        replicaPaths: { root: env.root, store },
      });
      assertEquals(removed, ["000000000002"]);
      assertEquals((await startOf(env, 1))?.fence, 1);
      assertEquals(await startOf(env, 2), undefined);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: a bucket replica without replica paths keeps every path and record",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await publish(env, 2, { confirmed: true });
      await collectV3Lineages(env.copy, 2);
      assertEquals((await startOf(env, 1))?.fence, 1);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: removes only unrecorded bucket paths below the current lineage, rebuilt from their fence",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true, root: "file:/elsewhere" });
      await publish(env, 4, { confirmed: true });
      const stray = join(
        env.copy.datastorePath,
        "_control",
        "lineage",
        "000000000002",
      );
      await Deno.mkdir(stray, { recursive: true });
      await Deno.writeTextFile(join(stray, "stray.json"), "{}");
      const { store, removed } = recordingStore({
        listed: [
          "000000000001",
          "000000000002",
          "000000000003",
          "000000000004",
          "000000000005",
          "1",
          "junk",
          "000000000000",
          "000000000001-other",
          "../_blobs",
        ],
      });
      await collectV3Lineages(env.copy, 4, {
        replicaPaths: { root: env.root, store },
      });
      assertEquals(removed, ["000000000001"]);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: a failed listing of bucket paths is logged, and the records are still collected",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await publish(env, 2, { confirmed: true });
      const { store, removed } = recordingStore({ failList: true });
      await collectV3Lineages(env.copy, 2, {
        replicaPaths: { root: env.root, store },
      });
      assertEquals(removed, ["000000000001"]);
      assertEquals(await startOf(env, 1), undefined);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: a store bound to another replica root is never used, and every path and record is kept",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await publish(env, 2, { confirmed: true });
      const { store, removed } = recordingStore({ listed: ["000000000001"] });
      await collectV3Lineages(env.copy, 2, {
        replicaPaths: { root: "s3::other-bucket:team/root", store },
      });
      assertEquals(removed, []);
      assertEquals((await startOf(env, 1))?.fence, 1);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: a file replica removes its own paths and never calls the provider's store",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await Deno.mkdir(replicaPathFor(env.replica, 1), { recursive: true });
      await publish(env, 2, { confirmed: true });
      const { store, removed } = recordingStore({ listed: ["000000000001"] });
      await collectV3Lineages(env.copy, 2, {
        replicaPaths: { root: env.root, store },
      });
      assertEquals(await exists(replicaPathFor(env.replica, 1)), false);
      assertEquals(await startOf(env, 1), undefined);
      assertEquals(removed, []);
    });
  },
});

Deno.test({
  name:
    "publishV3Head: a fenced process's late head moves neither the lineage's head nor the copy back",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 5, { restored: false });
      const at = (writerFence: number, txid: string) =>
        publishV3Head(env.copy, {
          lineageFence: 5,
          writerFence,
          txid,
          mark: { cursor: Number.parseInt(txid, 16) },
        });
      assertEquals(await at(7, "0000000000000020"), true);
      assertEquals(await at(6, "0000000000000018"), false);
      const current = currentLineage(
        await lineageRegistryFor(env.copy.datastorePath).read(
          ReplicaRoot.of(env.root),
        ),
        ReplicaRoot.of(env.root),
      );
      assertEquals(current?.head?.writerFence, 7);
      assertEquals(
        (await readCopyState(await pathsOf(env)))?.txid,
        "0000000000000020",
      );
    });
  },
});

Deno.test({
  name:
    "prepareV3WriterLineage: two decisions at one fence in one process both succeed (swamp-club#3491)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await Promise.all([
        prepareV3WriterLineage(env.copy, 3, { restored: true }),
        prepareV3WriterLineage(env.copy, 3, { restored: true }),
      ]);
      const lineage = await lineageOf(env);
      assertEquals([lineage?.lineageFence, lineage?.lastFence], [3, 3]);
      assertEquals((await startOf(env, 3))?.replicaRoot, env.root);
    });
  },
});

Deno.test({
  name:
    "prepareV3WriterLineage: refuses a fence that went back to one this copy began a lineage at (swamp-club#3491)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 3, { restored: false });
      await prepareV3WriterLineage(env.copy, 4, { restored: false });
      await assertRejects(
        () => prepareV3WriterLineage(env.copy, 3, { restored: true }),
        V3ReplicationError,
        "went back to fence 3",
      );
      const lineage = await lineageOf(env);
      assertEquals([lineage?.lineageFence, lineage?.lastFence], [3, 4]);
    });
  },
});

Deno.test({
  name:
    "prepareV3WriterLineage: refuses its fence when another replica root claimed it (swamp-club#3491)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await writeLineage(await pathsOf(env), {
        replicaRoot: env.root,
        lineageFence: 7,
        lastFence: 7,
        previousLineages: [],
      });
      await publish(env, 7, { root: "file:/elsewhere" });
      await assertRejects(
        () => prepareV3WriterLineage(env.copy, 7, { restored: false }),
        V3ReplicationError,
        "under another replica root",
      );
    });
  },
});

Deno.test({
  name:
    "publishV3Head: a late head on an older lineage never moves copy.json back (swamp-club#3491)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 5, { restored: false });
      const at = (lineageFence: number, writerFence: number, txid: string) =>
        publishV3Head(env.copy, {
          lineageFence,
          writerFence,
          txid,
          mark: { cursor: Number.parseInt(txid, 16) },
        });
      await at(5, 5, "0000000000000004");
      await publish(env, 3);
      await at(3, 3, "0000000000000009");
      const held = await readCopyState(await pathsOf(env));
      assertEquals([held?.lineageFence, held?.txid], [5, "0000000000000004"]);
    });
  },
});

async function sharedWithOneCommit(env: Env): Promise<void> {
  const store = SqliteCommitStore.open(
    join(env.copy.datastorePath, "commits.db"),
  );
  try {
    await store.append(
      modelCommit(1, [
        await blobPut(
          "x",
          1,
          BlobRef.create({ sha256: "a".repeat(64), size: 1 }),
        ),
      ]),
    );
  } finally {
    await store.close();
  }
}

Deno.test({
  name:
    "makeV3CopyCurrent: a writer seeds a new copy from the shared commits.db only while no lineage was ever confirmed (swamp-club#3491)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await sharedWithOneCommit(env);
      await publish(env, 2, { confirmed: true, root: "file:/elsewhere" });
      await assertRejects(
        () => makeV3CopyCurrent(env.copy, { mode: "write", lockWaitMs: 1_000 }),
        V3ReplicaRootMismatchError,
      );
      assertEquals(await exists(env.copy.commitsDb), false);
      await lineageRegistryFor(env.copy.datastorePath).remove(2);
      const seeded = await makeV3CopyCurrent(env.copy, {
        mode: "write",
        lockWaitMs: 1_000,
      });
      assertEquals(seeded.restored?.lineageFence, undefined);
      const copy = SqliteCommitStore.open(env.copy.commitsDb);
      try {
        assertEquals((await copy.history()).storedCommits, 1);
      } finally {
        await copy.close();
      }
    });
  },
});

Deno.test({
  name:
    "makeV3CopyCurrent: a seeded copy's private dir is under the replicator's private root (swamp-club#3854)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await sharedWithOneCommit(env);
      await makeV3CopyCurrent(env.copy, { mode: "write", lockWaitMs: 1_000 });
      const own = await replicationPathsFor(
        env.copy.commitsDb,
        join(env.dir, "priv"),
      );
      assertEquals(await exists(own.privateDir), true);
      const host = await replicationPathsFor(env.copy.commitsDb);
      assertEquals(await exists(host.privateDir), false);
    });
  },
});

const S3_PROXIED: V3ReplicaSetting = {
  type: "s3",
  bucket: "bucket",
  path: "prefix",
  endpoint: "http://localhost:47441",
};

Deno.test({
  name:
    "prepareV3WriterLineage: a lineage another spelling of the S3 endpoint started is this replica's, never forked beside (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 9, {
        confirmed: true,
        root: "s3:http://localhost:47411/:bucket:prefix",
      });
      for (const restored of [true, false]) {
        const error = await assertRejects(
          () => prepareV3WriterLineage(env.copy, 5, { restored }),
          V3ReplicationError,
        );
        assert(error.cause instanceof V3LineageOutrankedError);
      }
      assertEquals(await startOf(env, 5), undefined, "nothing was started");
      await prepareV3WriterLineage(env.copy, 10, { restored: true });
      assertEquals(
        (await startOf(env, 10))?.replicaRoot,
        "s3:http://localhost:47441:bucket:prefix",
      );
    }, { setting: S3_PROXIED });
  },
});

Deno.test({
  name:
    "makeV3CopyCurrent: a reader is refused, never shown an empty datastore, when another bucket or path started the newest lineage (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, {
        confirmed: true,
        root: "s3:http://localhost:47441:bucket:elsewhere",
      });
      for (const mode of ["read", "write"] as const) {
        await assertRejects(
          () => makeV3CopyCurrent(env.copy, { mode, lockWaitMs: 1_000 }),
          Error,
          "was started under replica root s3:http://localhost:47441:bucket:elsewhere",
        );
      }
      assertEquals(await exists(env.copy.commitsDb), false);
    }, { setting: S3_PROXIED });
  },
});

const PROXIED_BUCKET_ROOT = "s3:http://proxy:47441:bucket:team/root";

Deno.test({
  name:
    "prepareV3WriterLineage: a new lineage's start names the current lineage it continues (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true, root: PROXIED_BUCKET_ROOT });
      await prepareV3WriterLineage(env.copy, 5, { restored: true });
      assertEquals((await startOf(env, 5))?.follows, 3);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: lineages a fork before swamp-club#3801 left under two endpoint spellings are kept in every later collection (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      await publish(env, 4, { confirmed: true, root: PROXIED_BUCKET_ROOT });
      await publish(env, 6, { confirmed: true, follows: 4 });
      const first = recordingStore();
      await collectV3Lineages(env.copy, 6, {
        replicaPaths: { root: env.root, store: first.store },
      });
      assertEquals(first.removed, ["000000000004"], "6 continues 4, not 3");
      await publish(env, 8, { confirmed: true, follows: 6 });
      const second = recordingStore();
      await collectV3Lineages(env.copy, 8, {
        replicaPaths: { root: env.root, store: second.store },
      });
      assertEquals(second.removed, ["000000000006"]);
      assert(await startOf(env, 3) !== undefined, "3 is kept");
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: with one history, lineages of every endpoint spelling below the current one are collected (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 1, { confirmed: true });
      await publish(env, 5, {
        confirmed: true,
        root: PROXIED_BUCKET_ROOT,
        follows: 1,
      });
      await publish(env, 6, { confirmed: true, follows: 5 });
      const { store, removed } = recordingStore();
      await collectV3Lineages(env.copy, 6, {
        replicaPaths: { root: env.root, store },
      });
      assertEquals(removed, ["000000000001", "000000000005"]);
      assertEquals(await startOf(env, 1), undefined);
      assertEquals(await startOf(env, 5), undefined);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "collectV3Lineages: an upgraded checkout's lineage an older swamp superseded without seeing it is kept (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      await publish(env, 5, {
        confirmed: true,
        root: PROXIED_BUCKET_ROOT,
        follows: 3,
      });
      await publish(env, 6, { confirmed: true });
      await publish(env, 7, { confirmed: true, follows: 6 });
      const { store, removed } = recordingStore();
      await collectV3Lineages(env.copy, 7, {
        replicaPaths: { root: env.root, store },
      });
      assertEquals(removed, ["000000000003", "000000000006"]);
      assert(await startOf(env, 5) !== undefined, "5 is kept");
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "assertV3ChunksCollectable: every deferral while lineages are kept names them and how to resolve them (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      await publish(env, 5, { confirmed: true, root: PROXIED_BUCKET_ROOT });
      await publish(env, 7, { confirmed: true, follows: 5 });
      const registry = lineageRegistryFor(env.copy.datastorePath);
      await registry.keep(3);
      for (let run = 0; run < 2; run++) {
        const error = await assertRejects(
          () => assertV3ChunksCollectable(env.copy),
          V3ChunkCollectionDeferredError,
        );
        assertStringIncludes(
          error.message,
          "1 replication lineage(s) (000000000003) are kept",
        );
        assertStringIncludes(error.message, "swamp doctor datastores");
      }
      assertEquals(
        (await v3KeptLineages(env.copy.datastorePath)).map((l) => l.fence),
        [3],
      );
      await registry.remove(3);
      assertEquals(await v3KeptLineages(env.copy.datastorePath), []);
      assertEquals([...await registry.kept()], []);
    }, { setting: BUCKET_REPLICA });
  },
});

Deno.test({
  name:
    "pruneV3Heads: prunes a lineage's heads only on every 16th writer fence, keeping the newest below its own (swamp-club#3803)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      const registry = lineageRegistryFor(env.copy.datastorePath);
      for (const writer of [4, 5, 15, V3_HEAD_PRUNE_EVERY]) {
        await registry.publishHead({
          fence: 3,
          txid: "0000000000000002",
          writerFence: writer,
          mark: { cursor: 0 },
          publishedAt: AT,
        });
      }
      const heads = async () =>
        (await v3ControlPlaneAt(env.copy.datastorePath).list(
          "lineage/000000000003/",
        )).filter((key) => key.includes("/head-")).length;
      await pruneV3Heads(env.copy, 3, 15);
      assertEquals(await heads(), 5);
      await pruneV3Heads(env.copy, 3, V3_HEAD_PRUNE_EVERY);
      assertEquals(await heads(), 2);
    });
  },
});

Deno.test({
  name:
    "pruneV3Heads: a long-lived writer prunes its fence's heads once, not on every sync (swamp-club#5113)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      const registry = lineageRegistryFor(env.copy.datastorePath);
      const fence = 2 * V3_HEAD_PRUNE_EVERY;
      const heads = async () =>
        (await v3ControlPlaneAt(env.copy.datastorePath).list(
          "lineage/000000000003/",
        )).filter((key) => key.includes("/head-")).length;
      for (const writer of [fence - 2, fence - 1, fence]) {
        await registry.publishHead({
          fence: 3,
          txid: "0000000000000002",
          writerFence: writer,
          mark: { cursor: 0 },
          publishedAt: AT,
        });
      }
      await pruneV3Heads(env.copy, 3, fence);
      const after = await heads();
      // an older head written after the prune stays: the fence pruned once
      await registry.publishHead({
        fence: 3,
        txid: "0000000000000002",
        writerFence: fence - 3,
        mark: { cursor: 0 },
        publishedAt: AT,
      });
      for (let sync = 0; sync < 4; sync++) {
        await pruneV3Heads(env.copy, 3, fence);
      }
      assertEquals(await heads(), after + 1);
    });
  },
});

Deno.test({
  name:
    "pruneV3Heads: a lineage it cannot prune leaves the publish alone (swamp-club#3803)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      await pruneV3Heads(env.copy, 3, 2 * V3_HEAD_PRUNE_EVERY);
      let lineageDir: string | undefined;
      for await (const entry of walk(env.copy.datastorePath)) {
        if (entry.name === "started.json") lineageDir = dirname(entry.path);
      }
      assert(lineageDir !== undefined);
      await Deno.chmod(lineageDir, 0o000);
      try {
        // the next fence that prunes: this process pruned the one before
        await pruneV3Heads(env.copy, 3, 3 * V3_HEAD_PRUNE_EVERY);
      } finally {
        await Deno.chmod(lineageDir, 0o755);
      }
    });
  },
});

Deno.test({
  name:
    "restartsBrokenLineage: restarts only a lineage found broken, and never from a copy that fails its own check (swamp-club#3935)",
  ignore: !UNIX,
  async fn() {
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-broken-" }),
    );
    try {
      const commitsDb = join(dir, "commits.db");
      const store = SqliteCommitStore.open(commitsDb);
      await store.close();
      const paths = await replicationPathsFor(commitsDb, join(dir, "priv"));
      await ensureSharedDir(paths);
      const lineage = {
        replicaRoot: "file:/r",
        lineageFence: 4,
        lastFence: 6,
        previousLineages: [],
      };
      const verdict = {
        lineageFence: 4,
        txid: "0000000000000009",
        checkedAt: AT,
        ok: false,
        error: "the restored database failed SQLite's integrity check",
      };
      assertEquals(await restartsBrokenLineage(paths, lineage), false);
      await writeReplicaVerification(paths, { ...verdict, ok: true });
      assertEquals(await restartsBrokenLineage(paths, lineage), false);
      await writeReplicaVerification(paths, { ...verdict, lineageFence: 3 });
      assertEquals(await restartsBrokenLineage(paths, lineage), false);
      await writeReplicaVerification(paths, verdict);
      assertEquals(quickCheck(commitsDb), "ok");
      assertEquals(await restartsBrokenLineage(paths, lineage), true);
      // Broken, but the copy is damaged too: a restart would only spread it.
      await Deno.writeFile(commitsDb, new TextEncoder().encode("not sqlite"));
      assert(quickCheck(commitsDb) !== "ok");
      assertEquals(await restartsBrokenLineage(paths, lineage), false);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "publishV3Head: a lineage's confirmation is written once per process, not on every sync",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await prepareV3WriterLineage(env.copy, 5, { restored: false });
      const at = (txid: string) =>
        publishV3Head(env.copy, {
          lineageFence: 5,
          writerFence: 7,
          txid,
          mark: { cursor: Number.parseInt(txid, 16) },
        });
      assertEquals(await at("0000000000000020"), true);
      const confirmed = join(
        env.copy.datastorePath,
        "_control",
        "lineage",
        "000000000005",
        "confirmed.json",
      );
      // Gone from storage, the marker shows whether a later sync asks again.
      await Deno.remove(confirmed);
      assertEquals(await at("0000000000000021"), false);
      assertEquals(await exists(confirmed), false);
    });
  },
});

Deno.test({
  name:
    "makeV3CopyCurrent: an abort while another process holds the restore lock ends the wait, and the copy is left unrestored (swamp-club#4679)",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      const paths = await pathsOf(env);
      const held = await Deno.open(paths.restoreLock, {
        read: true,
        write: true,
        create: true,
      });
      const stop = new AbortController();
      const reason = new Error("the lease lapsed");
      // past the cheap checks, into the restore-lock wait
      const timer = setTimeout(() => stop.abort(reason), 300);
      try {
        await held.lock(true);
        const error = await makeV3CopyCurrent(env.copy, {
          mode: "read",
          lockWaitMs: 30_000,
          signal: stop.signal,
        }).then(() => undefined, (e: unknown) => e);
        assertEquals(error, reason);
        assertEquals(await readCopyState(paths), undefined);
        assertEquals(await exists(env.copy.commitsDb), false);
      } finally {
        clearTimeout(timer);
        held.close();
      }
    });
  },
});

const FULL_READ_OF_3 = [
  "list lineage/",
  "get lineage/000000000003/started.json",
  "get lineage/000000000003/confirmed.json",
  "get lineage/000000000003/head-000000000003.json",
];

interface Held {
  /** the lineage requests this process's control-plane stores made since `from` */
  since(from: number): string[];
  readonly requests: ControlPlaneRequest[];
}

/**
 * a copy current on confirmed lineage 3, whose writer lease this process holds
 * at fence 4; every request its control-plane stores answer is recorded
 */
async function withHeldCopy(
  fn: (env: Env, held: Held) => Promise<void>,
): Promise<void> {
  await withCopy(async (env) => {
    await publish(env, 3, { confirmed: true });
    const paths = await pathsOf(env);
    await Deno.writeFile(env.copy.commitsDb, new Uint8Array());
    await writeCopyState(paths, {
      replicaRoot: env.root,
      lineageFence: 3,
      txid: "0000000000000001",
    });
    await writeLineage(paths, {
      replicaRoot: env.root,
      lineageFence: 3,
      lastFence: 3,
      previousLineages: [],
    });
    const requests: ControlPlaneRequest[] = [];
    using _wrapped = wrapV3ControlPlaneForTesting((store) =>
      countingControlPlane(store, requests).store
    );
    const release = await acquireV3WriterLock(env.copy.datastorePath, {
      maxWaitMs: 0,
      fenceStore: {
        writerFence: () => 3,
        raiseWriterFence: () => Promise.resolve(),
      },
    });
    try {
      assertEquals(v3WriterFence(env.copy.datastorePath), 4);
      await fn(env, {
        requests,
        // the lease's own renewals are left out
        since: (from) =>
          requests.slice(from)
            .filter((request) => request.key.startsWith("lineage/"))
            .map((request) => `${request.op} ${request.key}`),
      });
    } finally {
      clearV3LineageSnapshots();
      await release();
    }
  });
}

function refresh(env: Env) {
  return makeV3CopyCurrent(env.copy, {
    mode: "write",
    writerFence: v3WriterFence(env.copy.datastorePath)!,
    lockWaitMs: 0,
  });
}

/** a registry write by another process, which this one does not see made */
function otherProcess(env: Env): LineageRegistry {
  return new LineageRegistry(
    new FileSystemControlPlaneStore(env.copy.datastorePath),
  );
}

Deno.test({
  name:
    "a writer's hold reads the lineage registry once: the lineage step checks it with one listing and the head publish skips the confirmation the registry already holds (swamp-club#5213)",
  ignore: !UNIX,
  async fn() {
    await withHeldCopy(async (env, held) => {
      const from = held.requests.length;
      assertEquals(await refresh(env), {});
      await prepareV3WriterLineage(env.copy, 4, { restored: false });
      const lineage = await lineageOf(env);
      assertEquals([lineage?.lineageFence, lineage?.lastFence], [3, 4]);
      const first = await publishV3Head(env.copy, {
        lineageFence: 3,
        writerFence: 4,
        txid: "0000000000000002",
        mark: { cursor: 1 },
      });
      assertEquals(first, false);
      assertEquals(held.since(from), [
        ...FULL_READ_OF_3,
        "list lineage/",
        "put lineage/000000000003/head-000000000004.json",
      ]);
    });
  },
});

Deno.test({
  name:
    "the hold's lineage snapshot: a start another process made between the refresh and the lineage step is seen (swamp-club#5213)",
  ignore: !UNIX,
  async fn() {
    await withHeldCopy(async (env, held) => {
      await refresh(env);
      await otherProcess(env).start({
        fence: 9,
        holder: "other",
        replicaRoot: env.root,
        startedAt: AT,
      });
      const from = held.requests.length;
      await assertRejects(
        () => prepareV3WriterLineage(env.copy, 4, { restored: false }),
        V3ReplicationError,
        "started by a newer writer",
      );
      assertEquals(held.since(from).slice(0, 2), [
        "list lineage/",
        "list lineage/",
      ]);
    });
  },
});

Deno.test({
  name:
    "the hold's lineage snapshot: a registry write by this process, a restore, a new or lost fence, and the close each drop it (swamp-club#5213)",
  ignore: !UNIX,
  async fn() {
    const cases: [string, (env: Env) => Promise<number>][] = [
      ["a registry write", async (env) => {
        await lineageRegistryFor(env.copy.datastorePath).keep(3);
        return 4;
      }],
      ["a restore", async (env) => {
        const paths = await pathsOf(env);
        await writeCopyState(paths, {
          replicaRoot: env.root,
          lineageFence: 3,
          txid: "0000000000000000",
        });
        const lock = await Deno.open(paths.restoreLock, {
          read: true,
          write: true,
          create: true,
        });
        try {
          await lock.lock(true);
          await assertRejects(() => refresh(env), Error, "must be restored");
        } finally {
          lock.close();
        }
        return 4;
      }],
      ["a new fence", async (env) => {
        assertEquals(await advanceV3WriterLease(env.copy.datastorePath), 5);
        return 5;
      }],
      ["a lost fence", async (env) => {
        await new FileSystemControlPlaneStore(env.copy.datastorePath)
          .putIfAbsent(fenceKey(5), new TextEncoder().encode("{}"));
        await assertRejects(() => checkV3WriterLease(env.copy.datastorePath));
        return 4;
      }],
      ["the close", () => {
        clearV3LineageSnapshots();
        return Promise.resolve(4);
      }],
    ];
    for (const [name, drop] of cases) {
      await withHeldCopy(async (env, held) => {
        await refresh(env);
        const fence = await drop(env);
        const from = held.requests.length;
        await prepareV3WriterLineage(env.copy, fence, { restored: false })
          .catch(() => {});
        assertEquals(held.since(from).slice(0, 4), FULL_READ_OF_3, name);
      });
    }
  },
});

Deno.test({
  name:
    "makeV3CopyCurrent: a read that must be current fails where another read of a behind copy would read it as last restored",
  ignore: !UNIX,
  async fn() {
    await withCopy(async (env) => {
      await publish(env, 3, { confirmed: true });
      const paths = await pathsOf(env);
      await SqliteCommitStore.open(env.copy.commitsDb).close();
      await writeCopyState(paths, {
        replicaRoot: env.root,
        lineageFence: 3,
        txid: "0000000000000000",
      });
      const held = await Deno.open(paths.restoreLock, {
        read: true,
        write: true,
        create: true,
      });
      try {
        await held.lock(true);
        assertEquals(
          await makeV3CopyCurrent(env.copy, { mode: "read", lockWaitMs: 0 }),
          {},
        );
        await assertRejects(
          () =>
            makeV3CopyCurrent(env.copy, {
              mode: "read",
              lockWaitMs: 0,
              mustBeCurrent: true,
            }),
          Error,
          "must be restored",
        );
      } finally {
        held.close();
      }
    });
  },
});
