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
import { leaseOp } from "../../../domain/datastore_v3/op.ts";
import { modelCommit } from "../../../domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import {
  changedBucketControlPlaneKeys,
  LEFT_IN_V3_FILE,
  writeLeftInV3,
} from "./left_in_v3.ts";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-left-in-v3-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function storeWith(dir: string, commits: number) {
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  for (let seq = 1; seq <= commits; seq++) {
    await store.append(
      modelCommit(seq, [leaseOp({ holder: "serve", fence: 1 })], {
        fence: 1,
        txnId: crypto.randomUUID(),
      }),
    );
  }
  return store;
}

Deno.test("writeLeftInV3: lists the commits after the switch and writes them whole", async () => {
  await withDir(async (dir) => {
    const store = await storeWith(dir, 4);
    try {
      const runDir = join(dir, "run");
      const summary = await writeLeftInV3({
        runDir,
        runId: "main",
        targetPath: "/v3",
        store,
        switchCursor: 1,
        controlPlaneKeys: ["_control/schedule-pauses/x"],
      });
      assertEquals(summary.commits, 3);
      assertEquals(summary.controlPlaneKeys, 1);
      const file = JSON.parse(
        await Deno.readTextFile(join(runDir, LEFT_IN_V3_FILE)),
      );
      assertEquals(
        file.commits.map((c: { cursor: number }) => c.cursor),
        [2, 3, 4],
      );
      assertEquals(file.controlPlaneKeys, ["_control/schedule-pauses/x"]);
    } finally {
      await store.close();
    }
  });
});

Deno.test("writeLeftInV3: a rename that fails leaves no temporary file behind", async () => {
  await withDir(async (dir) => {
    const store = await storeWith(dir, 2);
    try {
      const runDir = join(dir, "run");
      // a directory in the list's place, with a file in it, refuses the rename
      await Deno.mkdir(join(runDir, LEFT_IN_V3_FILE, "occupied"), {
        recursive: true,
      });
      await assertRejects(() =>
        writeLeftInV3({
          runDir,
          runId: "main",
          targetPath: "/v3",
          store,
          switchCursor: 0,
          controlPlaneKeys: undefined,
        })
      );
      const names = (await Array.fromAsync(Deno.readDir(runDir))).map((e) =>
        e.name
      );
      assertEquals(names, [LEFT_IN_V3_FILE]);
    } finally {
      await store.close();
    }
  });
});

function memoryStore(entries: Record<string, string>) {
  const encoder = new TextEncoder();
  return {
    list: (prefix: string) =>
      Promise.resolve(Object.keys(entries).filter((k) => k.startsWith(prefix))),
    get: (key: string) =>
      Promise.resolve(
        key in entries ? encoder.encode(entries[key]) : null,
      ),
  };
}

async function stage(root: string, files: Record<string, string>) {
  for (const [key, text] of Object.entries(files)) {
    const path = join(root, ...key.split("/"));
    await Deno.mkdir(join(path, ".."), { recursive: true });
    await Deno.writeTextFile(path, text);
  }
}

Deno.test("changedBucketControlPlaneKeys: finds carried keys rewritten, added and removed on v3 against the staged copy, and leaves v3's own records out", async () => {
  await withDir(async (dir) => {
    await stage(join(dir, "_control", "ns", "_"), {
      "schedules/a": "same",
      "schedule-states/a": "before",
      "schedule-pauses/gone": "paused",
    });
    const v3 = memoryStore({
      "schedules/a": "same",
      "schedule-states/a": "after",
      "schedule-pauses/new": "paused",
      "leader/current": "serve-1",
      "leases/2/complete": "x",
    });
    assertEquals(await changedBucketControlPlaneKeys(v3, dir, "_", true), [
      "_control/schedule-pauses/gone",
      "_control/schedule-pauses/new",
      "_control/schedule-states/a",
    ]);
  });
});

Deno.test("changedBucketControlPlaneKeys: a build that carried no control plane judges every carried key v3 holds as new; without the build, or with its control plane lost, nothing is judged", async () => {
  await withDir(async (dir) => {
    const v3 = memoryStore({
      "schedule-pauses/a": "paused",
      "leader/current": "serve-1",
    });
    assertEquals(await changedBucketControlPlaneKeys(v3, dir, "_", true), [
      "_control/schedule-pauses/a",
    ]);
    assertEquals(
      await changedBucketControlPlaneKeys(v3, join(dir, "gone"), "_", true),
      undefined,
    );
    // the cut-over read keys, yet the build holds no _control: it was lost
    assertEquals(
      await changedBucketControlPlaneKeys(v3, dir, "_", false),
      undefined,
    );
  });
});

Deno.test("changedBucketControlPlaneKeys: a staged key listed on v3 but removed before it is read counts as removed", async () => {
  await withDir(async (dir) => {
    await stage(join(dir, "_control", "ns", "_"), {
      "schedule-pauses/racing": "paused",
    });
    const v3 = {
      list: () => Promise.resolve(["schedule-pauses/racing"]),
      get: () => Promise.resolve(null),
    };
    assertEquals(await changedBucketControlPlaneKeys(v3, dir, "_", true), [
      "_control/schedule-pauses/racing",
    ]);
  });
});

Deno.test("changedBucketControlPlaneKeys: a failed read waits for the reads in flight before it rejects", async () => {
  await withDir(async (dir) => {
    const slow = Promise.withResolvers<Uint8Array | null>();
    const brokenAsked = Promise.withResolvers<void>();
    let settled = false;
    const v3 = {
      list: () => Promise.resolve(["schedules/slow", "schedules/broken"]),
      get: (key: string) => {
        if (key !== "schedules/broken") return slow.promise;
        brokenAsked.resolve();
        return Promise.reject(new Error("bucket read failed"));
      },
    };
    const comparison = changedBucketControlPlaneKeys(v3, dir, "_", true)
      .finally(
        () => {
          settled = true;
        },
      );
    await brokenAsked.promise;
    // ample turns for a rejection to travel out, were it not held back
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    assertEquals(settled, false);
    slow.resolve(null);
    await assertRejects(() => comparison, Error, "bucket read failed");
  });
});
