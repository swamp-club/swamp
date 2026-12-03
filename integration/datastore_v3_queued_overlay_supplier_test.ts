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
import { outboxKeyOf } from "../src/domain/datastore_v3/commit_outbox.ts";
import type { Commit } from "../src/domain/datastore_v3/commit.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import { putOp, tombstoneOp } from "../src/domain/datastore_v3/op.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  MODEL_TYPE,
  modelCommit,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import type { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { queuedOverlayOf } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { withV3Env } from "./datastore_v3_read_model_helpers.ts";
import { ID, nameDir, PARTITION } from "./queued_offline_harness.ts";

const OTHER_ID = "7a2b3c4d-5e6f-4a70-8b9c-0d1e2f3a4b5c";
const OTHER = partitionOf({ kind: "model", type: MODEL_TYPE, id: OTHER_ID });

async function put(key: string, text: string, id = ID) {
  return await putOp({
    intent: createIntent(
      {
        kind: "data.save",
        name: "x",
        version: 1,
        model: modelRef(MODEL_TYPE, id),
      } as never,
    ),
    key: RecordKey.create(key),
    inline: btoa(text),
  });
}

function remove(key: string) {
  return tombstoneOp({
    intent: createIntent(
      {
        kind: "data.delete",
        name: "x",
        version: 1,
        model: modelRef(MODEL_TYPE, ID),
      } as never,
    ),
    key: RecordKey.create(key),
  });
}

Deno.test("queuedOverlayOf: each offline entry's foreign keys are the keys a commit after its own base touched, this checkout's own landed offline writes excluded, across names, partitions and bases (swamp-club#5321)", async () => {
  await withV3Env(async (env) => {
    const outbox = new SqliteCommitOutbox(join(env.dir, "outbox.db"));
    try {
      const aLatest = `${nameDir("a")}/latest`;
      const bLatest = `${nameDir("b")}/latest`;
      const cRaw = `${nameDir("c")}/1/raw`;
      const other = `data/${MODEL_TYPE.normalized}/${OTHER_ID}/d/latest`;
      await env.store.append(
        modelCommit(1, [await put(aLatest, "1")], {
          partition: PARTITION,
          txnId: "h-1",
        }),
      );
      const queue = async (
        txnId: string,
        partition: typeof PARTITION,
        seq: number,
        commit: Commit,
        offline = true,
      ) =>
        await outbox.prepare({
          commit,
          unitId: `unit-${txnId}`,
          base: { seq, txnId: seq === 0 ? undefined : "h-1" },
          ...(offline ? { queuedOffline: true } : {}),
        });
      // e1 queued at base 1 on two names, e2 at base 3, e3 on another
      // partition, a prepared one and a landed one left out
      await queue(
        "q1",
        PARTITION,
        1,
        modelCommit(101, [await put(aLatest, "2"), await put(cRaw, "c")], {
          partition: PARTITION,
          txnId: "q1",
        }),
      );
      await env.store.append(
        modelCommit(2, [await put(aLatest, "foreign")], {
          partition: PARTITION,
          txnId: "f-2",
        }),
      );
      const own = modelCommit(3, [await put(bLatest, "own")], {
        partition: PARTITION,
        txnId: "own-3",
      });
      await env.store.append(own);
      await outbox.recordLandedOffline(outboxKeyOf(own), Date.now(), 60_000);
      await queue(
        "q2",
        PARTITION,
        3,
        modelCommit(102, [await put(cRaw, "c2"), await put(aLatest, "3")], {
          partition: PARTITION,
          txnId: "q2",
        }),
      );
      await env.store.append(
        modelCommit(4, [remove(cRaw)], {
          partition: PARTITION,
          txnId: "f-4",
        }),
      );
      await queue(
        "q3",
        OTHER,
        0,
        modelCommit(103, [await put(other, "1", OTHER_ID)], {
          partition: OTHER,
          txnId: "q3",
        }),
      );
      await queue(
        "prepared",
        PARTITION,
        1,
        modelCommit(104, [await put(aLatest, "p")], {
          partition: PARTITION,
          txnId: "prepared",
        }),
        false,
      );
      await queue(
        "landed",
        PARTITION,
        1,
        modelCommit(105, [await put(aLatest, "l")], {
          partition: PARTITION,
          txnId: "landed",
        }),
      );
      await env.store.append(
        modelCommit(5, [await put(`${nameDir("e")}/latest`, "l")], {
          partition: PARTITION,
          txnId: "landed",
        }),
      );

      const overlay = await queuedOverlayOf(env.store, outbox, "");
      const seen = (keys: { has(key: string): boolean } | "all") =>
        keys === "all"
          ? "all"
          : [aLatest, bLatest, cRaw, other].filter((key) => keys.has(key));
      assertEquals(
        overlay.map(({ commit, foreignKeys }) => [
          commit.txnId,
          seen(foreignKeys),
        ]),
        [
          ["q1", [aLatest, cRaw]],
          ["q2", [cRaw]],
          ["q3", []],
        ],
      );

      const unreadable = new Proxy(env.store, {
        get(target, property, receiver) {
          if (property === "readPartition") {
            return () => Promise.reject(new Error("compacted"));
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as SqliteCommitStore;
      assertEquals(
        (await queuedOverlayOf(unreadable, outbox, "")).map((one) =>
          seen(one.foreignKeys)
        ),
        ["all", "all", "all"],
      );
    } finally {
      await outbox.close();
    }
  });
});
