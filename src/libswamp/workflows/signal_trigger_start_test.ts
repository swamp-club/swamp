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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  signalRefusalKind,
  workflowSignal,
  type WorkflowSignalDeps,
  type WorkflowSignalEvent,
} from "./signal.ts";
import {
  releaseSignalStart,
  type SignalRunStart,
  type SignalRunStarter,
  type SignalRunStartResult,
  startHeldSignals,
} from "./signal_trigger_start.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { InMemorySignalWaitStore } from "../../domain/workflows/signal_wait_store_test_helpers.ts";
import {
  currentSignalStart,
  endSignalStart,
  MAX_OPEN_SIGNAL_STARTS,
} from "../../domain/workflows/signal_start_claim.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");
const KEY = "pr-opened";

function triggered(
  options: { scoped?: boolean; waits?: boolean } = {},
): Workflow {
  const scoped = options.scoped ?? true;
  return Workflow.create({
    name: "on-pr",
    inputs: {
      ...(scoped ? { required: ["pr"] } : {}),
      properties: {
        ...(scoped ? { pr: { type: "string" } } : {}),
        title: { type: "string" },
      },
    },
    trigger: {
      signal: {
        key: KEY,
        ...(scoped ? { scope: "pr" } : {}),
        inputs: { title: "${{ signal.payload.title }}" },
      },
    },
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({ name: "build", task: StepTask.model("m", "run") }),
        ...(options.waits === false ? [] : [Step.create({
          name: "next",
          task: StepTask.waitForSignal(
            60,
            { type: "object" },
            KEY,
            undefined,
            scoped ? "pr" : undefined,
          ),
        })]),
      ],
    })],
  });
}

interface Harness {
  workflow: Workflow;
  waits: InMemorySignalWaitStore;
  started: SignalRunStart[];
  deps: WorkflowSignalDeps;
  refuse: { message?: string; denied?: true };
}

function harness(
  workflow: Workflow,
  options: { startRun?: false } = {},
): Harness {
  const waits = new InMemorySignalWaitStore();
  const started: SignalRunStart[] = [];
  const refuse: { message?: string; denied?: true } = {};
  const startRun: SignalRunStarter = (request) => {
    if (refuse.message !== undefined) {
      return Promise.resolve<SignalRunStartResult>({
        kind: "refused",
        message: refuse.message,
        ...(refuse.denied ? { denied: true as const } : {}),
      });
    }
    started.push(request);
    return Promise.resolve<SignalRunStartResult>({ kind: "started" });
  };
  return {
    workflow,
    waits,
    started,
    refuse,
    deps: {
      now: () => NOW,
      findWorkflow: (idOrName) =>
        Promise.resolve(
          idOrName === workflow.name || idOrName === workflow.id
            ? workflow
            : null,
        ),
      signalWaits: { supported: true, store: waits },
      runRepo: {
        findById: () => Promise.resolve(null),
        findGlobalByStatus: () => Promise.resolve([]),
        findAllGlobal: () => Promise.resolve([]),
      } as unknown as WorkflowSignalDeps["runRepo"],
      ...(options.startRun === false ? {} : { startRun }),
    },
  };
}

async function signal(
  h: Harness,
  input: {
    scope?: string;
    payload?: unknown;
    idempotencyKey?: string;
    submittedBy?: string;
    holdEarly?: boolean;
  } = {},
): Promise<WorkflowSignalEvent> {
  const events = await collect<WorkflowSignalEvent>(
    workflowSignal(createLibSwampContext(), h.deps, {
      workflow: h.workflow.name,
      key: KEY,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      payload: input.payload ?? { title: "Add a thing" },
      submittedBy: input.submittedBy ?? "user:alice",
      ...(input.idempotencyKey !== undefined
        ? { idempotencyKey: input.idempotencyKey }
        : {}),
      ...(input.holdEarly !== undefined ? { holdEarly: input.holdEarly } : {}),
    }),
  );
  return events.at(-1)!;
}

function refusal(event: WorkflowSignalEvent): string | undefined {
  assert(event.kind === "error", `expected a refusal, got ${event.kind}`);
  return signalRefusalKind(event.error);
}

Deno.test("workflowSignal: a trigger key with no run for the item starts one with the mapped inputs and the scope input", async () => {
  const h = harness(triggered());
  const event = await signal(h, { scope: "PR-7" });
  assert(event.kind === "started", `got ${event.kind}`);
  assertEquals(event.data.workflowName, "on-pr");
  assertEquals(event.data.scope, "PR-7");
  assertEquals(h.started.length, 1);
  assertEquals(h.started[0].inputs, { title: "Add a thing", pr: "PR-7" });
  assertEquals(h.started[0].start.runId, event.data.runId);
  assertEquals(h.started[0].start.submittedBy, "user:alice");
});

