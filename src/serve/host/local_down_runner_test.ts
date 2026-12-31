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
import type { LocalServeMark } from "../../domain/serve/local_serve.ts";
import {
  type LocalDownDeps,
  type LocalDownEvent,
  type LocalRun,
  runLocalDown,
} from "./local_down_runner.ts";

class World {
  mark: LocalServeMark | null = {
    name: "shop",
    folder: "/repos/shop",
    installedService: false,
  };
  workspace = HostedWorkspace.active("shop").withFolder("/repos/shop");
  live = true;
  runs: LocalRun[] | null = [];
  /** how many looks a suspended serve is still draining */
  drains = 2;
  completed: string[] = [];
  otherRepoServed = false;
  clock = 0;
  did: string[] = [];

  deps(): LocalDownDeps {
    const suspend = (how: string) => {
      this.did.push(how);
      this.workspace = this.workspace.suspend(new Date(0));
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
      completed: (ids) =>
        Promise.resolve(
          new Set(ids.filter((id) => this.completed.includes(id))),
        ),
      suspend: () => suspend("suspend"),
      suspendOffline: () => suspend("suspend-offline"),
      status: () =>
        Promise.resolve({
          state: this.drains-- > 0 ? "ready" : "stopped",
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
        if (this.clock >= 2_000 && this.runs !== null) this.runs = [];
        return Promise.resolve();
      },
      now: () => this.clock,
    };
  }

  async down(wait = false): Promise<LocalDownEvent> {
    let last: LocalDownEvent | undefined;
    for await (const event of runLocalDown(this.deps(), { wait })) last = event;
    return last!;
  }
}

const RUN = { id: "r1", what: "order ship" };
const DOWN = {
  kind: "down",
  name: "shop",
  interrupted: [],
  finished: [],
  serviceRemoved: false,
  hostRuns: true,
} as const;

Deno.test("runLocalDown: unmarks only once the serve has stopped, and again does nothing", async () => {
  const world = new World();
  assertEquals(await world.down(), DOWN);
  assertEquals(world.did, ["suspend", "unmark after 0 drains"]);
  assertEquals(await world.down(), { kind: "not-up", name: "shop" });
});

Deno.test("runLocalDown: names what it interrupts, and with wait interrupts nothing", async () => {
  const cut = new World();
  const other = { id: "r2", what: "order pack" };
  cut.runs = [RUN, other];
  cut.completed = ["r2"];
  assertEquals(await cut.down(), {
    ...DOWN,
    interrupted: [RUN],
    finished: [other],
  });
  const waited = new World();
  waited.runs = [RUN];
  assertEquals(await waited.down(true), DOWN);
});

Deno.test("runLocalDown: with no host running it suspends in the host's place", async () => {
  const world = new World();
  world.live = false;
  assertEquals(await world.down(), { ...DOWN, hostRuns: false });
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

Deno.test("runLocalDown: a serve that never stops keeps its mark", async () => {
  const world = new World();
  world.drains = Infinity;
  await assertRejects(() => world.down(), Error, "still finishing its work");
  assertEquals(world.mark?.name, "shop");
});
