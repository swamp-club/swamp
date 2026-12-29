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
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { channelPair } from "../../domain/remote/channel_pair_test_helpers.ts";
import { WorkerMethod } from "../../domain/remote/protocol.ts";
import type { RpcChannel } from "../../domain/remote/rpc_channel.ts";
import { BundleRegistry } from "../bundle_registry.ts";
import { SourceRuns } from "../source_runs.ts";
import type { SourceWorker } from "../worker_gateway.ts";
import { type SourcePlace, SourcePlacements } from "./source_placements.ts";

const HOLD_MS = 60_000;
const AT_SITE = { labels: { site: "7" } };

function worker(name: string, overrides: Partial<SourceWorker> = {}) {
  return {
    name,
    instanceUuid: `uuid-${name}`,
    labels: { site: "7" },
    platform: "linux",
    arch: "x86_64",
    status: "idle",
    connected: true,
    runsEventSources: true,
    channel: channelPair().serve,
    ...overrides,
  } as SourceWorker;
}

function fixture(...pool: SourceWorker[]) {
  const state = { pool, time: 0, started: [] as string[] };
  const placements = new SourcePlacements({
    gateway: {
      sourceCandidates: () => state.pool,
      sourceChannel: (name) =>
        state.pool.find((worker) => worker.name === name)!.channel!,
      sourceStarted: ({ worker, instanceUuid, source }) => {
        const run = `${source} on ${worker} ${instanceUuid}`;
        state.started.push(run);
        return () => state.started.splice(state.started.indexOf(run), 1);
      },
    },
    runs: new SourceRuns(),
    bundles: new BundleRegistry(),
    holdMs: HOLD_MS,
    now: () => state.time,
  });
  return { state, placements };
}

function onWorker(place: SourcePlace) {
  assert(place.kind === "worker", JSON.stringify(place));
  return place;
}

