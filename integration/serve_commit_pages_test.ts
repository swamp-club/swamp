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

import { assert, assertEquals } from "@std/assert";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { Commit } from "../src/domain/datastore_v3/commit.ts";
import { putOp } from "../src/domain/datastore_v3/op.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  COMMIT_PAGE_BUDGET_MS,
  MAX_COMMIT_PAGE_BYTES,
} from "../src/serve/datastore_api.ts";
import {
  countFeedReads,
  getJson,
  partitionPath,
  seedHistory,
  type Server,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";

const INLINE_BYTES = 8 * 1024;
const OPS = 100;
/** enough commits of OPS inline records that one page cannot hold them all */
const LARGE_COMMITS = 15;

async function seedLarge(server: Server): Promise<void> {
  const type = server.modelType.normalized;
  const partition = partitionOf({
    kind: "model",
    type: server.modelType,
    id: server.model.id,
  });
  const fence = server.v3.commitStore.writerFence();
  const inline = btoa("x".repeat(INLINE_BYTES));
  for (let seq = 1; seq <= LARGE_COMMITS; seq++) {
    const ops = [];
    for (let i = 0; i < OPS; i++) {
      ops.push(
        await putOp({
          intent: {
            kind: "data.save",
            model: { type, id: server.model.id },
            name: `d${i}`,
            version: seq,
          },
          key: RecordKey.create(
            `data/${type}/${server.model.id}/d${i}/${seq}/raw`,
          ),
          inline,
        }),
      );
    }
    await server.v3.commitStore.append(Commit.create({
      seq,
      partition,
      namespace: server.v3.namespace,
      txnId: crypto.randomUUID(),
      writer: { host: "host-a", pid: 4242, instance: "cli-1" },
      at: "2026-11-04T00:00:00.000Z",
      ...(fence === undefined ? {} : { fence }),
      ops,
    }));
  }
}

interface FeedPage {
  readonly changes: readonly { readonly cursor: number }[];
  readonly cursor: number;
  readonly more: boolean;
}

interface PartitionPage {
  readonly head: number;
  readonly commits: readonly { readonly seq: number }[];
  readonly through?: number;
}

async function page<T>(url: string): Promise<{ body: T; bytes: number }> {
  const reply = await getJson(url, "alice-token");
  assertEquals(reply.status, 200, JSON.stringify(reply.json).slice(0, 500));
  return {
    body: reply.json as T,
    bytes: JSON.stringify(reply.json).length,
  };
}

Deno.test({
  name:
    "serve commit pages: large commits reach a reader over several feed and partition pages, each within the byte bound, with every commit sent once",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await seedLarge(server);
      const envelope = 64 * 1024;

      const cursors: number[] = [];
      let feed: FeedPage = { changes: [], cursor: 0, more: true };
      let pages = 0;
      while (feed.more) {
        const read = await page<FeedPage>(
          `${server.url}/changes?cursor=${feed.cursor}&limit=1000`,
        );
        assert(read.bytes <= MAX_COMMIT_PAGE_BYTES + envelope);
        assert(read.body.cursor > feed.cursor || !read.body.more);
        feed = read.body;
        cursors.push(...feed.changes.map((change) => change.cursor));
        pages++;
      }
      assert(pages > 1, `one page held everything`);
      assertEquals(new Set(cursors).size, cursors.length);
      assertEquals(cursors.length, LARGE_COMMITS);

      const seqs: number[] = [];
      let after: number | undefined = 0;
      while (after !== undefined) {
        const read: { body: PartitionPage; bytes: number } = await page(
          `${partitionPath(server)}?after=${after}&limit=1000&bounded=1`,
        );
        assert(read.bytes <= MAX_COMMIT_PAGE_BYTES + envelope);
        seqs.push(...read.body.commits.map((commit) => commit.seq));
        after = read.body.through;
      }
      assertEquals(
        seqs,
        Array.from({ length: LARGE_COMMITS }, (_, i) => i + 1),
      );

      const whole = await page<PartitionPage>(
        `${partitionPath(server)}?after=0&limit=1000`,
      );
      assertEquals(whole.body.commits.length, LARGE_COMMITS);
      assertEquals(whole.body.through, undefined);
    });
  },
});

