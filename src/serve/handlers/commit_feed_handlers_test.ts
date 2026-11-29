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
import { waitFor } from "@swamp-club/swamp-testing";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import {
  modelCommit,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "../../infrastructure/datastore_v3/sqlite_commit_store.ts";
import type { V3Datastore } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { followCommitFeed } from "./commit_feed_handlers.ts";
import type { ConnectionContext } from "./shared.ts";

interface Frame {
  type: string;
  payload?: { changes: { cursor: number; txnId: string }[]; cursor: number };
  error?: { code: string };
}

async function commitsOf(prefix: string, count: number): Promise<Commit[]> {
  const commits: Commit[] = [];
  for (let seq = 1; seq <= count; seq++) {
    commits.push(
      modelCommit(seq, [await savePut("a", seq), versionOp("a", seq)], {
        fence: 1,
        txnId: `${prefix}-${seq}`,
      }),
    );
  }
  return commits;
}

async function storeAt(
  path: string,
  commits: readonly Commit[],
): Promise<SqliteCommitStore> {
  const store = SqliteCommitStore.open(path);
  for (const commit of commits) await store.append(commit);
  return store;
}

/**
 * follows the feed from cursor 0 of a store holding 120 commits, and installs
 * `temp` in the same turn as the feed's first read of the store
 */
async function followAcrossInstall(
  temp: (dir: string) => Promise<string>,
  until: (frames: readonly Frame[]) => boolean,
): Promise<{ frames: Frame[]; ended: unknown }> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-feed-install-" });
  try {
    const store = await storeAt(
      join(dir, "commits.db"),
      await commitsOf("old", 120),
    );
    const restored = await temp(dir);
    let installing: Promise<unknown> | undefined;
    const commitStore = {
      changesSince: (cursor: number, limit: number) => {
        const reading = store.changesSince(cursor, limit);
        installing ??= store.installFileFrom(restored);
        return reading;
      },
    };
    const frames: Frame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (data: string) => frames.push(JSON.parse(data)),
    } as unknown as WebSocket;
    const stop = new AbortController();
    let ended: unknown;
    try {
      const task = followCommitFeed(
        socket,
        {} as ConnectionContext,
        "feed",
        stop.signal,
        {
          datastore: { commitStore } as unknown as V3Datastore,
          bound: () => store.highWaterMark().cursor,
          onMoved: (listener) => store.onHeadMoved(listener),
        },
        {
          type: "commits.subscribe",
          cursor: 0,
          project: (page) =>
            Promise.resolve(page.map((change) => ({
              cursor: change.cursor,
              txnId: change.commit.txnId,
            }))),
        },
      ).then(
        () => {
          ended = "ended";
        },
        (error) => {
          ended = error;
        },
      );
      await waitFor(
        () => until(frames) || ended !== undefined,
        "the feed to answer",
      );
      const answered = ended;
      stop.abort();
      await task;
      await installing;
      return { frames, ended: answered };
    } finally {
      await store.close();
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("followCommitFeed: a store replaced by an install mid-page keeps the feed going, with the new file's commits in order (swamp-club#5196)", async () => {
  const fresh = await commitsOf("new", 130);
  const { frames, ended } = await followAcrossInstall(
    async (dir) => {
      const path = join(dir, "restored.db");
      await (await storeAt(path, fresh)).close();
      return path;
    },
    (frames) => frames.at(-1)?.payload?.cursor === fresh.length,
  );
  assertEquals(ended, undefined);
  assertEquals(frames.filter((frame) => frame.type === "error"), []);
  assertEquals(
    frames.flatMap((frame) => frame.payload?.changes ?? []).map((change) =>
      change.txnId
    ),
    fresh.map((commit) => commit.txnId),
  );
});

Deno.test("followCommitFeed: a store replaced mid-page by a file compacted past the cursor ends the feed with commits_compacted (swamp-club#5196)", async () => {
  const { frames, ended } = await followAcrossInstall(
    async (dir) => {
      const path = join(dir, "restored.db");
      const restored = await storeAt(path, await commitsOf("new", 130));
      await restored.compactHistory(60);
      await restored.close();
      return path;
    },
    () => false,
  );
  assertEquals(ended, "ended");
  assertEquals(
    frames.map((frame) => [frame.type, frame.error?.code]),
    [["error", "commits_compacted"]],
  );
});