Deno.test("workflowSignal: a second signal for a busy item is held for its run and starts nothing", async () => {
  const h = harness(triggered());
  const first = await signal(h, { scope: "PR-7" });
  assert(first.kind === "started");
  const second = await signal(h, { scope: "PR-7" });
  assertEquals(second.kind, "pending");
  assertEquals(h.started.length, 1);
});

Deno.test("workflowSignal: another scope of the trigger key is another item and starts its own run", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals((await signal(h, { scope: "PR-8" })).kind, "started");
  assertEquals(h.started.length, 2);
});

Deno.test("workflowSignal: the same idempotency key from the same sender answers the run it started, marked duplicate", async () => {
  const h = harness(triggered());
  const first = await signal(h, { scope: "PR-7", idempotencyKey: "d-1" });
  assert(first.kind === "started");
  const again = await signal(h, { scope: "PR-7", idempotencyKey: "d-1" });
  assert(again.kind === "started", `got ${again.kind}`);
  assertEquals(again.data.duplicate, true);
  assertEquals(again.data.runId, first.data.runId);
  assertEquals(h.started.length, 1);
});

Deno.test("workflowSignal: a payload the mapping cannot read is refused invalid_payload before any run or record exists", async () => {
  const h = harness(triggered());
  const event = await signal(h, { scope: "PR-7", payload: { other: 1 } });
  assertEquals(refusal(event), "invalid_payload");
  assertEquals(h.started.length, 0);
  assertEquals(h.waits.signalStartRecords.size, 0);
});

Deno.test("workflowSignal: a payload that is not an object is refused invalid_payload", async () => {
  const h = harness(triggered());
  assertEquals(
    refusal(await signal(h, { scope: "PR-7", payload: "text" })),
    "invalid_payload",
  );
  assertEquals(h.started.length, 0);
});

Deno.test("workflowSignal: a run the server will not start is refused busy, and the item is free again", async () => {
  const h = harness(triggered());
  h.refuse.message = "too many runs";
  assertEquals(refusal(await signal(h, { scope: "PR-7" })), "busy");
  h.refuse.message = undefined;
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
});

Deno.test("workflowSignal: without startRun, as from the local command, a trigger key starts nothing", async () => {
  const h = harness(triggered(), { startRun: false });
  const event = await signal(h, { scope: "PR-7" });
  assert(event.kind !== "started", "the local command never starts a run");
  assertEquals(h.waits.signalStartRecords.size, 0);
});

Deno.test("workflowSignal: a busy item refuses no_open_wait for a caller that cannot read a held answer", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals(
    refusal(await signal(h, { scope: "PR-7", holdEarly: false })),
    "no_open_wait",
  );
});

Deno.test("workflowSignal: an unscoped trigger holds the whole workflow as one item", async () => {
  const h = harness(triggered({ scoped: false }));
  assertEquals((await signal(h)).kind, "started");
  assertEquals((await signal(h)).kind, "pending");
  assertEquals(h.started.length, 1);
});

Deno.test("releaseSignalStart: a signal held for a run that ended without taking it starts the item's next run, once", async () => {
  const h = harness(triggered());
  const first = await signal(h, { scope: "PR-7" });
  assert(first.kind === "started");
  assertEquals(
    (await signal(h, { scope: "PR-7", payload: { title: "Second" } })).kind,
    "pending",
  );
  const deps = {
    store: h.waits,
    findWorkflowById: (id: string) =>
      Promise.resolve(id === h.workflow.id ? h.workflow : null),
    startRun: h.deps.startRun!,
    now: () => NOW,
  };
  await releaseSignalStart(deps, h.started[0].start);
  assertEquals(h.started.length, 2);
  assertEquals(h.started[1].inputs, { title: "Second", pr: "PR-7" });
  assertEquals(h.started[1].start.fromHold !== undefined, true);

  await releaseSignalStart(deps, h.started[0].start);
  assertEquals(await startHeldSignals(deps, h.started[0].start), 0);
  assertEquals(h.started.length, 2);
  const current = await currentSignalStart(h.waits, h.started[1].start);
  assert(current.kind === "held");
  assertEquals(current.start.runId, h.started[1].start.runId);
});

Deno.test("releaseSignalStart: a held signal whose next run is refused stays held for the sweep", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "pending");
  const deps = {
    store: h.waits,
    findWorkflowById: () => Promise.resolve(h.workflow),
    startRun: h.deps.startRun!,
    now: () => NOW,
  };
  h.refuse.message = "draining";
  await releaseSignalStart(deps, h.started[0].start);
  assertEquals(h.started.length, 1);
  h.refuse.message = undefined;
  assertEquals(await startHeldSignals(deps, h.started[0].start), 1);
  assertEquals(h.started.length, 2);
});

