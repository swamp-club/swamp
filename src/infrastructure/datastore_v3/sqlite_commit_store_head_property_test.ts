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

import { assert } from "@std/assert";
import { join } from "@std/path";
import fc from "fast-check";
import { leaseOp } from "../../domain/datastore_v3/op.ts";
import type { HighWaterMark } from "../../domain/datastore_v3/published_lineage.ts";
import {
  modelCommit,
  modelPartition,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  CommitStoreTruncateRefusedError,
  SqliteCommitStore,
} from "./sqlite_commit_store.ts";

const arbAction = fc.oneof(
  fc.record({ kind: fc.constant("append" as const) }),
  fc.record({ kind: fc.constant("mark" as const) }),
  fc.record({
    kind: fc.constant("truncate" as const),
    pick: fc.nat(),
  }),
  fc.record({
    kind: fc.constant("compact" as const),
    back: fc.nat({ max: 3 }),
  }),
);

Deno.test("SqliteCommitStore.history: the head cursor never decreases across appends, compactions and truncations, and is never below a cursor the store issued", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-head-property-" });
  let truncations = 0;
  let compactions = 0;
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbAction, { minLength: 1, maxLength: 25 }),
        async (actions) => {
          const store = SqliteCommitStore.open(
            join(dir, `${crypto.randomUUID()}.db`),
          );
          try {
            let seq = 0;
            let head = 0;
            let issued = 0;
            const marks: HighWaterMark[] = [];
            for (const action of actions) {
              if (action.kind === "append") {
                seq++;
                await store.append(
                  modelCommit(seq, [leaseOp({ holder: "serve", fence: 1 })], {
                    fence: 1,
                    txnId: crypto.randomUUID(),
                  }),
                );
                issued = Math.max(issued, store.highWaterMark().cursor);
              } else if (action.kind === "mark") {
                marks.push(store.highWaterMark());
              } else if (action.kind === "truncate" && marks.length > 0) {
                try {
                  const { removed } = await store.truncateAfter(
                    marks[action.pick % marks.length],
                  );
                  if (removed > 0) truncations++;
                  seq = (await store.head("", modelPartition())).seq;
                } catch (error) {
                  if (!(error instanceof CommitStoreTruncateRefusedError)) {
                    throw error;
                  }
                }
              } else if (action.kind === "compact") {
                const top = store.highWaterMark().cursor - action.back;
                const point = await store.compactionPoint();
                if (top > point) {
                  await store.compactHistory(top);
                  compactions++;
                }
              }
              const now = (await store.history()).headCursor;
              assert(now >= head, `head went from ${head} to ${now}`);
              assert(now >= issued, `head ${now} below issued ${issued}`);
              head = now;
            }
          } finally {
            await store.close();
          }
        },
      ),
      { numRuns: 60 },
    );
    assert(truncations > 0, "no run truncated a commit");
    assert(compactions > 0, "no run compacted");
  } finally {
    const removal = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? removal.catch(() => {}) : removal);
  }
});
