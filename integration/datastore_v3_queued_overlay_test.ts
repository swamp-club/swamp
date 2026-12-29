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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  metadata,
  MODEL_TYPE,
  modelCommit,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import type { QueuedOverlay } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import {
  dataVersionOp,
  putOp,
  tombstoneOp,
} from "../src/domain/datastore_v3/op.ts";
import { SOLO_NAMESPACE } from "../src/domain/data/namespace.ts";
import type { ChunkStore } from "../src/domain/datastore_v3/chunk_store.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  catalogVersions,
  fileText,
  ID,
  intent,
  nameDir,
  PARTITION,
  pinQueued,
  queuedEntry,
  recoverPath,
  repoData,
  saveOps,
  utf8,
  withCheckout,
} from "./queued_offline_harness.ts";

for (const overlaid of [true, false]) {
  Deno.test(
    `SqliteReadModel.recover: a dropped unit's sweep in the command that queued a write offline ${
      overlaid ? "shows" : "would hide"
    } the queued version again, latest and catalog included (swamp-club#5331)`,
    async () => {
      await withCheckout(["a", "b"], async (checkout) => {
        const { env, root } = checkout;
        const writer = checkout.writer("this-command", "unit-q");
        const xOpened = Date.now() - 2_000;
        await writer.repo.save(
          MODEL_TYPE,
          ID,
          repoData("b"),
          utf8("b@2 queued"),
        );
        const q = await queuedEntry(
          root,
          [{ name: "b", version: 2 }],
          "unit-q",
          1,
        );
        await pinQueued(env, ["b"], "unit-q");
        const x = checkout.writer("this-command", "unit-x");
        await x.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 dropped"));
        const queued: QueuedOverlay[] = overlaid
          ? [{ commit: q.commit, foreignKeys: new Set() }]
          : [];
        const readModel = env.openReadModel({
          queuedOverlay: () => Promise.resolve(queued),
        });
        try {
          // recoverDroppedWork's options, without a pending rule
          await recoverPath(readModel, {
            since: xOpened,
            admits: () => true,
            signal: AbortSignal.timeout(30_000),
            entry: "dropped_work",
            droppedDirs: [`${nameDir("a")}/2`],
            journaled: true,
            targeted: true,
          });
        } finally {
          await readModel.close();
        }
        const shown = {
          raw: await fileText(root, `${nameDir("b")}/2/raw`),
          latest: await fileText(root, `${nameDir("b")}/latest`),
          catalog: catalogVersions(env, "b"),
        };
        if (!overlaid) {
          assertEquals(shown.raw, null);
          return;
        }
        assertEquals(shown, {
          raw: "b@2 queued",
          latest: "2",
          catalog: { versions: [1, 2], latest: 2 },
        });
        // it lands as queued, and the catch-up replaces it with serve's commit
        await env.store.append(
          modelCommit(3, q.commit.ops, {
            partition: PARTITION,
            txnId: "landed-q",
          }),
        );
        const reader = env.openReadModel();
        try {
          await reader.catchUp(AbortSignal.timeout(30_000));
        } finally {
          await reader.close();
        }
        assertEquals({
          raw: await fileText(root, `${nameDir("b")}/2/raw`),
          latest: await fileText(root, `${nameDir("b")}/latest`),
          catalog: catalogVersions(env, "b"),
        }, shown);
      });
    },
  );
}

Deno.test("SqliteReadModel.recover: a full rebuild shows a queued version again, and never over a version an applied commit holds at that number (swamp-club#5331)", async () => {
  await withCheckout(["b"], async (checkout) => {
    const { env, root } = checkout;
    const writer = checkout.writer("this-command", "unit-q");
    await writer.repo.save(MODEL_TYPE, ID, repoData("b"), utf8("b@2 queued"));
    const q = await queuedEntry(root, [{ name: "b", version: 2 }], "unit-q", 1);
    // another member's b v2 is applied while ours is still queued
    await env.store.append(
      modelCommit(
        2,
        await saveOps("b", 2),
        { partition: PARTITION, txnId: "theirs-b2" },
      ),
    );
    const readModel = env.openReadModel({
      queuedOverlay: () =>
        Promise.resolve([{
          commit: q.commit,
          foreignKeys: new Set([
            `${nameDir("b")}/2/raw`,
            `${nameDir("b")}/latest`,
          ]),
        }]),
    });
    try {
      await readModel.catchUp(AbortSignal.timeout(30_000));
      await recoverPath(readModel, {
        since: 0,
        admits: () => true,
        signal: AbortSignal.timeout(30_000),
        entry: "view_change",
      });
    } finally {
      await readModel.close();
    }
    assertEquals({
      raw: await fileText(root, `${nameDir("b")}/2/raw`),
      latest: await fileText(root, `${nameDir("b")}/latest`),
      catalog: catalogVersions(env, "b"),
    }, {
      raw: "b@2 committed",
      latest: "2",
      catalog: { versions: [1, 2], latest: 2 },
    });
  });
});