Deno.test("workflowSignal: a retry with the same idempotency key after a busy refusal starts the run", async () => {
  const h = harness(triggered());
  h.refuse.message = "too many runs";
  assertEquals(
    refusal(await signal(h, { scope: "PR-7", idempotencyKey: "r-1" })),
    "busy",
  );
  h.refuse.message = undefined;
  const retry = await signal(h, { scope: "PR-7", idempotencyKey: "r-1" });
  assert(retry.kind === "started", `got ${retry.kind}`);
  assertEquals(retry.data.duplicate, undefined);
  assertEquals(h.started.length, 1);
});

Deno.test("workflowSignal: a start an operator's grant refuses is start_denied, not busy", async () => {
  const h = harness(triggered());
  const deps: WorkflowSignalDeps = {
    ...h.deps,
    startRun: () =>
      Promise.resolve({ kind: "refused", message: "denied.", denied: true }),
  };
  const events = await collect<WorkflowSignalEvent>(
    workflowSignal(createLibSwampContext(), deps, {
      workflow: h.workflow.name,
      key: KEY,
      scope: "PR-7",
      payload: { title: "x" },
      submittedBy: "user:alice",
    }),
  );
  assertEquals(refusal(events.at(-1)!), "start_denied");
});

Deno.test("workflowSignal: a signal held for a busy run that a step waits on must also map onto the inputs, since it starts the next run if not taken", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  const held = await signal(h, {
    scope: "PR-7",
    payload: { verdict: "ship", title: "Ship it" },
  });
  assertEquals(held.kind, "pending");

  const unmappable = await signal(h, {
    scope: "PR-7",
    payload: { verdict: "ok" },
    idempotencyKey: "d-2",
  });
  assertEquals(refusal(unmappable), "invalid_payload");
  assert(unmappable.kind === "error");
  assertStringIncludes(
    unmappable.error.message,
    "starts the item's next run if that run does not take it",
  );
  assertEquals((await h.waits.listPendingAddresses()).length, 1);
});

Deno.test("workflowSignal: with no wait step on the key, a signal held for a busy run must map onto the inputs", async () => {
  const h = harness(triggered({ waits: false }));
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals(
    refusal(await signal(h, { scope: "PR-7", payload: { other: 1 } })),
    "invalid_payload",
  );
});

Deno.test("workflowSignal: past the open starts of a workflow a new item is refused busy", async () => {
  const h = harness(triggered());
  const count = h.waits.countOpenSignalStarts.bind(h.waits);
  h.waits.countOpenSignalStarts = () => Promise.resolve(MAX_OPEN_SIGNAL_STARTS);
  assertEquals(refusal(await signal(h, { scope: "PR-9" })), "busy");
  assertEquals(h.started.length, 0);
  h.waits.countOpenSignalStarts = count;
  assertEquals((await signal(h, { scope: "PR-9" })).kind, "started");
});

Deno.test("releaseSignalStart: a held signal whose next run an operator's grant refuses is dropped, not retried", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "pending");
  const dropped: string[] = [];
  const deps = {
    store: h.waits,
    findWorkflowById: () => Promise.resolve(h.workflow),
    startRun: h.deps.startRun!,
    now: () => NOW,
    onDropped: (_hold: unknown, workflowName: string, why: string) =>
      dropped.push(`${workflowName}:${why}`),
  };
  h.refuse.message = "denied.";
  h.refuse.denied = true;
  await releaseSignalStart(deps, h.started[0].start);
  assertEquals(dropped, ["on-pr:start_denied"]);
  h.refuse.message = undefined;
  h.refuse.denied = undefined;
  assertEquals(await startHeldSignals(deps, h.started[0].start), 0);
  assertEquals(h.started.length, 1);
  assertEquals(
    (await currentSignalStart(h.waits, h.started[0].start)).kind,
    "free",
  );
});

Deno.test("workflowSignal: a free item starts the signal held for its ended run before a newer one, which is held for that run", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals(
    (await signal(h, { scope: "PR-7", payload: { title: "Older" } })).kind,
    "pending",
  );
  // the run ended where nothing looked for signals held for it
  await endSignalStart(h.waits, h.started[0].start, NOW);

  const newer = await signal(h, {
    scope: "PR-7",
    payload: { title: "Newer" },
  });
  assertEquals(newer.kind, "pending");
  assertEquals(h.started.length, 2);
  assertEquals(h.started[1].inputs, { title: "Older", pr: "PR-7" });
  const current = await currentSignalStart(h.waits, h.started[1].start);
  assert(current.kind === "held");
  assertEquals(current.start.runId, h.started[1].start.runId);
});

