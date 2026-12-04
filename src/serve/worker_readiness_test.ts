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
  assessWorkerReadiness,
  TOO_FEW_WORKERS,
  type WorkerProbeDeps,
  workerReadinessProbe,
  workersComponent,
  type WorkerState,
} from "./worker_readiness.ts";

const idle: WorkerState = { connected: true, status: "idle" };
const busy: WorkerState = { connected: true, status: "busy" };
const unverified: WorkerState = { connected: true, status: "unverified" };
const draining: WorkerState = { connected: true, status: "draining" };
const gone: WorkerState = { connected: false, status: "idle" };

const PROBE = new Request("http://serve.test/ready/workers");

function probeDeps(overrides: Partial<WorkerProbeDeps> = {}): WorkerProbeDeps {
  return {
    instanceId: "node-1",
    minWorkers: () => 1,
    workers: () => [idle],
    unready: () => Promise.resolve(undefined),
    ...overrides,
  };
}

Deno.test("assessWorkerReadiness: a serve neither remote-only nor given a minimum needs no worker", () => {
  assertEquals(
    assessWorkerReadiness([], { remoteOnly: false, minWorkers: undefined }),
    undefined,
  );
});

Deno.test("assessWorkerReadiness: a remote-only serve needs one worker when no minimum is set", () => {
  assertEquals(
    assessWorkerReadiness([], { remoteOnly: true, minWorkers: undefined }),
    { placeable: 0, required: 1, met: false },
  );
  assertEquals(
    assessWorkerReadiness([idle], { remoteOnly: true, minWorkers: undefined }),
    { placeable: 1, required: 1, met: true },
  );
});

Deno.test("assessWorkerReadiness: the minimum overrides the remote-only default", () => {
  assertEquals(
    assessWorkerReadiness([idle, busy], { remoteOnly: true, minWorkers: 3 }),
    { placeable: 2, required: 3, met: false },
  );
  assertEquals(
    assessWorkerReadiness([idle], { remoteOnly: false, minWorkers: 1 }),
    { placeable: 1, required: 1, met: true },
  );
});

Deno.test("assessWorkerReadiness: only connected idle or busy workers can take a step", () => {
  assertEquals(
    assessWorkerReadiness([idle, busy, unverified, draining, gone], {
      remoteOnly: true,
      minWorkers: undefined,
    })?.placeable,
    2,
  );
  assertEquals(
    assessWorkerReadiness([unverified, draining, gone], {
      remoteOnly: true,
      minWorkers: undefined,
    }),
    { placeable: 0, required: 1, met: false },
  );
});

Deno.test("workersComponent: healthy only when the requirement is met", () => {
  assertEquals(workersComponent({ placeable: 0, required: 2, met: false }), {
    name: "workers",
    healthy: false,
    message: "0 can take a step, 2 required",
    latencyMs: 0,
  });
  assertEquals(
    workersComponent({ placeable: 2, required: 2, met: true }).healthy,
    true,
  );
});

Deno.test("workerReadinessProbe: not served without min-workers, even on a remote-only serve", async () => {
  const res = await workerReadinessProbe(
    PROBE,
    probeDeps({ minWorkers: () => undefined, workers: () => [] }),
  );
  assertEquals(res.status, 404);
  await res.body?.cancel();
});

Deno.test("workerReadinessProbe: 200 when enough workers can take a step", async () => {
  const res = await workerReadinessProbe(PROBE, probeDeps());
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "ready", instanceId: "node-1" });
});

Deno.test("workerReadinessProbe: 503 too_few_workers below the minimum, naming no count", async () => {
  const res = await workerReadinessProbe(
    PROBE,
    probeDeps({ minWorkers: () => 2, workers: () => [idle, unverified] }),
  );
  assertEquals(res.status, 503);
  assertEquals(await res.json(), {
    status: TOO_FEW_WORKERS,
    instanceId: "node-1",
  });
});

Deno.test("workerReadinessProbe: passes /ready's refusal through before counting workers", async () => {
  let counted = false;
  const res = await workerReadinessProbe(
    PROBE,
    probeDeps({
      unready: () =>
        Promise.resolve(
          Response.json({ status: "shutting_down" }, { status: 503 }),
        ),
      workers: () => {
        counted = true;
        return [idle];
      },
    }),
  );
  assertEquals(res.status, 503);
  assertEquals(await res.json(), { status: "shutting_down" });
  assertEquals(counted, false);
});

Deno.test("workerReadinessProbe: a follower answers with its leader's 200, never its own empty pool", async () => {
  const forwarded: string[] = [];
  const res = await workerReadinessProbe(
    PROBE,
    probeDeps({
      workers: () => [],
      forwardToLeader: (req) => {
        forwarded.push(new URL(req.url).pathname);
        return Promise.resolve(
          Response.json({ status: "ready", instanceId: "leader" }),
        );
      },
    }),
  );
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "ready", instanceId: "node-1" });
  assertEquals(forwarded, ["/ready/workers"]);
});

Deno.test("workerReadinessProbe: a follower answers 503 for any leader reply but 200", async () => {
  for (
    const reply of [
      Response.json({ status: TOO_FEW_WORKERS }, { status: 503 }),
      Response.json({ code: "not_leader" }, { status: 421 }),
      new Response("Not found", { status: 404 }),
    ]
  ) {
    const res = await workerReadinessProbe(
      PROBE,
      probeDeps({ forwardToLeader: () => Promise.resolve(reply) }),
    );
    assertEquals(res.status, 503);
    assertEquals(await res.json(), {
      status: TOO_FEW_WORKERS,
      instanceId: "node-1",
    });
  }
});

Deno.test("workerReadinessProbe: a follower answers 503 when the forward fails or the leader stalls", async () => {
  const failed = await workerReadinessProbe(
    PROBE,
    probeDeps({
      forwardToLeader: () => Promise.reject(new Error("connect refused")),
    }),
  );
  assertEquals(failed.status, 503);
  await failed.body?.cancel();

  const stalled = await workerReadinessProbe(
    PROBE,
    probeDeps({
      leaderTimeoutMs: 1,
      forwardToLeader: (req) =>
        new Promise((_, reject) => {
          req.signal.addEventListener(
            "abort",
            () => reject(req.signal.reason),
            { once: true },
          );
        }),
    }),
  );
  assertEquals(stalled.status, 503);
  assertEquals((await stalled.json()).status, TOO_FEW_WORKERS);
});
