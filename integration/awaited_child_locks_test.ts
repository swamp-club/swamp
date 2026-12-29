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
import {
  LockHolderMarker,
  SWAMP_LOCK_ANCESTOR_PIDS,
  SWAMP_LOCK_AWAITED_NONCES,
  SWAMP_LOCK_HOLDER_TOKENS,
} from "../src/domain/datastore/lock_holder_marker.ts";
import { awaitedCommand } from "../src/infrastructure/process/awaited_command.ts";
import { buildRunnerEnvironment } from "../src/worker/dispatch_handler.ts";

const NAMES = [SWAMP_LOCK_AWAITED_NONCES, SWAMP_LOCK_HOLDER_TOKENS];

const cleared = Object.fromEntries(NAMES.map((name) => [name, ""]));

/** a verification run starts this suite under a swamp, whose env a child inherits */
class Unmarked extends Deno.Command {
  constructor(command: string | URL, options?: Deno.CommandOptions) {
    super(command, { ...options, env: { ...cleared, ...options?.env } });
  }
}

function swamp(inherited: Record<string, string> = {}, pid = 300) {
  const env = new Map(Object.entries(inherited));
  const marker = new LockHolderMarker({
    get: (key) => env.get(key),
    set: (key, value) => {
      env.set(key, value);
    },
    delete: (key) => {
      env.delete(key);
    },
  }, pid);
  marker.publish();
  const Command = awaitedCommand(Unmarked, marker);
  const child = (extra: Record<string, string> = {}) =>
    new Command(Deno.execPath(), {
      args: [
        "eval",
        "--no-config",
        `console.log(JSON.stringify(${
          JSON.stringify(NAMES)
        }.map((n) => Deno.env.get(n) || "")))`,
      ],
      stdout: "piped",
      env: { NO_COLOR: "1", ...extra },
    });
  return { marker, env, child };
}

function seen(output: Deno.CommandOutput): string {
  const [awaited, tokens] = JSON.parse(
    new TextDecoder().decode(output.stdout),
  );
  assertEquals(tokens, "");
  return awaited;
}

Deno.test("awaited child locks: children of parallel runs each carry only their own run's lock", async () => {
  const { marker, child } = swamp();
  const run = (nonce: string) =>
    marker.runHolding([nonce], async () => seen(await child().output()));
  assertEquals(await Promise.all([run("a"), run("b")]), ["a", "b"]);
});

Deno.test("awaited child locks: outputSync carries the run's lock", async () => {
  const { marker, child } = swamp();
  assertEquals(
    await marker.runHolding(
      ["n"],
      () => Promise.resolve(seen(child().outputSync())),
    ),
    "n",
  );
});

Deno.test("awaited child locks: a spawn child carries none, even when the method then waits for it", async () => {
  const { marker, child } = swamp();
  const output = await marker.runHolding(
    ["n"],
    () => child().spawn().output(),
  );
  assertEquals(seen(output), "");
});

Deno.test("awaited child locks: a runModel target's child carries the caller's lock and the target's", async () => {
  const { marker, child } = swamp();
  const got = await marker.runHolding(
    ["caller"],
    () =>
      marker.runHolding(
        ["target"],
        async () => seen(await child().output()),
      ),
  );
  assertEquals(got, "caller+target");
});

Deno.test("awaited child locks: a child outside any run carries none", async () => {
  assertEquals(seen(await swamp().child().output()), "");
});

Deno.test("awaited child locks: a grandchild is covered through a raw child and through a shell step", async () => {
  const top = swamp();
  const env = await top.marker.runHolding(
    ["top"],
    () => Promise.resolve(top.marker.awaitedChildEnv()),
  );
  const middle = swamp(env, 301);
  assertEquals(seen(await middle.child().output()), "top");
  assertEquals(
    await middle.marker.runHolding(
      ["mid"],
      async () =>
        (await middle.marker.beginChildHandOff())
          .lent[SWAMP_LOCK_AWAITED_NONCES],
    ),
    "top+mid",
  );
});

Deno.test("awaited child locks: a swamp removes what it inherited, so its spawn children carry nothing", async () => {
  const { env, child } = swamp({ [SWAMP_LOCK_AWAITED_NONCES]: "up" });
  assertEquals(env.has(SWAMP_LOCK_AWAITED_NONCES), false);
  assertEquals(seen(await child().spawn().output()), "");
});

Deno.test("awaited child locks: what a raw child's structural drain skips does not change", async () => {
  const { marker } = swamp();
  const env = await marker.runHolding(
    ["own"],
    () => Promise.resolve(marker.awaitedChildEnv()),
  );
  const relations = (childEnv: Record<string, string>) => {
    const relation = swamp(childEnv, 301).marker.lockRelation();
    return ["own", "sibling"].map((nonce) => relation({ pid: 300, nonce }));
  };
  const before = { [SWAMP_LOCK_ANCESTOR_PIDS]: "300" };
  assertEquals(relations({ ...before, ...env }), relations(before));
});

Deno.test("awaited child locks: a dispatched step's awaited child is told, its fire-and-forget one is not", async () => {
  const runnerEnv = buildRunnerEnvironment(
    { ...cleared },
    {},
    undefined,
    { pid: 500, hostname: "orchestrator", lockIds: ["step"] },
    "worker",
  );
  const runner = swamp(runnerEnv, 301);
  assertEquals(seen(await runner.child().output()), "step");
  assertEquals(runner.env.has(SWAMP_LOCK_AWAITED_NONCES), false);

  // the runner's own process env still names the step's tokens
  const fireAndForget = swamp(Object.fromEntries(runner.env), 302);
  assertEquals(fireAndForget.marker.awaitedLockIds(), new Set());
});

Deno.test("awaited child locks: a method that copies its process env into an awaited child's does not erase the nonces", async () => {
  const { marker, env, child } = swamp({ [SWAMP_LOCK_AWAITED_NONCES]: "up" });
  const copied = { ...Object.fromEntries(env), EXTRA: "1" };
  const got = await marker.runHolding(
    ["own"],
    async () => seen(await child(copied).output()),
  );
  assertEquals(got, "up+own");
});