Deno.test("workflowSignal: a signal held for a busy run says so, and a second is refused without a time to retry at", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  const held = await signal(h, { scope: "PR-7" });
  assert(held.kind === "pending");
  assertEquals(held.data.heldForRun, true);
  const second = await signal(h, { scope: "PR-7", payload: { title: "Two" } });
  assertEquals(refusal(second), "already_pending");
  assert(second.kind === "error");
  assert(second.error.message.includes("until the run for it ends"));
  assertEquals(
    (second.error.details as Record<string, unknown>).heldUntil,
    undefined,
  );
});

Deno.test("startHeldSignals: a release that loses the race to one later refused leaves the hold for the next release", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "pending");
  let open!: () => void;
  const gate = new Promise<void>((resolve) => open = resolve);
  let calls = 0;
  const startRun: SignalRunStarter = async (request) => {
    calls++;
    if (calls === 1) {
      await gate;
      return { kind: "refused", message: "at capacity" };
    }
    return await h.deps.startRun!(request);
  };
  const deps = {
    store: h.waits,
    findWorkflowById: () => Promise.resolve(h.workflow),
    startRun,
    now: () => NOW,
  };
  await endSignalStart(h.waits, h.started[0].start, NOW);
  const winner = startHeldSignals(deps, h.started[0].start);
  await waitFor(() => calls === 1, "the first release to reach startRun");
  assertEquals(await startHeldSignals(deps, h.started[0].start), 0);
  open();
  assertEquals(await winner, 0);

  assertEquals(await startHeldSignals(deps, h.started[0].start), 1);
  assertEquals(h.started.length, 2);
});

Deno.test("workflowSignal: a copy sent at once whose idempotency lookup missed the start is answered duplicate, not held to start a second run", async () => {
  const h = harness(triggered({ waits: false }));
  const first = await signal(h, { scope: "PR-7", idempotencyKey: "d-1" });
  assert(first.kind === "started");
  // the copy's lookup ran before the first one's claim was written
  const real = h.waits.highestSignalStartRecord.bind(h.waits);
  let stale = true;
  h.waits.highestSignalStartRecord = (at) => {
    if (!stale) return real(at);
    stale = false;
    return Promise.resolve({ kind: "none" });
  };
  const copy = await signal(h, { scope: "PR-7", idempotencyKey: "d-1" });
  assert(copy.kind === "started", `got ${copy.kind}`);
  assertEquals(copy.data.duplicate, true);
  assertEquals(copy.data.runId, first.data.runId);
  assertEquals(h.started.length, 1);
  assertEquals(await h.waits.listPendingAddresses(), []);
});

Deno.test("workflowSignal: while a signal held for an ended run cannot start its run, a newer signal is refused busy rather than starting past it", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals(
    (await signal(h, { scope: "PR-7", payload: { title: "Older" } })).kind,
    "pending",
  );
  await endSignalStart(h.waits, h.started[0].start, NOW);

  h.refuse.message = "at capacity";
  const newer = await signal(h, { scope: "PR-7", payload: { title: "Newer" } });
  assertEquals(refusal(newer), "busy");
  assertEquals(h.started.length, 1);

  h.refuse.message = undefined;
  const later = await signal(h, { scope: "PR-7", payload: { title: "Later" } });
  assertEquals(later.kind, "pending");
  assertEquals(h.started.length, 2);
  assertEquals(h.started[1].inputs, { title: "Older", pr: "PR-7" });
});

Deno.test("workflowSignal: a held signal dropped while a newer signal is delivered is reported for the audit", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  assertEquals(
    (await signal(h, {
      scope: "PR-7",
      payload: { title: "Older" },
      submittedBy: "user:bob",
    })).kind,
    "pending",
  );
  await endSignalStart(h.waits, h.started[0].start, NOW);
  const dropped: string[] = [];
  h.deps.onHeldSignalDropped = (hold, workflowName, why) =>
    dropped.push(`${workflowName}:${hold.submittedBy}:${why}`);
  h.refuse.message = "denied.";
  h.refuse.denied = true;

  assertEquals(refusal(await signal(h, { scope: "PR-7" })), "start_denied");
  assertEquals(dropped, ["on-pr:user:bob:start_denied"]);
});

Deno.test("workflowSignal: a store error while starting an older held signal refuses the new one busy", async () => {
  const h = harness(triggered());
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
  await endSignalStart(h.waits, h.started[0].start, NOW);
  const list = h.waits.listPendingAddresses.bind(h.waits);
  h.waits.listPendingAddresses = () =>
    Promise.reject(new Error("bucket unreachable"));

  assertEquals(refusal(await signal(h, { scope: "PR-7" })), "busy");
  assertEquals(h.started.length, 1);
  h.waits.listPendingAddresses = list;
  assertEquals((await signal(h, { scope: "PR-7" })).kind, "started");
});
