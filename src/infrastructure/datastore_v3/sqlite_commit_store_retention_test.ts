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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type { CompactionRetention } from "../../domain/datastore_v3/compaction_policy.ts";
import { leaseOp } from "../../domain/datastore_v3/op.ts";
import { modelCommit } from "../../domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";

const OLD = "2026-10-12T06:00:00.000Z";
const SINCE = "2026-10-12T08:00:00.000Z";
const RECENT = "2026-10-12T09:00:00.000Z";

/** a store holding one commit per stamp, cursor 1 first */
async function withStampedStore(
  stamps: readonly string[],
  fn: (store: SqliteCommitStore) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-retention-" });
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  try {
    for (const [index, at] of stamps.entries()) {
      await store.append(
        modelCommit(index + 1, [leaseOp({ holder: "serve", fence: 1 })], {
          at,
          txnId: `txn-${index + 1}`,
          fence: 1,
        }),
      );
    }
    await fn(store);
  } finally {
    await store.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function stamps(old: number, recent: number): string[] {
  return [
    ...Array.from({ length: old }, () => OLD),
    ...Array.from({ length: recent }, () => RECENT),
  ];
}

async function kept(
  store: SqliteCommitStore,
  retention: CompactionRetention,
): Promise<number> {
  const total = store.highWaterMark().cursor;
  const status = await store.compactionStatus(retention);
  return total - status.point - status.commits;
}

Deno.test("SqliteCommitStore.compactionStatus: the time floor keeps every recent commit beyond the newest-commits floor (swamp-club#5222)", async () => {
  await withStampedStore(stamps(4, 6), async (store) => {
    assertEquals(await store.compactionStatus({ commits: 2, since: SINCE }), {
      point: 0,
      through: 4,
      commits: 4,
    });
  });
});

Deno.test("SqliteCommitStore.compactionStatus: the count floor holds when fewer commits are recent (swamp-club#5222)", async () => {
  await withStampedStore(stamps(9, 1), async (store) => {
    assertEquals(await kept(store, { commits: 3, since: SINCE }), 3);
    assertEquals(
      await kept(store, { commits: 3, since: SINCE, ceiling: 3 }),
      3,
      "a ceiling at the count floor keeps the floor",
    );
  });
});

Deno.test("SqliteCommitStore.compactionStatus: the ceiling overrides the time floor, and one that does not bind changes nothing (swamp-club#5222)", async () => {
  await withStampedStore(stamps(4, 6), async (store) => {
    assertEquals(
      await store.compactionStatus({ commits: 2, since: SINCE, ceiling: 4 }),
      { point: 0, through: 6, commits: 6 },
    );
    for (const ceiling of [6, 8, 100]) {
      assertEquals(
        await store.compactionStatus({ commits: 2, since: SINCE, ceiling }),
        await store.compactionStatus({ commits: 2, since: SINCE }),
        `ceiling ${ceiling}`,
      );
    }
    await store.compactHistory(3);
    assertEquals(
      await store.compactionStatus({ commits: 2, since: SINCE, ceiling: 4 }),
      { point: 3, through: 6, commits: 3 },
      "it counts commits above the point",
    );
  });
});

Deno.test("SqliteCommitStore.compactionStatus: a writer whose clock runs behind never makes a newer commit foldable under the time floor (swamp-club#5222)", async () => {
  await withStampedStore(
    [OLD, OLD, OLD, OLD, RECENT, OLD, OLD, OLD, OLD, OLD],
    async (store) => {
      assertEquals(
        await store.compactionStatus({
          commits: 2,
          since: SINCE,
          ceiling: 100,
        }),
        { point: 0, through: 4, commits: 4 },
      );
    },
  );
});

Deno.test("SqliteCommitStore.compactionStatus: a ceiling below the newest-commits floor, or not an integer, is refused (swamp-club#5222)", async () => {
  await withStampedStore(stamps(2, 2), async (store) => {
    await assertRejects(
      () => store.compactionStatus({ commits: 3, since: SINCE, ceiling: 2 }),
      Error,
      "retention.ceiling",
    );
    await assertRejects(
      () => store.compactionStatus({ commits: 0, since: SINCE, ceiling: 1.5 }),
      Error,
      "retention.ceiling",
    );
  });
});
