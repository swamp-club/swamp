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
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import type { LeaderChange } from "../src/infrastructure/datastore_v3/serve_feed.ts";
import type { MachineRequest } from "./datastore_v3_litestream_machine_worker.ts";
import {
  ignore,
  MachineError,
  read,
  STALL_MS,
  withMachines,
} from "./datastore_v3_litestream_restore_helpers.ts";

Deno.test({
  name:
    "v3 restore: a reader restored behind another machine's lease replays through its read model, logs no outside reset and leaves its catalog current (swamp-club#4387)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const a = await world.machine("a", { captureWarnings: true });
      await a.send({ kind: "write", commits: 2, close: true });
      await a.send({ kind: "lease", ttlMs: 1_500 });
      await a.send({ kind: "write", commits: 1, close: false });
      await a.send({ kind: "catchUp" });
      // started before the stall, which a slow Worker load could outlast
      const b = await world.machine("b");
      const paused = a.send({ kind: "pause", ms: STALL_MS });
      await b.send({ kind: "write", commits: 1, close: true });
      await paused;
      await assertRejects(() => a.send({ kind: "close" }));
      const c = await world.machine("c");
      assertEquals((await read(c)).commits, 3);
      const acknowledged = await c.send({ kind: "files" }) as string[];
      await a.send({ kind: "warnings" });
      // the takeover holds the writer lease, so the zombie's restore cannot
      // recover under it and replays as a reader
      await b.send({ kind: "lease", ttlMs: 60_000 });
      assertEquals((await read(a)).commits, 3);
      const files = await a.send({ kind: "files" }) as string[];
      for (const file of acknowledged) {
        assert(files.includes(file), `${file} is applied after the restore`);
      }
      assertEquals(
        files.length,
        3,
        "the reader removes the zombie's file, which only the read model wrote",
      );
      assertEquals(await a.send({ kind: "readModel" }), {
        cursor: 3,
        populated: true,
      });
      const warnings = await a.send({ kind: "warnings" }) as string[];
      assertEquals(
        warnings.filter((w) => w.includes("outside the read model")),
        [],
      );
    });
  },
});

Deno.test({
  name:
    "v3 restore: a serve write confirmed before it answers survives a crash and a takeover (swamp-club#3489)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      await a.send({ kind: "lease", ttlMs: 1_500 });
      await a.send({ kind: "write", commits: 1, close: false });
      await a.send({ kind: "confirm" });
      await a.crash();
      const b = await world.machine("b");
      await b.send({ kind: "write", commits: 1, close: true });
      const c = await world.machine("c");
      assertEquals((await read(c)).commits, 4, "the acknowledged commit kept");
    });
  },
});

Deno.test({
  name:
    "v3 restore: a seeding writer that fails before confirming leaves the shared commits for the next checkout's writer (swamp-club#3491)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const before = await world.machine("before", { replica: "" });
      await before.send({ kind: "write", commits: 3, close: true });
      // The first writer seeds its copy and claims its lineage, then dies
      // before its first sync is confirmed. Its short lease then expires.
      const first = await world.machine("first", { checkout: "before" });
      await first.send({ kind: "lease", ttlMs: 1_500 });
      await first.send({ kind: "write", commits: 1, close: false });
      await first.crash();
      const claimed = await world.lineages();
      assert(claimed.newestStarted !== undefined, "first claimed a lineage");
      assertEquals(claimed.current, undefined);
      const other = await world.machine("other");
      await other.send({ kind: "write", commits: 1, close: true });
      const fresh = await world.machine("fresh");
      assertEquals((await read(fresh)).commits, 4);
    });
  },
});