Deno.test({
  name:
    "serve commit pages: a feed read of a few commits reads only those from the store",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await seedHistory(server, 60);
      const reads = await countFeedReads(server.v3.commitStore, async () => {
        const { body } = await page<FeedPage>(
          `${server.url}/changes?cursor=0&limit=5`,
        );
        assertEquals(body.changes.length, 5);
        assertEquals(body.more, true);
      });
      assertEquals(reads.commits, 5);
    });
  },
});

for (const token of ["alice-token", "bob-token"]) {
  Deno.test({
    name:
      `serve commit pages: a page out of time ends with its cursor moved and more to come, for a caller who may read ${
        token === "alice-token" ? "it" : "nothing"
      }`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      let now = Date.now();
      await withServer(
        writer(),
        async (server) => {
          await seedHistory(server, 60);
          const store = server.v3.commitStore;
          const readFeed = store.changesSince.bind(store);
          store.changesSince = (cursor, limit) => {
            now += COMMIT_PAGE_BUDGET_MS;
            return readFeed(cursor, limit);
          };
          const readPartition = store.readPartition.bind(store);
          store.readPartition = (namespace, partition, from, limit) => {
            now += COMMIT_PAGE_BUDGET_MS;
            return readPartition(namespace, partition, from, limit);
          };
          const feed = await getJson(
            `${server.url}/changes?cursor=0&limit=1000`,
            token,
          );
          const body = feed.json as unknown as FeedPage;
          assertEquals(body.more, true);
          assert(body.cursor > 0 && body.cursor < 60, `${body.cursor}`);
          assertEquals(
            body.changes.length,
            token === "alice-token" ? body.cursor : 0,
          );
          if (token !== "alice-token") return;

          const { body: part } = await page<PartitionPage>(
            `${partitionPath(server)}?after=0&limit=1000&bounded=1`,
          );
          assertEquals(part.head, 60);
          assertEquals(part.through, part.commits.length);
          assert(part.commits.length > 0 && part.commits.length < 60);
        },
        undefined,
        { now: () => now },
      );
    },
  });
}

Deno.test({
  name:
    "serve commit pages: a compaction between two store reads of one page answers 410, so the caller loads the base instead of skipping commits",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await seedHistory(server, 60);
      const store = server.v3.commitStore;
      const read = store.changesSince.bind(store);
      let reads = 0;
      store.changesSince = async (cursor, limit) => {
        if (++reads === 2) {
          const fence = store.writerFence();
          await store.compactHistory(Number.MAX_SAFE_INTEGER, {
            ...(fence !== undefined ? { fence } : {}),
          });
        }
        return await read(cursor, limit);
      };
      const reply = await getJson(
        `${server.url}/changes?cursor=0&limit=1000`,
        "alice-token",
      );
      assertEquals(reads, 2);
      assertEquals(reply.status, 410);
      assertEquals(reply.json.code, "commits_compacted");
    });
  },
});

Deno.test({
  name:
    "serve commit pages: a store file replaced between two reads ends the page, and one replaced during the first read is read again",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await seedHistory(server, 60);
      const store = server.v3.commitStore;
      const read = store.changesSince.bind(store);
      const readPartition = store.readPartition.bind(store);
      for (const replacedAt of [1, 2]) {
        for (const route of ["feed", "partition"]) {
          const from: number[] = [];
          let generation = 1;
          const reading = (start: number) => {
            from.push(start);
            if (from.length === replacedAt) generation++;
          };
          store.fileGeneration = () => generation;
          store.changesSince = (cursor, limit) => {
            reading(cursor);
            return read(cursor, limit);
          };
          store.readPartition = (namespace, partition, seq, limit) => {
            // the head's own check reads one commit
            if (limit > 1) reading(seq - 1);
            return readPartition(namespace, partition, seq, limit);
          };
          const { body } = await page<
            Partial<FeedPage> & Partial<PartitionPage>
          >(
            route === "feed"
              ? `${server.url}/changes?cursor=0&limit=20`
              : `${partitionPath(server)}?after=0&limit=20&bounded=1`,
          );
          const kept = (body.changes ?? body.commits)!.length;
          if (replacedAt === 1) {
            assertEquals(from.slice(0, 2), [0, 0], route);
            assertEquals(kept, 20, route);
          } else {
            assertEquals(from.length, 2, route);
            assertEquals(kept, from[1], route);
          }
        }
      }
    });
  },
});