/** a connection whose worker answers when it is let */
function answering(): { channel: RpcChannel; asked: string[]; end(): void } {
  const { serve, worker } = channelPair();
  const asked: string[] = [];
  const ended = Promise.withResolvers<void>();
  worker.register(WorkerMethod.sourceSettled, async (params) => {
    asked.push((params as { source: string }).source);
    await ended.promise;
    return {};
  });
  return { channel: serve, asked, end: () => ended.resolve() };
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

/** its run ended and the worker did not say so */
function dropped(place: SourcePlace): void {
  const { placement, release } = onWorker(place);
  placement.unconfirmed();
  release();
}

Deno.test("SourcePlacements: a source without placement runs in serve, whatever workers there are", () => {
  const { placements } = fixture(worker("a"));
  assertEquals(placements.take({ name: "orders" }), { kind: "serve" });
});

Deno.test("SourcePlacements: sources taken in one turn spread out, and a released place is free again", () => {
  const { placements } = fixture(worker("a"), worker("b"));
  const takeFor = (name: string) =>
    onWorker(placements.take({ name, ...AT_SITE }));
  const first = takeFor("one");
  assertEquals(first.placement.worker, "a");
  assertEquals(takeFor("two").placement.worker, "b");
  first.release();
  assertEquals(takeFor("three").placement.worker, "a");
});

Deno.test("SourcePlacements: a source with a place gets no second one until it is released, and a late release takes nothing away", () => {
  const { placements } = fixture(worker("a"));
  const entry = { name: "orders", ...AT_SITE };
  const first = onWorker(placements.take(entry));
  assertEquals(placements.take(entry).kind, "waiting");
  assertEquals(placements.take({ name: "orders" }).kind, "waiting");
  first.release();
  onWorker(placements.take(entry));
  first.release();
  assertEquals(placements.take(entry).kind, "waiting");
});

Deno.test("SourcePlacements: without a matching worker it says what it waits for", () => {
  const { state, placements } = fixture();
  const entry = { name: "orders", ...AT_SITE };
  const place = placements.take(entry);
  assert(place.kind === "waiting");
  assertStringIncludes(place.waitingFor, "site=7");
  state.pool = [worker("a", { runsEventSources: false })];
  assertEquals(placements.take(entry).kind, "waiting");
  state.pool.push(worker("b"));
  assertEquals(onWorker(placements.take(entry)).placement.worker, "b");
});

Deno.test("SourcePlacements: a lost run holds its source, in serve too, until the same worker process says it ended", async () => {
  const { state, placements } = fixture(worker("a"), worker("b"));
  const entry = { name: "orders", ...AT_SITE };
  dropped(placements.take(entry));
  state.pool[0] = worker("a", { connected: false, channel: null });
  for (const waiting of [entry, { name: "orders" }]) {
    const place = placements.take(waiting);
    assert(place.kind === "waiting");
    assertStringIncludes(place.waitingFor, "worker 'a'");
  }
  assertEquals(placements.take({ name: "other" }).kind, "serve");

  const restarted = answering();
  restarted.end();
  state.pool[0] = worker("a", {
    instanceUuid: "another process",
    channel: restarted.channel,
  });
  assertEquals(placements.take(entry).kind, "waiting");
  await turn();
  assertEquals(restarted.asked, []);
  assertEquals(placements.take(entry).kind, "waiting");

  const back = answering();
  state.pool[0] = worker("a", { channel: back.channel });
  assertEquals(placements.take(entry).kind, "waiting");
  assertEquals(placements.take(entry).kind, "waiting");
  await waitFor(() => back.asked.length > 0, "the worker is asked");
  assertEquals(back.asked, ["orders"]);
  back.end();
  await waitFor(() => placements.take(entry).kind === "worker", "a place");
});

Deno.test("SourcePlacements: a worker that fails to answer is asked again", async () => {
  const { state, placements } = fixture(worker("a"));
  const entry = { name: "orders", ...AT_SITE };
  const { serve, worker: peer } = channelPair();
  let asked = 0;
  peer.register(WorkerMethod.sourceSettled, () => {
    if (++asked === 1) return Promise.reject(new Error("busy"));
    return Promise.resolve({});
  });
  dropped(placements.take(entry));
  state.pool[0] = worker("a", { channel: serve });
  await waitFor(() => placements.take(entry).kind === "worker", "a place");
  assertEquals(asked, 2);
});

Deno.test("SourcePlacements: a worker that restarted after it was chosen is not given the source", () => {
  const { state, placements } = fixture(worker("a"));
  const { placement } = onWorker(
    placements.take({ name: "orders", ...AT_SITE }),
  );
  assertEquals(placement.channel(), state.pool[0].channel);
  state.pool[0] = worker("a", { instanceUuid: "another process", labels: {} });
  assertThrows(() => placement.channel(), Error, "it left before");
});

Deno.test("SourcePlacements: a worker that stays away holds its source for the hold time and no longer", () => {
  const { state, placements } = fixture(worker("a"), worker("b"));
  const entry = { name: "orders", ...AT_SITE };
  dropped(placements.take(entry));
  state.pool = [worker("b")];
  state.time = HOLD_MS - 1;
  assertEquals(placements.take(entry).kind, "waiting");
  state.time = HOLD_MS;
  assertEquals(onWorker(placements.take(entry)).placement.worker, "b");
});

Deno.test("SourcePlacements: a worker removed for its token holds no source, whether it was removed before or after the run ended", () => {
  for (const removedFirst of [true, false]) {
    const { state, placements } = fixture(worker("a"), worker("b"));
    const entry = { name: "orders", ...AT_SITE };
    const place = placements.take(entry);
    const remove = (instanceUuid: string) =>
      placements.workerRemoved({ name: "a", instanceUuid });
    remove("another process");
    if (removedFirst) remove("uuid-a");
    dropped(place);
    state.pool = [worker("b")];
    if (!removedFirst) {
      assertEquals(placements.take(entry).kind, "waiting");
      remove("uuid-a");
    }
    assertEquals(onWorker(placements.take(entry)).placement.worker, "b");
  }
});

Deno.test("SourcePlacements: a run is shown on the worker process it was given to, until it ends", () => {
  const { state, placements } = fixture(worker("w-1"));
  const place = onWorker(placements.take({ name: "orders", ...AT_SITE }));
  assertEquals(state.started, []);
  const ended = place.placement.started();
  assertEquals(state.started, ["orders on w-1 uuid-w-1"]);
  ended();
  assertEquals(state.started, []);
});