Deno.test({
  name:
    "v3 restore: a follower that appended its new leader's commits above its own unconfirmed one rebuilds its read model when restored, instead of failing on a missing seq at every refresh",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const definition = crypto.randomUUID();
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      await a.send({ kind: "lease", ttlMs: 1_500 });
      // a's own commit, never confirmed: b takes over without it
      await a.send({ kind: "write", commits: 1, close: false });
      await a.send({ kind: "catchUp" });
      const own = await a.send({ kind: "highWater" }) as number;
      // started before the stall, which a slow Worker load could outlast
      const b = await world.machine("b");
      const paused = a.send({ kind: "pause", ms: STALL_MS });
      await b.send({ kind: "write", commits: 1, close: true, definition });
      await b.send({ kind: "write", commits: 1, close: true });
      await b.send({ kind: "write", commits: 1, close: true, definition });
      await paused;
      const leader = await b.send({ kind: "changes", since: own - 1 }) as {
        cursor: number;
        commit: unknown;
      }[];
      assertEquals(
        leader.map((change) => change.cursor),
        [own, own + 1, own + 2],
        "b's first commit sits at the cursor of a's dropped one",
      );
      // a's feed starts at its own high-water: b's commit at `own` is skipped
      await a.send({ kind: "follow", changes: [leader[1]] });
      await assertRejects(
        () => a.send({ kind: "follow", changes: [leader[2]] }),
        MachineError,
        "the leader's commit at cursor",
      );
      // a's lead ended with its process: a follower starts on its checkout
      await a.stopSidecars();
      await a.crash();
      const follower = await world.machine("a2", {
        checkout: "a",
        captureSpans: true,
      });
      // a second refresh restores nothing: a read model left behind fails again
      assertEquals(await follower.send({ kind: "refresh" }), own + 2);
      const spans = await follower.send({ kind: "spans" }) as string[];
      for (
        const name of [
          "swamp.datastore.v3.restore.compare",
          "swamp.datastore.v3.copy.rebuild",
        ]
      ) {
        assert(spans.includes(name), `${name} in ${spans.join(", ")}`);
      }
      assertEquals(spans.includes("swamp.datastore.v3.copy.catch_up"), false);
      assertEquals(await follower.send({ kind: "refresh" }), own + 2);
      const files = await follower.send({ kind: "files" }) as string[];
      assert(
        files.includes(`${definition}.yaml`),
        "the definition b wrote is applied after the restore",
      );
    });
  },
});

Deno.test({
  name:
    "v3 restore: a takeover that drops only a fed tail repairs the partitions it wrote, and the commit reusing a dropped cursor is applied (swamp-club#5196)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const model = crypto.randomUUID();
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      const f = await world.machine("f", { captureSpans: true });
      // as serve's follower: restored, its handle kept open for the feed
      assertEquals(await f.send({ kind: "refresh" }), 2);
      await a.send({ kind: "lease", ttlMs: 1_500 });
      await a.send({ kind: "write", commits: 1, close: false });
      await a.send({ kind: "confirm" });
      // never confirmed: the replica the takeover restores ends before it
      await a.send({
        kind: "write",
        commits: 1,
        close: false,
        data: { model, name: "dropped" },
      });
      // a closing sync would publish the commit as acknowledged
      const fed = await a.send({ kind: "changes", since: 2, open: true }) as {
        cursor: number;
        commit: unknown;
      }[];
      assertEquals(fed.map((change) => change.cursor), [3, 4]);
      await f.send({ kind: "follow", changes: fed });
      await f.send({ kind: "catchUp" });
      const before = await f.send({ kind: "dataFiles" }) as string[];
      assert(
        before.some((file) => file.endsWith(`${model}/dropped/1/raw`)),
        `the fed commit's file is applied: ${before.join(", ")}`,
      );
      await a.stopSidecars();
      await a.crash();
      await f.send({
        kind: "write",
        commits: 1,
        close: true,
        data: { model, name: "kept" },
      });
      assertEquals(await f.send({ kind: "rebuildScopes" }), [
        { scope: "partitions", partitions: 1 },
      ]);
      const changes = await f.send({ kind: "changes", since: 3 }) as {
        cursor: number;
      }[];
      assertEquals(
        changes.map((change) => change.cursor),
        [4],
        "the takeover's commit sits at the dropped one's cursor",
      );
      // caught up from the restored copy's last position, not the dropped one's
      assertEquals(await f.send({ kind: "refresh" }), 4);
      const after = await f.send({ kind: "dataFiles" }) as string[];
      assertEquals(
        after.some((file) => file.endsWith(`${model}/dropped/1/raw`)),
        false,
        `the dropped commit's file is removed: ${after.join(", ")}`,
      );
      assert(
        after.some((file) => file.endsWith(`${model}/kept/1/raw`)),
        `the takeover's commit is applied: ${after.join(", ")}`,
      );
    });
  },
});

