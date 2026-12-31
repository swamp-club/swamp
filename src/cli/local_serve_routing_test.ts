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
import type { HostRecordView } from "../domain/serve/attached_start.ts";
import { HostedWorkspace } from "../domain/serve/hosted_workspace.ts";
import {
  LOCAL_SERVE_WAIT_MS,
  localServeAddress,
  type LocalServeRoutingDeps,
} from "./local_serve_routing.ts";

const REPO = "/repos/shop";

class World {
  marks = true;
  state = "ready";
  live = true;
  startedBy = "daemon";
  stopReason: string | undefined;
  wanted = HostedWorkspace.active("shop").withFolder(REPO);
  clock = 0;
  reads = 0;
  onSleep = () => {};

  deps(): LocalServeRoutingDeps {
    return {
      anyMarks: () => Promise.resolve(this.marks),
      realPath: (path) => {
        this.reads++;
        return Promise.resolve(path);
      },
      registeredName: () => Promise.resolve("shop"),
      mark: () =>
        Promise.resolve({
          kind: "found",
          mark: { name: "shop", folder: REPO, installedService: false },
        }),
      wanted: () => Promise.resolve({ kind: "found", workspace: this.wanted }),
      status: () =>
        Promise.resolve({
          state: this.state as "ready",
          wanted: "active",
          restarts: 0,
          reason: null,
          updatedAt: "",
        }),
      hostRecord: () =>
        Promise.resolve({
          kind: "found",
          liveness: this.live ? "live" : "stale",
          record: {
            address: "http://127.0.0.1:8080",
            state: "listening",
            startedBy: this.startedBy,
            stopReason: this.stopReason,
          },
        } as unknown as HostRecordView),
      sleep: (ms) => {
        this.clock += ms;
        this.onSleep();
        return Promise.resolve();
      },
      now: () => this.clock,
    };
  }
}

Deno.test("localServeAddress: a command goes to the ready serve, and one that cannot is refused", async () => {
  const world = new World();
  assertEquals(
    await localServeAddress(REPO, "serve", world.deps()),
    "http://127.0.0.1:8080/w/shop",
  );
  await assertRejects(
    () => localServeAddress(REPO, "refuse", world.deps()),
    Error,
    "swamp serve local down",
  );
  assertEquals(
    await localServeAddress(REPO, "here", world.deps()),
    undefined,
  );
});

Deno.test("localServeAddress: without a mark nothing else is read", async () => {
  const world = new World();
  world.marks = false;
  assertEquals(await localServeAddress(REPO, "serve", world.deps()), undefined);
  assertEquals(world.reads, 0);
});

Deno.test("localServeAddress: a suspended workspace's commands run here again", async () => {
  const world = new World();
  world.wanted = world.wanted.suspend(new Date(0));
  for (const rule of ["serve", "refuse"] as const) {
    assertEquals(await localServeAddress(REPO, rule, world.deps()), undefined);
  }
});

Deno.test("localServeAddress: waits for a serve that is coming back", async () => {
  const world = new World();
  world.live = false;
  world.onSleep = () => world.live = world.clock >= 9_000;
  assertEquals(
    await localServeAddress(REPO, "serve", world.deps()),
    "http://127.0.0.1:8080/w/shop",
  );
});

Deno.test("localServeAddress: refuses after the wait, and at once where nothing will come back", async () => {
  const cases: [Partial<World>, number][] = [
    [{ state: "backoff" }, LOCAL_SERVE_WAIT_MS],
    [{ state: "starting" }, LOCAL_SERVE_WAIT_MS],
    [{ live: false }, LOCAL_SERVE_WAIT_MS],
    [{ state: "failed" }, 0],
    [{ live: false, startedBy: "detached" }, 0],
  ];
  for (const [state, waited] of cases) {
    const world = Object.assign(new World(), state);
    await assertRejects(
      () => localServeAddress(REPO, "serve", world.deps()),
      Error,
      "so the command was not run",
    );
    assertEquals(world.clock, waited);
  }
});
