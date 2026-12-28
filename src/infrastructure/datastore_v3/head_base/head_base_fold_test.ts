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
import { DatabaseSync } from "node:sqlite";
import type { Commit } from "../../../domain/datastore_v3/commit.ts";
import { observedBaseEntryToJSON } from "../../../domain/datastore_v3/observed_base.ts";
import {
  deleteVersion,
  modelCommit,
  savePut,
  versionOp,
} from "../../../domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { projectBaseEntry } from "./base_entry_projection.ts";
import { HeadBaseFolder } from "./head_base_fold.ts";

async function save(seq: number, name: string): Promise<Commit> {
  return modelCommit(
    seq,
    [await savePut(name, seq), versionOp(name, seq)],
    { fence: 1, txnId: `txn-${name}-${seq}` },
  );
}

/** every entry of a store's base, projected whole, as a member would stage it */
async function wholeBase(
  store: SqliteCommitStore,
): Promise<{ point: number; entries: Record<string, unknown>[] }> {
  const entries: Record<string, unknown>[] = [];
  const announced = new Set<string>();
  let after: string | undefined;
  let point = 0;
  do {
    const page = await store.readCompactedBase(after, 100);
    point = page.point;
    for (const entry of page.entries) {
      const projected = await projectBaseEntry(
        entry,
        announced,
        store,
        undefined,
      );
      for (const sent of projected ?? []) {
        entries.push(observedBaseEntryToJSON(sent));
      }
    }
    after = page.next;
  } while (after !== undefined);
  return { point, entries };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-fold-" });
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

Deno.test("HeadBaseFolder: a fold seeded from a copy's base and fed its tail equals the copy compacted through the same head", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    const reference = SqliteCommitStore.open(join(dir, "reference.db"));
    const folder = new HeadBaseFolder(join(dir, "fold"), "");
    try {
      let seq = 0;
      for (let round = 0; round < 6; round++) {
        for (const name of ["a", "b"]) {
          await copy.append(await save(++seq, name));
        }
      }
      for (const change of await copy.changesSince(0, 100)) {
        await reference.appendFromLeader(change);
      }
      // the copy as a follower holds it: compacted at an old restore point
      const restorePoint = (await copy.changesSince(0, 100))[4].cursor;
      await copy.compactHistory(restorePoint);

      const seedBase = await wholeBase(copy);
      folder.beginSeed();
      const announced = new Set<string>();
      let after: string | undefined;
      do {
        const page = await copy.readCompactedBase(after, 3);
        const entries = [];
        for (const entry of page.entries) {
          entries.push(
            ...(await projectBaseEntry(entry, announced, copy, undefined) ??
              []),
          );
        }
        folder.addSeed(entries);
        after = page.next;
      } while (after !== undefined);
      await folder.finishSeed(seedBase.point, await copy.fileIdentityRows());
      await folder.append(await copy.changesSince(seedBase.point, 100));
      const published = await folder.fold();

      const head = copy.highWaterMark().cursor;
      assertEquals(published.head, head);
      await reference.compactHistory(head);
      const fold = SqliteCommitStore.open(published.path);
      try {
        assertEquals(await wholeBase(fold), await wholeBase(reference));
      } finally {
        await fold.close();
      }
    } finally {
      await folder.close();
      await copy.close();
      await reference.close();
    }
  });
});

async function seedFrom(
  copy: SqliteCommitStore,
  folder: HeadBaseFolder,
): Promise<void> {
  folder.beginSeed();
  const announced = new Set<string>();
  let after: string | undefined;
  let point = 0;
  do {
    const page = await copy.readCompactedBase(after, 3);
    point = page.point;
    const entries = [];
    for (const entry of page.entries) {
      entries.push(
        ...(await projectBaseEntry(entry, announced, copy, undefined) ?? []),
      );
    }
    folder.addSeed(entries);
    after = page.next;
  } while (after !== undefined);
  await folder.finishSeed(point, await copy.fileIdentityRows());
  await folder.append(await copy.changesSince(point, 1000));
}

