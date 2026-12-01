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
import { join } from "@std/path";
import fc from "fast-check";
import { leaseOp } from "../../domain/datastore_v3/op.ts";
import { modelCommit } from "../../domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";

const SINCE = "2026-10-12T08:00:00.000Z";
// either side of `since`, to the second it is compared at
const STAMPS = [
  "2026-10-12T05:00:00.000Z",
  "2026-10-12T07:59:59.000Z",
  SINCE,
  "2026-10-12T09:30:00.000Z",
];

Deno.test("SqliteCommitStore.compactionStatus: keeps max(the newest-commits floor, the time floor) capped at the ceiling, and never moves below the point (swamp-club#5222)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-retention-prop-" });
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...STAMPS), { minLength: 1, maxLength: 40 }),
        fc.integer({ min: 0, max: 15 }),
        fc.option(fc.integer({ min: 0, max: 30 }), { nil: undefined }),
        fc.integer({ min: 0, max: 40 }),
        async (stamps, commits, extra, compacted) => {
          const store = SqliteCommitStore.open(
            join(dir, `${crypto.randomUUID()}.db`),
          );
          try {
            for (const [index, at] of stamps.entries()) {
              await store.append(
                modelCommit(
                  index + 1,
                  [leaseOp({ holder: "serve", fence: 1 })],
                  { at, txnId: `txn-${index + 1}`, fence: 1 },
                ),
              );
            }
            const n = stamps.length;
            const point = Math.min(compacted, n);
            if (point > 0) await store.compactHistory(point);
            const ceiling = extra === undefined ? undefined : commits + extra;
            const status = await store.compactionStatus({
              commits,
              since: SINCE,
              ...(ceiling === undefined ? {} : { ceiling }),
            });
            assertEquals(status.point, point);
            assert(
              status.through === undefined || status.through > point,
              "through never falls to or below the point",
            );
            const above = n - point;
            const kept = above - status.commits;
            const firstRecent = stamps.findIndex((at, index) =>
              index >= point && at >= SINCE
            );
            const recent = firstRecent < 0 ? 0 : n - firstRecent;
            assert(kept >= Math.min(above, commits), "the count floor");
            if (ceiling === undefined || recent <= ceiling) {
              assert(kept >= Math.min(above, recent), "the time floor");
            }
            if (ceiling !== undefined) {
              assert(kept <= Math.max(ceiling, commits), "the ceiling");
            }
            assertEquals(
              kept,
              Math.min(above, Math.max(commits, recent), ceiling ?? Infinity),
            );
          } finally {
            await store.close();
          }
        },
      ),
      { numRuns: 60 },
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
