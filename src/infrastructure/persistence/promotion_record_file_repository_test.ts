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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import { UserError } from "../../domain/errors.ts";
import { ItemDigest } from "../../domain/promotion/item_digest.ts";
import { PromotionRecord } from "../../domain/promotion/promotion_record.ts";
import { FileLock } from "./file_lock.ts";
import { PromotionRecordFileRepository } from "./promotion_record_file_repository.ts";

const KEY = { workspace: "a", serverAddress: "https://one.example" };
const ITEM = { kind: "vault" as const, name: "v" };
const DIGEST = ItemDigest.parse("a".repeat(64));

function started(
  over: { serverAddress?: string; repoId?: string; serverName?: string } = {},
) {
  return PromotionRecord.start({
    ...KEY,
    repoId: "repo-1",
    serverName: "edge",
    ...over,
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

Deno.test("PromotionRecordFileRepository: absent before anything is written, then round-trips", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(join(dir, "config"));
    assertEquals(await repo.find(KEY, "repo-1"), { kind: "absent" });
    assertEquals(await repo.start(started()), null);
    const pause = { workflow: "nightly", serverWorkflowId: "w1" };
    await repo.update(KEY, "repo-1", (r) => {
      r.setSent(ITEM, DIGEST);
      r.addPendingPause(pause);
    });
    const read = await repo.find(
      { workspace: "a", serverAddress: "wss://ONE.example:443/" },
      "repo-1",
    );
    assertEquals(read.kind === "found" && read.record.toData(), {
      ...KEY,
      repoId: "repo-1",
      serverName: "edge",
      sent: [{ ...ITEM, digest: DIGEST.value }],
      pendingPauses: [pause],
    });
  });
});

Deno.test({
  name:
    "PromotionRecordFileRepository: the file is 0600, also over one that was not",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "promotions.json");
      const repo = new PromotionRecordFileRepository(dir);
      await repo.start(started());
      assertEquals((await Deno.stat(file)).mode! & 0o777, 0o600);
      await Deno.chmod(file, 0o644);
      await repo.update(KEY, "repo-1", (r) => r.setSent(ITEM, DIGEST));
      assertEquals((await Deno.stat(file)).mode! & 0o777, 0o600);
    });
  },
});

Deno.test("PromotionRecordFileRepository: a record of another repo is not used until it is started again", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(dir);
    await repo.start(started());
    const before = await Deno.readTextFile(join(dir, "promotions.json"));
    assertEquals(await repo.find(KEY, "repo-2"), { kind: "other_repo" });
    let ran = false;
    const error = await assertRejects(
      () =>
        repo.update(KEY, "repo-2", () => {
          ran = true;
        }),
      UserError,
    );
    assertEquals(error.code, "promotion_record_other_repo");
    assertEquals(ran, false);
    assertEquals(
      await Deno.readTextFile(join(dir, "promotions.json")),
      before,
    );
    await repo.start(started({ repoId: "repo-2" }));
    assertEquals((await repo.find(KEY, "repo-2")).kind, "found");
    assertEquals(await repo.find(KEY, "repo-1"), { kind: "other_repo" });
  });
});

Deno.test("PromotionRecordFileRepository: each server has its own record", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(dir);
    const two = { workspace: "a", serverAddress: "https://two.example" };
    await repo.start(started());
    await repo.start(started(two));
    await repo.update(two, "repo-1", (r) => r.setSent(ITEM, DIGEST));
    const one = await repo.find(KEY, "repo-1");
    assertEquals(one.kind === "found" && one.record.sent.size, 0);
    const other = await repo.find(two, "repo-1");
    assertEquals(other.kind === "found" && other.record.sent.size, 1);
  });
});

Deno.test("PromotionRecordFileRepository.update: refuses a missing record and keeps the file when the change throws", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(dir);
    const missing = await assertRejects(
      () => repo.update(KEY, "repo-1", () => {}),
      UserError,
    );
    assertEquals(missing.code, "promotion_record_missing");
    await repo.start(started());
    await assertRejects(
      () =>
        repo.update(KEY, "repo-1", (r) => {
          r.setSent(ITEM, DIGEST);
          throw new Error("stop");
        }),
      Error,
      "stop",
    );
    const read = await repo.find(KEY, "repo-1");
    assertEquals(read.kind === "found" && read.record.sent.size, 0);
  });
});

Deno.test("PromotionRecordFileRepository: a bounded lock wait gives up while another holder keeps the lock", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { lockKey: "promotions.json.lock" });
    await holder.acquire();
    try {
      const repo = new PromotionRecordFileRepository(dir, {
        maxWaitMs: 200,
        retryIntervalMs: 50,
        maxBackoffMs: 50,
      });
      await assertRejects(() => repo.start(started()), LockTimeoutError);
      assertEquals(await repo.find(KEY, "repo-1"), { kind: "absent" });
    } finally {
      await holder.release();
    }
  });
});

Deno.test("PromotionRecordFileRepository.start: carries the pending pauses of a replaced record only for the same server workspace", async () => {
  await withTempDir(async (dir) => {
    const repo = new PromotionRecordFileRepository(dir);
    const pause = { workflow: "nightly", serverWorkflowId: "w1" };
    const pendingOf = async (repoId: string) => {
      const read = await repo.find(KEY, repoId);
      assert(read.kind === "found");
      return read.record.pendingPauses;
    };
    await repo.start(started());
    await repo.update(KEY, "repo-1", (r) => r.addPendingPause(pause));

    await repo.start(started({ repoId: "repo-2" }));
    assertEquals(await pendingOf("repo-2"), [pause]);

    const replaced = await repo.start(
      started({ repoId: "repo-3", serverName: "other" }),
    );
    assertEquals(replaced?.pendingPauses, [pause]);
    assertEquals(await pendingOf("repo-3"), []);
  });
});
