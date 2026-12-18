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
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  type CommitChange,
  CommitsCompactedError,
} from "../../domain/datastore_v3/commit_store.ts";
import { leaseOp } from "../../domain/datastore_v3/op.ts";
import { modelCommit } from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  DATASTORE_LOG_DEFAULT_LIMIT,
  datastoreLog,
  type DatastoreLogDeps,
  type DatastoreLogEvent,
  type DatastoreLogInput,
} from "./log.ts";

function change(cursor: number): CommitChange {
  return {
    cursor,
    commit: modelCommit(cursor, [leaseOp({ holder: "serve", fence: 1 })], {
      fence: 1,
    }),
  };
}

/** a log of cursors 1..head, folded through point */
function deps(head: number, point = 0): DatastoreLogDeps & { calls: string[] } {
  const calls: string[] = [];
  const stored = () =>
    Array.from({ length: head - point }, (_, i) => change(point + i + 1));
  return {
    calls,
    source: "/repo/.swamp",
    history: () =>
      Promise.resolve({
        storedCommits: head - point,
        compactedThrough: point,
        headCursor: head,
      }),
    changesSince: (cursor, limit) => {
      calls.push(`since ${cursor} ${limit}`);
      if (cursor < point) {
        return Promise.reject(new CommitsCompactedError(point, "read"));
      }
      return Promise.resolve(
        stored().filter((c) => c.cursor > cursor).slice(0, limit),
      );
    },
    newestChanges: (limit) => {
      calls.push(`newest ${limit}`);
      return Promise.resolve(stored().slice(-limit));
    },
    storedCursorRange: () =>
      Promise.resolve(
        head > point
          ? { oldest: point + 1, newest: head, compactedThrough: point }
          : { compactedThrough: point },
      ),
  };
}

async function run(
  d: DatastoreLogDeps,
  input: DatastoreLogInput,
): Promise<DatastoreLogEvent> {
  const events = await collect<DatastoreLogEvent>(
    datastoreLog(createLibSwampContext(), d, input),
  );
  assertEquals(events.length, 1);
  return events[0];
}

Deno.test("datastoreLog: without --since lists the newest commits up to the default limit, with the head and no next cursor", async () => {
  const d = deps(150, 10);
  const event = await run(d, {});
  assertEquals(event.kind, "completed");
  if (event.kind !== "completed") return;
  assertEquals(d.calls, [`newest ${DATASTORE_LOG_DEFAULT_LIMIT}`]);
  assertEquals(event.data.entries.length, DATASTORE_LOG_DEFAULT_LIMIT);
  assertEquals(event.data.entries[0].cursor, 51);
  assertEquals(event.data.headCursor, 150);
  assertEquals(event.data.compactedThrough, 10);
  assertEquals(event.data.source, "/repo/.swamp");
  assertEquals("nextCursor" in event.data, false);
  assertEquals(event.data.olderCursor, 10);
});

Deno.test("datastoreLog: --since pages oldest first, gives the next cursor while more remain, and none on the last page", async () => {
  const d = deps(5);
  const first = await run(d, { since: 1, limit: 2 });
  if (first.kind !== "completed") throw new Error("expected completed");
  assertEquals(first.data.entries.map((e) => e.cursor), [2, 3]);
  assertEquals(first.data.since, 1);
  assertEquals(first.data.nextCursor, 3);
  const last = await run(d, { since: 3, limit: 2 });
  if (last.kind !== "completed") throw new Error("expected completed");
  assertEquals(last.data.entries.map((e) => e.cursor), [4, 5]);
  assertEquals("nextCursor" in last.data, false);
});

Deno.test("datastoreLog: commits landing while the page is read still leave a next cursor", async () => {
  const base = deps(5);
  let head = 5;
  const d: DatastoreLogDeps = {
    ...base,
    changesSince: async (cursor: number, limit: number) => {
      const page = await base.changesSince(cursor, limit);
      head = 9;
      return page;
    },
    history: () =>
      Promise.resolve({
        storedCommits: head,
        compactedThrough: 0,
        headCursor: head,
      }),
    storedCursorRange: () =>
      Promise.resolve({ oldest: 1, newest: head, compactedThrough: 0 }),
  };
  const event = await run(d, { since: 3, limit: 2 });
  if (event.kind !== "completed") throw new Error("expected completed");
  assertEquals(event.data.entries.map((e) => e.cursor), [4, 5]);
  assertEquals(event.data.headCursor, 9);
  assertEquals(event.data.nextCursor, 5);
});

Deno.test("datastoreLog: a newest page that starts at the oldest stored commit names no older cursor", async () => {
  const event = await run(deps(5), {});
  if (event.kind !== "completed") throw new Error("expected completed");
  assertEquals(event.data.entries.map((e) => e.cursor), [1, 2, 3, 4, 5]);
  assertEquals("olderCursor" in event.data, false);
});

Deno.test("datastoreLog: after a truncation leaves the head past the stored rows, a page reaching the last stored commit has no next cursor", async () => {
  const base = deps(5);
  const d: DatastoreLogDeps = {
    ...base,
    // cursors 6 to 8 were issued and truncated away: the head stays at 8
    history: () =>
      Promise.resolve({ storedCommits: 5, compactedThrough: 0, headCursor: 8 }),
  };
  const event = await run(d, { since: 3, limit: 2 });
  if (event.kind !== "completed") throw new Error("expected completed");
  assertEquals(event.data.entries.map((e) => e.cursor), [4, 5]);
  assertEquals(event.data.headCursor, 8);
  assertEquals("nextCursor" in event.data, false);
});

Deno.test("datastoreLog: --since at the head lists nothing", async () => {
  const event = await run(deps(5), { since: 5 });
  if (event.kind !== "completed") throw new Error("expected completed");
  assertEquals(event.data.entries, []);
});

Deno.test("datastoreLog: --since below the compaction point is refused, naming the point to list from", async () => {
  const event = await run(deps(20, 12), { since: 4 });
  assertEquals(event.kind, "error");
  if (event.kind !== "error") return;
  assertEquals(event.error.code, "commits_compacted");
  assertEquals(
    event.error.message,
    "The commits after cursor 4 up to 12 were compacted into the base and cannot be listed one by one. Run again with --since 12 to list every commit still stored.",
  );
});

Deno.test("datastoreLog: a limit or cursor out of range is refused before the log is read", async () => {
  for (
    const input of [
      { limit: 0 },
      { limit: 1001 },
      { limit: 2.5 },
      { since: -1 },
      { since: 1.5 },
    ]
  ) {
    const d = deps(5);
    const event = await run(d, input);
    assertEquals(event.kind, "error", JSON.stringify(input));
    if (event.kind === "error") {
      assertEquals(event.error.code, "validation_failed");
    }
    assertEquals(d.calls, []);
  }
});