Deno.test({
  name:
    "v3 restore: a leader that restarts as a follower holding a commit it never confirmed restores it away at boot, and a second refresh restores nothing (swamp-club#5145)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      // long enough that the crashed holder's lease is still busy at boot
      await a.send({ kind: "lease", ttlMs: 60_000 });
      await a.send({ kind: "write", commits: 1, close: false });
      const own = await a.send({ kind: "highWater" }) as number;
      await a.stopSidecars();
      await a.crash();
      const follower = await world.machine("a2", { checkout: "a" });
      assertEquals(await follower.send({ kind: "followHold" }), "follower");
      assertEquals(
        await follower.send({ kind: "feedCursor" }),
        own - 1,
        "the feed starts at the head's acknowledged mark, not the own commit",
      );
      const restored = await follower.send({ kind: "copyStateInode" });
      await follower.send({ kind: "refresh" });
      assertEquals(
        await follower.send({ kind: "copyStateInode" }),
        restored,
        "a copy just restored is current",
      );
      assertEquals(await follower.send({ kind: "feedCursor" }), own - 1);
    });
  },
});

Deno.test({
  name:
    "v3 restore: a follower refreshed after its own unconfirmed commit takes its new leader's commit at that cursor instead of diverging (swamp-club#5145)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const definition = crypto.randomUUID();
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      await a.send({ kind: "lease", ttlMs: 1_500 });
      await a.send({ kind: "write", commits: 1, close: false });
      const own = await a.send({ kind: "highWater" }) as number;
      await a.stopSidecars();
      await a.crash();
      const follower = await world.machine("a2", { checkout: "a" });
      await follower.send({ kind: "refresh" });
      assertEquals(await follower.send({ kind: "feedCursor" }), own - 1);
      const b = await world.machine("b");
      await b.send({ kind: "write", commits: 1, close: true, definition });
      await b.send({ kind: "write", commits: 1, close: true });
      const leader = await b.send({ kind: "changes", since: own - 1 }) as {
        cursor: number;
        commit: unknown;
      }[];
      assertEquals(leader.map((change) => change.cursor), [own, own + 1]);
      await follower.send({ kind: "follow", changes: leader });
      assertEquals(await follower.send({ kind: "feedCursor" }), own + 1);
      const files = await follower.send({ kind: "files" }) as string[];
      assert(
        files.includes(`${definition}.yaml`),
        "the definition b wrote at the dropped commit's cursor is applied",
      );
    });
  },
});

Deno.test({
  name:
    "v3 restore: a follower whose boot restore of its own unconfirmed commit fails still boots, but neither its feed nor a refresh follows from that commit (swamp-club#5145)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      await a.send({ kind: "lease", ttlMs: 60_000 });
      await a.send({ kind: "write", commits: 1, close: false });
      const own = await a.send({ kind: "highWater" }) as number;
      await a.stopSidecars();
      await a.crash();
      const follower = await world.machine("a2", {
        checkout: "a",
        binaryMissing: true,
      });
      assertEquals(await follower.send({ kind: "followHold" }), "follower");
      assertEquals(
        await follower.send({ kind: "highWater" }),
        own,
        "read as it was",
      );
      await assertRejects(
        () => follower.send({ kind: "feedCursor" }),
        MachineError,
        "before it follows the leader",
      );
      await assertRejects(
        () => follower.send({ kind: "refresh" }),
        MachineError,
        "before it follows the leader",
      );
    });
  },
});

