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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { errorPaths, UserError } from "../src/domain/errors.ts";
import { ItemDigest } from "../src/domain/promotion/item_digest.ts";
import { PromotionRecord } from "../src/domain/promotion/promotion_record.ts";
import { PromotionRecordFileRepository } from "../src/infrastructure/persistence/promotion_record_file_repository.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { startProcessHost } from "./process_host.ts";

const KEY = { workspace: "a", serverAddress: "https://one.example" };
const OTHER_KEY = { workspace: "b", serverAddress: "https://one.example" };
const DIGEST = ItemDigest.parse("a".repeat(64));
const FAST_LOCK = { retryIntervalMs: 5, maxBackoffMs: 20 };

function started(key: typeof KEY = KEY): PromotionRecord {
  return PromotionRecord.start({
    ...key,
    repoId: "repo-1",
    serverName: "edge",
  });
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-promotions-" });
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

async function sentNames(
  repo: PromotionRecordFileRepository,
  key: typeof KEY,
): Promise<string[]> {
  const read = await repo.find(key, "repo-1");
  return read.kind === "found" ? [...read.record.sent.keys()].sort() : [];
}

const RECORD = started().toData();
const UNREADABLE: Readonly<Record<string, string>> = {
  "a later schema version": JSON.stringify({
    schemaVersion: 3,
    promotions: {},
  }),
  "a pending create in a file of schema 1": JSON.stringify({
    schemaVersion: 1,
    records: [{ ...RECORD, createPending: true }],
  }),
  "no JSON": "{nope",
  "another shape": JSON.stringify({ schemaVersion: 1, records: {} }),
  "an unknown key": JSON.stringify({
    schemaVersion: 1,
    records: [{ ...RECORD, addedLater: true }],
  }),
  "a bad digest": JSON.stringify({
    schemaVersion: 1,
    records: [{
      ...RECORD,
      sent: [{ kind: "vault", name: "v", digest: "nope" }],
    }],
  }),
  "one server twice": JSON.stringify({
    schemaVersion: 1,
    records: [RECORD, { ...RECORD, serverAddress: "wss://one.example/" }],
  }),
};

for (const [what, content] of Object.entries(UNREADABLE)) {
  Deno.test(`promotion records: a file with ${what} is an error naming it, and is never rewritten`, async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "promotions.json");
      await Deno.writeTextFile(file, content);
      const repo = new PromotionRecordFileRepository(dir);
      let ran = false;
      for (
        const call of [
          () => repo.find(KEY, "repo-1"),
          () => repo.start(started()),
          () =>
            repo.update(KEY, "repo-1", () => {
              ran = true;
            }),
        ]
      ) {
        const error = await assertRejects(call, UserError);
        assertEquals(error.code, "promotions_unreadable");
        assertStringIncludes(error.message, file);
        assertEquals(errorPaths(error), [file]);
      }
      assertEquals(ran, false);
      assertEquals(await Deno.readTextFile(file), content);
    });
  });
}

Deno.test("promotion records: a second process writing at once loses no update", async () => {
  await withTempDir(async (dir) => {
    const mine = new PromotionRecordFileRepository(dir, FAST_LOCK);
    await mine.start(started());
    await mine.start(started(OTHER_KEY));

    const send = async (
      repo: PromotionRecordFileRepository,
      key: typeof KEY,
      name: string,
    ) => {
      await repo.update(
        key,
        "repo-1",
        (r) => r.setSent({ kind: "behavior", name }, DIGEST),
      );
    };
    const replies: (string | null)[] = [];
    const host = startProcessHost<"go", string | null>(
      "second-promote",
      (post) => {
        const theirs = new PromotionRecordFileRepository(dir, FAST_LOCK);
        return () => {
          Promise.all([
            send(theirs, KEY, "theirs-1"),
            send(theirs, KEY, "theirs-2"),
            send(theirs, OTHER_KEY, "theirs-3"),
          ]).then(() => post(null), (error) => post(String(error)));
        };
      },
      (reply) => replies.push(reply),
    );
    try {
      host.postMessage("go");
      await Promise.all([
        send(mine, KEY, "mine-1"),
        send(mine, KEY, "mine-2"),
        send(mine, OTHER_KEY, "mine-3"),
      ]);
      await waitFor(() => replies.length === 1, "the second process's updates");
    } finally {
      host.terminate();
    }
    assertEquals(replies, [null]);
    assertEquals(await sentNames(mine, KEY), [
      "behavior:mine-1",
      "behavior:mine-2",
      "behavior:theirs-1",
      "behavior:theirs-2",
    ]);
    assertEquals(await sentNames(mine, OTHER_KEY), [
      "behavior:mine-3",
      "behavior:theirs-3",
    ]);
  });
});

