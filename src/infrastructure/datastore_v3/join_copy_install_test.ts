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

import { DatabaseSync } from "node:sqlite";
import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  dataKey,
  metadata,
  modelCommit,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { dataVersionOp } from "../../domain/datastore_v3/op.ts";
import { copyDatabase } from "./join_snapshot.ts";
import { ServeUpstreamState } from "./serve_upstream_state.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  // node:sqlite refuses a path through a symlink, as macOS temp dirs are
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-copy-" }),
  );
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

const op = (version: number) =>
  dataVersionOp({
    key: dataKey("vpc", version),
    metadata: metadata("vpc", version),
  });

Deno.test("SqliteCommitStore.installJoinCopy: takes a template's commits under the copy's own identity", async () => {
  await withDir(async (dir) => {
    const template = SqliteCommitStore.open(join(dir, "template.db"));
    await template.append(modelCommit(1, [op(1)]));
    await template.append(modelCommit(2, [op(2)]));
    const templateLog = template.logId();
    const staged = join(dir, "staged.sqlite");
    await copyDatabase(join(dir, "template.db"), staged, { gated: true });
    await template.close();

    const copy = SqliteCommitStore.open(join(dir, "copy.db"), {
      follower: true,
    });
    try {
      const own = copy.logId();
      await copy.installJoinCopy(staged, [""]);
      assertEquals(copy.logId(), own);
      assertNotEquals(copy.logId(), templateLog);
      assertEquals(copy.lastCursor(), 2);
    } finally {
      await copy.close();
    }
  });
});

Deno.test("SqliteCommitStore.installJoinCopy: a copy that holds commits, or is not a follower, refuses", async () => {
  await withDir(async (dir) => {
    const template = SqliteCommitStore.open(join(dir, "template.db"));
    await template.append(modelCommit(1, [op(1)]));
    const staged = join(dir, "staged.sqlite");
    await copyDatabase(join(dir, "template.db"), staged, { gated: true });
    await assertRejects(() => template.installJoinCopy(staged, [""]));
    await template.close();
  });
});

Deno.test("ServeUpstreamState.recordJoinInstalled: records the position and access, and refuses another log", async () => {
  await withDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      const position = {
        feedCursor: 9,
        basePoint: 4,
        heads: [{ namespace: "", partition: "model--x--1", seq: 3 }],
        logId: "log-a",
      };
      state.recordJoinInstalled(position, "fp1");
      assertEquals(state.feedCursor(), 9);
      assertEquals(state.basePoint(), 4);
      assertEquals(state.serveHead("", "model--x--1"), 3);
      assertEquals(state.access().built, "fp1");
      assertEquals(state.access().seen, "fp1");
      assertEquals(state.serveLogId(), "log-a");
      assertThrows(() =>
        state.recordJoinInstalled({ ...position, logId: "log-b" }, "fp1")
      );
    } finally {
      state.close();
    }
    return Promise.resolve();
  });
});

Deno.test("SqliteCommitStore.installJoinCopy: refuses commits of another namespace, and a schema with anything of its own", async () => {
  for (const shape of ["namespace", "trigger"] as const) {
    await withDir(async (dir) => {
      const template = SqliteCommitStore.open(join(dir, "template.db"));
      await template.append(
        shape === "namespace"
          ? modelCommit(1, [op(1)], { namespace: "../../elsewhere" })
          : modelCommit(1, [op(1)]),
      );
      await template.close();
      const staged = join(dir, "staged.sqlite");
      await copyDatabase(join(dir, "template.db"), staged, { gated: true });
      if (shape === "trigger") {
        const db = new DatabaseSync(staged);
        try {
          db.exec(
            "CREATE TRIGGER planted AFTER INSERT ON commits BEGIN SELECT 1; END",
          );
        } finally {
          db.close();
        }
      }
      const copy = SqliteCommitStore.open(join(dir, "copy.db"), {
        follower: true,
      });
      try {
        await assertRejects(() => copy.installJoinCopy(staged, [""]), Error);
        assertEquals(copy.lastCursor(), 0, shape);
      } finally {
        await copy.close();
      }
    });
  }
});