Deno.test({
  name:
    "v3 restore: a following boot whose restore of a copy behind the head fails opens no feed, and a refresh restores before following (swamp-club#5145)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      const lost = await a.send({ kind: "copyState" }) as string;
      await a.send({ kind: "write", commits: 1, close: true });
      await a.send({ kind: "lease", ttlMs: 60_000 });
      await a.send({ kind: "write", commits: 1, close: false });
      // the copy state a full disk never wrote: the copy reads as behind
      await a.send({ kind: "copyState", text: lost });
      const own = await a.send({ kind: "highWater" }) as number;
      await a.stopSidecars();
      await a.crash();
      const follower = await world.machine("a2", {
        checkout: "a",
        binaryMissing: true,
      });
      assertEquals(await follower.send({ kind: "followHold" }), "follower");
      await assertRejects(
        () => follower.send({ kind: "feedCursor" }),
        MachineError,
        "before it follows the leader",
      );
      await assertRejects(
        () => follower.send({ kind: "refresh" }),
        MachineError,
        "before it follows the leader",
      );
      await follower.send({ kind: "binaryFound" });
      await follower.send({ kind: "refresh" });
      assertEquals(await follower.send({ kind: "feedCursor" }), own - 1);
    });
  },
});

Deno.test({
  name:
    "v3 restore: a stepped-down leader whose boot read its own unconfirmed commit removes that commit's file once a restore drops it, though it cannot take the writer lock (swamp-club#5145)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const definition = crypto.randomUUID();
      const a = await world.machine("a");
      await a.send({ kind: "write", commits: 2, close: true });
      const lost = await a.send({ kind: "copyState" }) as string;
      await a.send({ kind: "write", commits: 1, close: true });
      // held past the test, so the follower never takes the writer lock
      await a.send({ kind: "lease", ttlMs: 60_000 });
      await a.send({ kind: "write", commits: 1, close: false, definition });
      await a.send({ kind: "copyState", text: lost });
      const own = await a.send({ kind: "highWater" }) as number;
      await a.stopSidecars();
      await a.crash();
      const follower = await world.machine("a2", {
        checkout: "a",
        binaryMissing: true,
      });
      assertEquals(await follower.send({ kind: "followHold" }), "follower");
      await follower.send({ kind: "catchUp" });
      assert(
        (await follower.send({ kind: "files" }) as string[]).includes(
          `${definition}.yaml`,
        ),
        "the boot materialised the commit it kept",
      );
      await assertRejects(
        () => follower.send({ kind: "feedCursor" }),
        MachineError,
        "before it follows the leader",
      );
      await follower.send({ kind: "binaryFound" });
      await follower.send({ kind: "refresh" });
      assertEquals(await follower.send({ kind: "feedCursor" }), own - 1);
      const files = await follower.send({ kind: "files" }) as string[];
      assertEquals(
        files.includes(`${definition}.yaml`),
        false,
        "the dropped commit's file is removed",
      );
      assertEquals(files.length, 3, "the replicated commits' files stay");
    });
  },
});

/** machine a leads, and b followed it and went down holding its first commits */
async function followerWentDown(
  world: Parameters<Parameters<typeof withMachines>[0]>[0],
) {
  const a = await world.machine("a");
  await a.send({ kind: "lease", ttlMs: 60_000 });
  await a.send({ kind: "write", commits: 2, close: false });
  await a.send({ kind: "confirm" });
  const b = await world.machine("b");
  assertEquals(await b.send({ kind: "followHold" }), "follower");
  const held = await b.send({ kind: "feedCursor" }) as number;
  assertEquals(held, await a.send({ kind: "highWater" }));
  const restored = await b.send({ kind: "copyStateInode" });
  await b.crash();
  return { a, held, restored };
}