Deno.test("promotion records: start answers the record it replaced, pauses and all, and leaves the others", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(dir);
    assertEquals(await repo.start(started()), null);
    assertEquals(await repo.start(started(OTHER_KEY)), null);
    const pause = { workflow: "nightly", serverWorkflowId: "w1" };
    for (const key of [KEY, OTHER_KEY]) {
      await repo.update(key, "repo-1", (r) => {
        r.setSent({ kind: "workflow", name: "nightly" }, DIGEST);
        r.addPendingPause(pause);
      });
    }
    const replaced = await repo.start(started());
    assertEquals(replaced?.pendingPauses, [pause]);
    assertEquals(replaced?.sent.size, 1);
    assertEquals(await sentNames(repo, KEY), []);
    assertEquals(await sentNames(repo, OTHER_KEY), ["workflow:nightly"]);
    const kept = await repo.find(KEY, "repo-1");
    assert(kept.kind === "found");
    // the same server workspace, so its schedules are still this record's to pause
    assertEquals(kept.record.pendingPauses, [pause]);
  });
});

Deno.test("promotion records: survive a swamp rewriting workspaces.json, which drops keys it does not know", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(dir);
    await repo.start(started());
    await repo.update(
      KEY,
      "repo-1",
      (r) => r.setSent({ kind: "vault", name: "v" }, DIGEST),
    );
    const before = await Deno.readTextFile(join(dir, "promotions.json"));

    const workspaces = join(dir, "workspaces.json");
    await Deno.writeTextFile(
      workspaces,
      JSON.stringify({ schemaVersion: 1, workspaces: [], promotions: [KEY] }),
    );
    await new WorkspaceRegistryFileRepository(dir).update((registry) =>
      registry.register({ name: "a", path: "/w/a", createdAt: "t" })
    );
    assertEquals(
      "promotions" in JSON.parse(await Deno.readTextFile(workspaces)),
      false,
    );

    assertEquals(await Deno.readTextFile(join(dir, "promotions.json")), before);
    assertEquals(await sentNames(repo, KEY), ["vault:v"]);
  });
});

Deno.test("promotion records: abandon puts back what a start replaced while the start is untouched, and leaves a record that moved on", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(dir);
    await repo.start(started(OTHER_KEY));
    assertEquals(await repo.abandon(started(), null), false);

    const first = started();
    assertEquals(await repo.start(first), null);
    assertEquals(await repo.abandon(first, null), true);
    assertEquals((await repo.find(KEY, "repo-1")).kind, "absent");

    await repo.start(started());
    await repo.update(KEY, "repo-1", (r) => {
      r.setSent({ kind: "workflow", name: "nightly" }, DIGEST);
    });
    const again = started();
    const replaced = await repo.start(again);
    assertEquals(await repo.abandon(again, replaced), true);
    assertEquals(await sentNames(repo, KEY), ["workflow:nightly"]);

    const moved = started();
    const before = await repo.start(moved);
    await repo.update(KEY, "repo-1", (r) => {
      r.setSent({ kind: "behavior", name: "dns" }, DIGEST);
    });
    assertEquals(await repo.abandon(moved, before), false);
    assertEquals(await sentNames(repo, KEY), ["behavior:dns"]);
    assertEquals(await sentNames(repo, OTHER_KEY), []);
    assertEquals((await repo.find(OTHER_KEY, "repo-1")).kind, "found");
  });
});

Deno.test("promotion records: a file of schema 1 is read, a pending create is written in schema 2, and a file with none pending goes back to schema 1", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "promotions.json"),
      JSON.stringify({ schemaVersion: 1, records: [RECORD] }),
    );
    const repo = new PromotionRecordFileRepository(dir);
    const old = await repo.find(KEY, "repo-1");
    assert(old.kind === "found");
    assertEquals(old.record.createPending, false);

    await repo.start(PromotionRecord.start({
      ...KEY,
      repoId: "repo-1",
      serverName: "edge",
      createPending: true,
    }));
    const pending = await repo.find(KEY, "repo-1");
    assert(pending.kind === "found" && pending.record.createPending);
    assertEquals(
      JSON.parse(await Deno.readTextFile(join(dir, "promotions.json")))
        .schemaVersion,
      2,
    );
    await repo.update(KEY, "repo-1", (r) => r.confirmCreate());
    const confirmed = await repo.find(KEY, "repo-1");
    assert(confirmed.kind === "found");
    assertEquals(confirmed.record.createPending, false);
    const stored = JSON.parse(
      await Deno.readTextFile(join(dir, "promotions.json")),
    );
    assertEquals(stored.schemaVersion, 1);
    assertEquals("createPending" in stored.records[0], false);
  });
});
