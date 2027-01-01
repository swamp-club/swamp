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
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import { HostedWorkspace } from "../../domain/serve/hosted_workspace.ts";
import type {
  LocalInterruptedRun,
  LocalServeMark,
} from "../../domain/serve/local_serve.ts";
import {
  type LocalDownDeps,
  type LocalDownEvent,
  type LocalRun,
  type LocalRunOutcome,
  runLocalDown,
} from "./local_down_runner.ts";

const cut = (id: string): LocalInterruptedRun => ({
  id,
  what: `order-${id} ship`,
  name: `order-${id}`,
  next: "set-state",
  unguarded: [],
});

class World {
  mark: LocalServeMark | null = {
    name: "shop",
    folder: "/repos/shop",
    installedService: false,
  };
  workspace = HostedWorkspace.active("shop").withFolder("/repos/shop");
  live = true;
  runs: LocalRun[] = [];
  /** how many looks a suspended serve is still draining */
  drains = 2;
  /** what the host leaves a suspended serve in */
  endsAs: "stopped" | "failed" = "stopped";
  /** when the running work ends, and when more begins */
  endsAt = 2_000;
  moreAt = Infinity;
  outcomes = new Map<string, LocalRunOutcome>();
  interrupted: LocalInterruptedRun[] = [cut("old")];
  /** cut off by the stop, whatever ran when it was asked */
  cutByStop: LocalInterruptedRun[] = [];
  otherRepoServed = false;
  clock = 0;
  did: string[] = [];

  deps(): LocalDownDeps {
    const suspend = (how: string) => {
      this.did.push(how);
      this.workspace = this.workspace.suspend(new Date(0));
      this.interrupted.push(...this.cutByStop);
      return Promise.resolve();
    };
    return {
      name: () => Promise.resolve("shop"),
      mark: () => Promise.resolve(this.mark),
      wanted: () => Promise.resolve(this.workspace),
      hostRecord: () =>
        Promise.resolve({
          kind: "found",
          liveness: this.live ? "live" : "stale",
          record: { address: "http://127.0.0.1:8080" },
        } as unknown as HostRecordView),
      runs: () => Promise.resolve(this.runs),
      running: () => Promise.resolve(this.runs.length > 0),
      outcomes: () => Promise.resolve(this.outcomes),
      interrupted: () => Promise.resolve([...this.interrupted]),
      suspend: () => suspend("suspend"),
      suspendOffline: () => suspend("suspend-offline"),
      status: () =>
        Promise.resolve({
          state: this.drains-- > 0 ? "ready" : this.endsAs,
          wanted: "suspended",
          restarts: 0,
          reason: null,
          updatedAt: "",
        }),
      removeMark: () => {
        this.did.push(`unmark after ${Math.max(this.drains, 0)} drains`);
        this.mark = null;
        return Promise.resolve();
      },
      keepService: () => Promise.resolve(this.otherRepoServed),
      removeService: () => {
        this.did.push("remove-service");
        return Promise.resolve();
      },
      sleep: (ms) => {
        this.clock += ms;
        if (this.clock === this.moreAt) {
          this.runs = [...this.runs, { id: "late", what: "pack", steps: [] }];
        }
        if (this.clock >= this.endsAt) this.runs = [];
        return Promise.resolve();
      },
      now: () => this.clock,
    };
  }

  async down(force = false): Promise<LocalDownEvent> {
    let last: LocalDownEvent | undefined;
    for await (const event of runLocalDown(this.deps(), { force })) {
      last = event;
    }
    return last!;
  }
}

const DOWN = {
  kind: "down",
  name: "shop",
  interrupted: [],
  ended: [],
  serviceRemoved: false,
  hostRuns: true,
} as const;

Deno.test("runLocalDown: unmarks only once the serve has stopped, and again does nothing", async () => {
  const world = new World();
  assertEquals(await world.down(), DOWN);
  assertEquals(world.did, ["suspend", "unmark after 0 drains"]);
  assertEquals(await world.down(), { kind: "not-up", name: "shop" });
});

Deno.test("runLocalDown: waits for running work, and with force says how each run ended", async () => {
  const waited = new World();
  waited.runs = [{ id: "r1", what: "order ship", steps: [] }];
  assertEquals(await waited.down(), DOWN);
  assertEquals(waited.clock >= 2_000, true);

  const forced = new World();
  const [done, failed] = [{ id: "r2", what: "pack", steps: [] }, {
    id: "r3",
    what: "x",
    steps: [],
  }];
  forced.runs = [{ id: "r1", what: "order ship", steps: [] }, done, failed];
  forced.outcomes = new Map([["r2", "completed"], ["r3", "failed"]]);
  // late began after the runs were listed
  forced.cutByStop = [cut("r1"), cut("late")];
  assertEquals(await forced.down(true), {
    ...DOWN,
    interrupted: [cut("r1"), cut("late")],
    ended: [{ id: "r2", what: "pack", outcome: "completed" }, {
      id: "r3",
      what: "x",
      outcome: "failed",
    }],
  });
});

Deno.test("runLocalDown: with no host running it suspends in the host's place", async () => {
  const world = new World();
  world.live = false;
  // what the host's end cut off is told now
  assertEquals(await world.down(), {
    ...DOWN,
    interrupted: [cut("old")],
    hostRuns: false,
  });
  assertEquals(world.did[0], "suspend-offline");
});

Deno.test("runLocalDown: removes a service up installed only when no other repo is served", async () => {
  for (const otherRepoServed of [true, false]) {
    const world = new World();
    world.mark = { ...world.mark!, installedService: true };
    world.otherRepoServed = otherRepoServed;
    assertEquals(await world.down(), {
      ...DOWN,
      serviceRemoved: !otherRepoServed,
      hostRuns: otherRepoServed,
    });
    assertEquals(world.did.includes("remove-service"), !otherRepoServed);
  }
});

Deno.test("runLocalDown: a serve its host gave up on is down at once", async () => {
  const world = new World();
  world.endsAs = "failed";
  world.drains = 0;
  assertEquals(await world.down(), DOWN);
  assertEquals(world.clock, 0);
});

Deno.test("runLocalDown: told to leave the login service, it still unmarks the repo", async () => {
  const world = new World();
  world.mark = { ...world.mark!, installedService: true };
  const events = await Array.fromAsync(
    runLocalDown(world.deps(), { force: true, leaveService: true }),
  );
  assertEquals(events.at(-1), DOWN);
  assertEquals(world.did, ["suspend", "unmark after 0 drains"]);
});

Deno.test("runLocalDown: a serve that never stops keeps its mark", async () => {
  const world = new World();
  world.drains = Infinity;
  await assertRejects(() => world.down(), Error, "still finishing its work");
  assertEquals(world.mark?.name, "shop");
});

Deno.test("runLocalDown: a long wait names the work again each minute, and at once when it changes", async () => {
  const world = new World();
  world.runs = [{ id: "r1", what: "order ship", steps: [] }];
  world.moreAt = 9_500;
  world.endsAt = 131_000;
  const said: [number, string[]][] = [];
  for await (const event of runLocalDown(world.deps(), { force: false })) {
    if (event.kind === "running") {
      said.push([event.waitedMs, event.runs.map((run) => run.id)]);
    }
  }
  assertEquals(said, [
    [0, ["r1"]],
    [10_000, ["r1", "late"]],
    [70_000, ["r1", "late"]],
    [130_000, ["r1", "late"]],
  ]);
});