Deno.test("SqliteReadModel.recover: a queued delete stays unseen until it lands, so the files, the catalog and latest still agree after a recovery (swamp-club#5331)", async () => {
  await withCheckout(["b"], async (checkout) => {
    const { env, root } = checkout;
    const remove = (file: string) =>
      tombstoneOp({
        intent: createIntent(
          {
            kind: "data.delete",
            name: "b",
            version: 1,
            model: modelRef(MODEL_TYPE, ID),
          } as never,
        ),
        key: RecordKey.create(`${nameDir("b")}/1/${file}`),
      });
    const queued = modelCommit(101, [remove("raw"), remove("metadata.yaml")], {
      partition: PARTITION,
      txnId: "queued-delete",
    });
    const readModel = env.openReadModel({
      queuedOverlay: () =>
        Promise.resolve([{ commit: queued, foreignKeys: new Set<string>() }]),
    });
    try {
      await recoverPath(readModel, {
        since: 0,
        admits: () => true,
        signal: AbortSignal.timeout(30_000),
        entry: "view_change",
      });
    } finally {
      await readModel.close();
    }
    assertEquals({
      raw: await fileText(root, `${nameDir("b")}/1/raw`),
      latest: await fileText(root, `${nameDir("b")}/latest`),
      catalog: catalogVersions(env, "b"),
    }, {
      raw: "b@1 committed",
      latest: "1",
      catalog: { versions: [1], latest: 1 },
    });
  });
});