async function digest(path: string): Promise<string> {
  const bytes = await Deno.readFile(path);
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

Deno.test("HeadBaseFolder: a published generation is never written again by a later fold", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    const folder = new HeadBaseFolder(join(dir, "fold"), "");
    try {
      for (let seq = 1; seq <= 3; seq++) {
        await copy.append(await save(seq, "a"));
      }
      await copy.compactHistory(1);
      await seedFrom(copy, folder);
      const first = await folder.fold();
      const before = await digest(first.path);
      for (let seq = 4; seq <= 6; seq++) {
        await copy.append(await save(seq, "a"));
      }
      await folder.append(await copy.changesSince(first.head, 1000));
      const second = await folder.fold();
      assertEquals(await digest(first.path), before);
      assertEquals(second.head, copy.highWaterMark().cursor);
      assertEquals(first.generation === second.generation, false);
    } finally {
      await folder.close();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseFolder: a seed replays commits written under older fences than the copy's own", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    const folder = new HeadBaseFolder(join(dir, "fold"), "");
    try {
      for (let seq = 1; seq <= 2; seq++) {
        await copy.append(await save(seq, "a"));
      }
      // serve took the lease after the CLI wrote: the copy's fence is ahead
      await copy.raiseWriterFence(5);
      for (let seq = 3; seq <= 4; seq++) {
        await copy.append(
          modelCommit(
            seq,
            [await savePut("a", seq), versionOp("a", seq)],
            { fence: 5, txnId: `txn-taken-${seq}` },
          ),
        );
      }
      await seedFrom(copy, folder);
      const published = await folder.fold();
      assertEquals(published.head, copy.highWaterMark().cursor);
    } finally {
      await folder.close();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseFolder: a seed whose copy's live marks are ahead of its base replays a version recorded and removed after the seed point", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    const reference = SqliteCommitStore.open(join(dir, "reference.db"));
    const folder = new HeadBaseFolder(join(dir, "fold"), "");
    try {
      await copy.append(await save(1, "a"));
      await copy.append(await save(2, "b"));
      const point = copy.highWaterMark().cursor;
      // after the seed point: a@3 is recorded, then removed
      await copy.append(await save(3, "a"));
      await copy.append(
        modelCommit(4, [deleteVersion("a", 3)], { fence: 1, txnId: "rm-a-3" }),
      );
      for (const change of await copy.changesSince(0, 100)) {
        await reference.appendFromLeader(change);
      }
      await copy.compactHistory(point);
      // the copy's live marks now say a@3 is removed; its base is at point
      await seedFrom(copy, folder);
      const published = await folder.fold();
      await reference.compactHistory(copy.highWaterMark().cursor);
      const fold = SqliteCommitStore.open(published.path);
      try {
        assertEquals(await wholeBase(fold), await wholeBase(reference));
      } finally {
        await fold.close();
      }
    } finally {
      await folder.close();
      await copy.close();
      await reference.close();
    }
  });
});

Deno.test("HeadBaseFolder: a fold forgets the files deleted longer ago than the retention, so a joining member is not sent them (swamp-club#6427)", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    const folder = new HeadBaseFolder(join(dir, "fold"), "");
    const removedIn = (path: string) => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return (db.prepare(
          "SELECT COUNT(*) AS n FROM base_files WHERE present = 0",
        ).get() as { n: number }).n;
      } finally {
        db.close();
      }
    };
    try {
      await copy.append(await save(1, "a"));
      await copy.append(await save(2, "a"));
      await copy.compactHistory(1);
      await seedFrom(copy, folder);
      await copy.append(
        modelCommit(3, [deleteVersion("a", 1)], { fence: 1, txnId: "gone" }),
      );
      await folder.append(await copy.changesSince(folder.head, 100));
      assertEquals(removedIn((await folder.fold()).path), 1);
      // as if that fold ran days ago
      const db = new DatabaseSync(join(dir, "fold", "working.db"));
      try {
        db.exec("UPDATE base_removed SET removed_at = 0");
      } finally {
        db.close();
      }
      await copy.append(await save(4, "a"));
      await folder.append(await copy.changesSince(folder.head, 100));
      assertEquals(removedIn((await folder.fold()).path), 0);
    } finally {
      await folder.close();
      await copy.close();
    }
  });
});