const changesFrom = async (
  machine: { send(request: MachineRequest): Promise<unknown> },
  since: number,
) =>
  await machine.send({ kind: "changes", since, open: true }) as LeaderChange[];

Deno.test({
  name:
    "v3 restore: a follower that restarts some commits behind the same leader restores nothing and takes them from the feed; a refresh, as after a dead feed, still restores (swamp-club#6449)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const { a, held, restored } = await followerWentDown(world);
      await a.send({ kind: "write", commits: 2, close: false });
      await a.send({ kind: "confirm" });
      const head = await a.send({ kind: "highWater" }) as number;
      const b = await world.machine("b2", { checkout: "b" });
      assertEquals(await b.send({ kind: "followHold" }), "follower");
      assertEquals(await b.send({ kind: "copyStateInode" }), restored);
      assertEquals(await b.send({ kind: "feedCursor" }), held);
      const missed = await changesFrom(a, held);
      assertEquals(missed.length, 2);
      await b.send({ kind: "follow", changes: missed });
      assertEquals(await b.send({ kind: "feedCursor" }), head);
      await a.send({ kind: "catchUp" });
      assertEquals(
        await b.send({ kind: "files" }),
        await a.send({ kind: "files" }),
      );
      await b.send({ kind: "refresh" });
      assertNotEquals(await b.send({ kind: "copyStateInode" }), restored);
      assertEquals(await b.send({ kind: "feedCursor" }), head);
    });
  },
});

Deno.test({
  name:
    "v3 restore: a follower that restarts holding every commit restores nothing, though its recorded restore is older than the head (swamp-club#6449)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const { a, held, restored } = await followerWentDown(world);
      await a.send({ kind: "write", commits: 1, close: false });
      await a.send({ kind: "confirm" });
      const b = await world.machine("b2", { checkout: "b" });
      await b.send({ kind: "followHold" });
      await b.send({ kind: "follow", changes: await changesFrom(a, held) });
      await b.crash();
      const again = await world.machine("b3", { checkout: "b" });
      await again.send({ kind: "followHold" });
      assertEquals(await again.send({ kind: "copyStateInode" }), restored);
      assertEquals(
        await again.send({ kind: "feedCursor" }),
        await a.send({ kind: "highWater" }),
      );
    });
  },
});

Deno.test({
  name:
    "v3 restore: a follower that restarts after another node took the lead restores (swamp-club#6449)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const { a, restored } = await followerWentDown(world);
      await a.send({ kind: "close" });
      const c = await world.machine("c");
      await c.send({ kind: "write", commits: 1, close: true });
      await c.send({ kind: "lease", ttlMs: 60_000 });
      const b = await world.machine("b2", { checkout: "b" });
      assertEquals(await b.send({ kind: "followHold" }), "follower");
      assertNotEquals(await b.send({ kind: "copyStateInode" }), restored);
      assertEquals((await read(b)).commits, 3);
    });
  },
});

Deno.test({
  name:
    "v3 restore: a follower that restarts after its leader's checkout wrote under a new lease restores, though the lineage goes on (swamp-club#6449)",
  ignore,
  async fn() {
    await withMachines(async (world) => {
      const { a, restored } = await followerWentDown(world);
      const lineage = JSON.parse(
        await a.send({ kind: "copyState" }) as string,
      ).lineageFence;
      await a.send({ kind: "close" });
      const again = await world.machine("a2", { checkout: "a" });
      await again.send({ kind: "write", commits: 1, close: true });
      await again.send({ kind: "lease", ttlMs: 60_000 });
      assertEquals(
        JSON.parse(await again.send({ kind: "copyState" }) as string)
          .lineageFence,
        lineage,
        "the same checkout continues its lineage",
      );
      const b = await world.machine("b2", { checkout: "b" });
      assertEquals(await b.send({ kind: "followHold" }), "follower");
      assertNotEquals(await b.send({ kind: "copyStateInode" }), restored);
    });
  },
});