/** a chunk the store says it holds but cannot read back, as a torn read does */
function unreadableChunks(
  store: ChunkStore,
  onRead: () => void = () => {},
): ChunkStore {
  return new Proxy(store, {
    get(target, property) {
      if (property === "missing") return () => Promise.resolve([]);
      if (property === "read") {
        return () =>
          new ReadableStream({
            start(controller) {
              onRead();
              controller.error(new Error("chunk read failed"));
            },
          });
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

Deno.test("SqliteReadModel.recover: a queued entry that fails partway never leaves an existing file it would overwrite removed, and latest still names a present version (swamp-club#5331)", async () => {
  await withCheckout(["b"], async (checkout) => {
    const { env, root } = checkout;
    const blob = await env.chunkStore.write(
      SOLO_NAMESPACE,
      utf8("b@2 queued"),
      AbortSignal.timeout(30_000),
    );
    const queued = modelCommit(101, [
      await putOp({
        intent: intent("b", 2),
        key: RecordKey.create(`${nameDir("b")}/latest`),
        inline: btoa("2"),
      }),
      dataVersionOp({
        key: RecordKey.create(`${nameDir("b")}/2/metadata.yaml`),
        metadata: metadata("b", 2) as never,
      }),
      await putOp({
        intent: intent("b", 2),
        key: RecordKey.create(`${nameDir("b")}/2/raw`),
        blob,
      }),
    ], { partition: PARTITION, txnId: "queued-torn" });
    const readModel = env.openReadModel({
      chunkStore: unreadableChunks(env.chunkStore),
      queuedOverlay: () =>
        Promise.resolve([{ commit: queued, foreignKeys: new Set<string>() }]),
    });
    try {
      await recoverPath(readModel, {
        since: 0,
        admits: () => true,
        signal: AbortSignal.timeout(30_000),
        entry: "view_change",
      });
    } finally {
      await readModel.close();
    }
    assertEquals({
      raw: await fileText(root, `${nameDir("b")}/2/raw`),
      latest: await fileText(root, `${nameDir("b")}/latest`),
      catalog: catalogVersions(env, "b"),
    }, {
      raw: null,
      latest: "1",
      catalog: { versions: [1], latest: 1 },
    });
  });
});

/** a queued entry that moves a's latest to 2 and then overwrites b's v1 raw */
async function twoOverwrites(env: { chunkStore: ChunkStore }) {
  const blob = await env.chunkStore.write(
    SOLO_NAMESPACE,
    utf8("b@1 queued"),
    AbortSignal.timeout(30_000),
  );
  return modelCommit(101, [
    await putOp({
      intent: intent("a", 2),
      key: RecordKey.create(`${nameDir("a")}/2/raw`),
      inline: btoa("a@2 queued"),
    }),
    dataVersionOp({
      key: RecordKey.create(`${nameDir("a")}/2/metadata.yaml`),
      metadata: metadata("a", 2) as never,
    }),
    await putOp({
      intent: intent("a", 2),
      key: RecordKey.create(`${nameDir("a")}/latest`),
      inline: btoa("2"),
    }),
    await putOp({
      intent: intent("b", 1),
      key: RecordKey.create(`${nameDir("b")}/1/raw`),
      blob,
    }),
  ], { partition: PARTITION, txnId: "queued-two" });
}

for (const aborted of [false, true]) {
  Deno.test(
    `SqliteReadModel.recover: a queued entry whose second overwrite ${
      aborted ? "is aborted" : "fails"
    } restores the file it already overwrote, so latest names a present version (swamp-club#5321)`,
    async () => {
      await withCheckout(["a", "b"], async (checkout) => {
        const { env, root } = checkout;
        const queued = await twoOverwrites(env);
        const abort = new AbortController();
        const chunkStore = unreadableChunks(env.chunkStore, () => {
          if (aborted) abort.abort(new DOMException("aborted", "AbortError"));
        });
        const readModel = env.openReadModel({
          chunkStore,
          queuedOverlay: () =>
            Promise.resolve([{
              commit: queued,
              foreignKeys: new Set<string>(),
            }]),
        });
        try {
          await recoverPath(readModel, {
            since: 0,
            admits: () => true,
            signal: aborted ? abort.signal : AbortSignal.timeout(30_000),
            entry: "view_change",
          }).catch((error) => {
            if (!aborted) throw error;
          });
        } finally {
          await readModel.close();
        }
        assertEquals({
          aRaw: await fileText(root, `${nameDir("a")}/2/raw`),
          aLatest: await fileText(root, `${nameDir("a")}/latest`),
          bRaw: await fileText(root, `${nameDir("b")}/1/raw`),
        }, { aRaw: null, aLatest: "1", bRaw: "b@1 committed" });
        // restored in full, so the run's stash is gone
        assertEquals(
          await Deno.stat(join(root, "_datastore_v3_overlay_undo")).then(
            () => true,
            () => false,
          ),
          false,
        );
        if (!aborted) {
          assertEquals(catalogVersions(env, "a"), { versions: [1], latest: 1 });
        }
      });
    },
  );
}

Deno.test("SqliteReadModel.recover: a queued key another writer removed after the entry's base is not shown again, outside data/ too (swamp-club#5321)", async () => {
  await withCheckout(["b"], async (checkout) => {
    const { env, root } = checkout;
    const key = `outputs/${MODEL_TYPE.normalized}/create/x.yaml`;
    const queued = modelCommit(101, [
      await putOp({
        intent: intent("b", 1),
        key: RecordKey.create(key),
        inline: btoa("queued output"),
      }),
    ], { partition: PARTITION, txnId: "queued-output" });
    const readModel = env.openReadModel({
      queuedOverlay: () =>
        Promise.resolve([{ commit: queued, foreignKeys: new Set([key]) }]),
    });
    try {
      await recoverPath(readModel, {
        since: 0,
        admits: () => true,
        signal: AbortSignal.timeout(30_000),
        entry: "view_change",
      });
    } finally {
      await readModel.close();
    }
    assertEquals(await fileText(root, key), null);
  });
});

Deno.test("SqliteReadModel.recover: a queued blob already on disk with the same bytes is not written again by a later recovery (swamp-club#5321)", async () => {
  await withCheckout(["a", "b"], async (checkout) => {
    const { env, root } = checkout;
    const blob = await env.chunkStore.write(
      SOLO_NAMESPACE,
      utf8("b@2 queued"),
      AbortSignal.timeout(30_000),
    );
    const queued = modelCommit(101, [
      await putOp({
        intent: intent("b", 2),
        key: RecordKey.create(`${nameDir("b")}/2/raw`),
        blob,
      }),
      dataVersionOp({
        key: RecordKey.create(`${nameDir("b")}/2/metadata.yaml`),
        metadata: metadata("b", 2) as never,
      }),
    ], { partition: PARTITION, txnId: "queued-blob" });
    const recoverOnce = async () => {
      const readModel = env.openReadModel({
        queuedOverlay: () =>
          Promise.resolve([{ commit: queued, foreignKeys: new Set<string>() }]),
      });
      try {
        // a sweep of another name, as a dropped unit's leaves b alone
        await recoverPath(readModel, {
          since: Date.now() - 2_000,
          admits: () => true,
          signal: AbortSignal.timeout(30_000),
          entry: "dropped_work",
          droppedDirs: [`${nameDir("a")}/2`],
          journaled: true,
          targeted: true,
        });
      } finally {
        await readModel.close();
      }
    };
    await recoverOnce();
    const raw = join(root, ...`${nameDir("b")}/2/raw`.split("/"));
    assertEquals(await Deno.readTextFile(raw), "b@2 queued");
    const old = new Date(1_000_000);
    await Deno.utime(raw, old, old);
    await recoverOnce();
    assertEquals((await Deno.stat(raw)).mtime?.getTime(), old.getTime());
  });
});
