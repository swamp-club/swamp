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

import { raiseSignalStartFloor } from "../../domain/workflows/signal_start_floor.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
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
  releaseUnrecordedStart,
  restartLostStart,
  type SignalRunStart,
  type SignalRunStarter,
  type SignalRunStartResult,
  startHeldSignals,
} from "./signal_trigger_start.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import {
  acceptedOutcomeFor,
  InMemorySignalWaitStore,
} from "../../domain/workflows/signal_wait_store_test_helpers.ts";
import { scopedWaitKey } from "../../domain/workflows/wait_scope.ts";
import { claimWaitKey } from "../../domain/workflows/wait_key_claim.ts";
import {
  claimSignalStart,
  currentSignalStart,
  endSignalStart,
  MAX_OPEN_SIGNAL_STARTS,
  type SignalStart,
} from "../../domain/workflows/signal_start_claim.ts";
import type { SignalWaitStore } from "../../domain/workflows/signal_wait_store.ts";
import type { SignalStartPayload } from "../../domain/workflows/signal_start_payload.ts";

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
  const real = h.waits.listSignalStartGenerations.bind(h.waits);
  let stale = true;
  h.waits.listSignalStartGenerations = (at) => {
    if (!stale) return real(at);
    stale = false;
    return Promise.resolve([]);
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

const OWNER = { instanceId: "here", pid: 1 };

/** a run lost before it was recorded, whose item the sweep has released */
async function lostStart(
  h: Harness,
  overrides: Partial<SignalStartPayload["start"]> = {},
): Promise<SignalStartPayload> {
  h.deps.startOwner = OWNER;
  await signal(h, {
    scope: "PR-1",
    payload: { title: "one" },
    idempotencyKey: "k-1",
  });
  const { start } = h.started[0];
  const kept = await h.waits.findSignalStartPayload(start);
  assert(kept.kind === "found");
  const lost: SignalStartPayload = {
    start: { ...kept.record.start, ...overrides },
    payload: kept.record.payload,
    lost: true,
  };
  await h.waits.saveSignalStartPayload(lost);
  await endSignalStart(h.waits, start, NOW, { notStarted: true });
  return lost;
}

function restartDeps(h: Harness, told: string[], workflow = h.workflow) {
  return {
    store: h.waits,
    findWorkflowById: () => Promise.resolve(workflow),
    startRun: h.deps.startRun!,
    now: () => NOW,
    owner: OWNER,
    onRestarted: () => told.push("restarted"),
    onStartDropped: (_start: unknown, why: string) => told.push(why),
  };
}

Deno.test("workflowSignal: the payload of a run it starts is kept with its owner, and removed when the server refuses the run", async () => {
  const h = harness(triggered());
  h.deps.startOwner = OWNER;
  await signal(h, { scope: "PR-1", payload: { title: "one" } });
  const kept = await h.waits.findSignalStartPayload(h.started[0].start);
  assert(kept.kind === "found");
  assertEquals(kept.record.payload, { title: "one" });
  assertEquals(kept.record.start.owner, OWNER);

  const refused = harness(triggered());
  refused.deps.startOwner = OWNER;
  refused.refuse.message = "full.";
  await signal(refused, { scope: "PR-1", payload: { title: "one" } });
  assertEquals(await refused.waits.listSignalStartPayloads(), []);
});

Deno.test("workflowSignal: a run starts even when its payload cannot be kept", async () => {
  const h = harness(triggered());
  h.deps.startOwner = OWNER;
  h.waits.saveSignalStartPayload = () => Promise.reject(new Error("full"));
  await signal(h, { scope: "PR-1", payload: { title: "one" } });
  assertEquals(h.started.length, 1);
});

Deno.test("restartLostStart: starts the run once, and leaves it alone while a run holds the item", async () => {
  const h = harness(triggered());
  const told: string[] = [];
  const lost = await lostStart(h);
  assertEquals(
    await restartLostStart({ ...restartDeps(h, told), owner: undefined }, lost),
    "left",
  );
  assertEquals(await restartLostStart(restartDeps(h, told), lost), "restarted");
  assertEquals(h.started.length, 2);
  assertEquals(h.started[1].start.runId, lost.start.runId);
  assertEquals(await restartLostStart(restartDeps(h, told), lost), "busy");
  assertEquals(h.started.length, 2);
  assertEquals(told, ["restarted"]);
  assertEquals((await h.waits.listSignalStartPayloads()).length, 1);
});

Deno.test("restartLostStart: a signal sent again under its idempotency key already started a run, so the lost one is dropped", async () => {
  const h = harness(triggered());
  const told: string[] = [];
  const lost = await lostStart(h);
  await signal(h, {
    scope: "PR-1",
    payload: { title: "one" },
    idempotencyKey: "k-1",
  });
  assertEquals(h.started.length, 2);
  await endSignalStart(h.waits, h.started[1].start, NOW);
  assertEquals(await restartLostStart(restartDeps(h, told), lost), "dropped");
  assertEquals(h.started.length, 2);
  assertEquals(
    (await h.waits.findSignalStartPayload(lost.start)).kind,
    "absent",
  );
});

Deno.test("restartLostStart: a run that cannot be started again is dropped with its reason, and one the server has no room for waits", async () => {
  const cases = [
    { why: "restart_limit", start: { restarts: 3 }, outcome: "dropped" },
    {
      why: "trigger_removed",
      start: { workflowName: "x" },
      outcome: "dropped",
    },
    { why: "invalid_payload", payload: {}, outcome: "dropped" },
    { why: "start_denied", denied: true as const, outcome: "dropped" },
    { why: undefined, denied: undefined, refuse: true, outcome: "left" },
  ];
  for (const each of cases) {
    const h = harness(triggered());
    const told: string[] = [];
    const lost = await lostStart(h, each.start);
    if (each.payload) lost.payload = each.payload;
    if (each.denied || each.refuse) h.refuse.message = "no.";
    if (each.denied) h.refuse.denied = true;
    const outcome = await restartLostStart(restartDeps(h, told), lost);
    const label = JSON.stringify(each);
    assertEquals(outcome, each.outcome, label);
    assertEquals(told, each.why ? [each.why] : [], label);
    assertEquals(h.started.length, 1, label);
    const kept = await h.waits.findSignalStartPayload(lost.start);
    assertEquals(
      kept.kind,
      each.outcome === "left" ? "found" : "absent",
      label,
    );
    if (kept.kind === "found") {
      assertEquals(kept.record.lost, true);
      assertEquals(kept.record.start.restarts, undefined);
    }
    const current = await currentSignalStart(h.waits, {
      workflowId: h.workflow.id,
      key: KEY,
      scope: "PR-1",
    });
    assertEquals(current.kind, "free", label);
  }
});

Deno.test("restartLostStart: a run another serve started again and saw end, while this one prepared to, is not started twice", async () => {
  const h = harness(triggered());
  const told: string[] = [];
  const lost = await lostStart(h);
  const other = { ...restartDeps(h, told), owner: { instanceId: "b", pid: 2 } };
  const outcome = await restartLostStart({
    ...restartDeps(h, told),
    findWorkflowById: async () => {
      assertEquals(await restartLostStart(other, lost), "restarted");
      await endSignalStart(h.waits, h.started[1].start, NOW);
      return h.workflow;
    },
  }, lost);
  assertEquals(outcome, "dropped");
  assertEquals(h.started.length, 2);
  assertEquals(told, ["restarted"]);
  assertEquals(await h.waits.listSignalStartPayloads(), []);
  assertEquals(
    (await currentSignalStart(h.waits, {
      workflowId: h.workflow.id,
      key: KEY,
      scope: "PR-1",
    })).kind,
    "free",
  );
});

Deno.test("restartLostStart: a run settled once its item is held is not started, and a check that fails frees the item and keeps the payload", async () => {
  for (const fails of [false, true]) {
    const h = harness(triggered());
    const lost = await lostStart(h);
    let asked = 0;
    const restarting = restartLostStart({
      ...restartDeps(h, []),
      isSettled: () =>
        ++asked === 1
          ? Promise.resolve(false)
          : fails
          ? Promise.reject(new Error("unreadable"))
          : Promise.resolve(true),
    }, lost);
    if (fails) await assertRejects(() => restarting, Error, "unreadable");
    else assertEquals(await restarting, "dropped");
    assertEquals(h.started.length, 1);
    const kept = await h.waits.findSignalStartPayload(lost.start);
    assertEquals(kept.kind, fails ? "found" : "absent");
    assertEquals(
      (await currentSignalStart(h.waits, {
        workflowId: h.workflow.id,
        key: KEY,
        scope: "PR-1",
      })).kind,
      "free",
    );
  }
});

const PR_1 = { scope: "PR-1", payload: { title: "one" } };

async function payloadKept(
  h: Harness,
  start: SignalStartPayload["start"],
): Promise<boolean> {
  return (await h.waits.findSignalStartPayload(start)).kind === "found";
}

Deno.test("releaseUnrecordedStart: frees the item as not started, and marks the payload lost only when the run may start again", async () => {
  for (const restart of [true, false]) {
    const h = harness(triggered());
    h.deps.startOwner = OWNER;
    await signal(h, PR_1);
    const { start } = h.started[0];
    assertEquals(
      await releaseUnrecordedStart(h.waits, start, NOW, { restart }),
      restart ? "kept" : "freed",
    );
    const kept = await h.waits.findSignalStartPayload(start);
    assertEquals(kept.kind === "found" && kept.record.lost, restart);
    const end = await h.waits.findSignalStartRecord({
      ...scopedWaitKey(start),
      generation: start.generation + 1,
    });
    assert(end.kind === "found" && end.record.kind === "end");
    assertEquals(end.record.notStarted, true);
  }
});

Deno.test("releaseUnrecordedStart: with no payload kept the item is freed, and an item that cannot be read is not", async () => {
  const h = harness(triggered());
  await signal(h, PR_1);
  const { start } = h.started[0];
  const find = h.waits.findSignalStartRecord.bind(h.waits);
  h.waits.findSignalStartRecord = () => Promise.resolve({ kind: "unreadable" });
  assertEquals(
    await releaseUnrecordedStart(h.waits, start, NOW, { restart: true }),
    "unreadable",
  );
  h.waits.findSignalStartRecord = find;
  assertEquals(
    await releaseUnrecordedStart(h.waits, start, NOW, { restart: true }),
    "freed",
  );
});

Deno.test("releaseUnrecordedStart: only a caller that did not claim the start looks whether it held the item", async () => {
  for (const claimant of [true, false]) {
    const h = harness(triggered());
    await signal(h, PR_1);
    const { start } = h.started[0];
    await raiseSignalStartFloor(h.waits, start.workflowId, 8);
    assertEquals(
      await releaseUnrecordedStart(h.waits, start, NOW, {
        restart: false,
        ...(claimant ? {} : { mayRemove: () => Promise.resolve(true) }),
      }),
      "freed",
    );
    assertEquals(h.waits.signalStartRecords.size, claimant ? 2 : 0);
  }
});

Deno.test("workflowSignal: a signal accepted again under its key replaces its lost run, whether it starts a run or is held", async () => {
  for (const held of [false, true]) {
    const h = harness(triggered());
    const lost = await lostStart(h);
    if (held) {
      await signal(h, { scope: "PR-1", payload: { title: "other" } });
      assertEquals(await payloadKept(h, lost.start), true);
    }
    const retry = await signal(h, { ...PR_1, idempotencyKey: "k-1" });
    assertEquals(retry.kind, held ? "pending" : "started");
    assertEquals(await payloadKept(h, lost.start), false);
  }
});

Deno.test("workflowSignal: a refused retry, or another sender's signal under the same key, leaves the lost run to be started again", async () => {
  const h = harness(triggered());
  const lost = await lostStart(h);
  h.refuse.message = "full.";
  assertEquals(
    refusal(await signal(h, { ...PR_1, idempotencyKey: "k-1" })),
    "busy",
  );
  assertEquals(await payloadKept(h, lost.start), true);
  h.refuse.message = undefined;
  await signal(h, { ...PR_1, idempotencyKey: "k-1", submittedBy: "user:bob" });
  assertEquals(await payloadKept(h, lost.start), true);
});

Deno.test("restartLostStart: a lost run whose signal was sent again and is held, or was taken by a wait, is dropped", async () => {
  const sent = { idempotencyKey: "k-1", submittedBy: "user:alice" };
  for (const taken of [false, true]) {
    const h = harness(triggered());
    const lost = await lostStart(h);
    if (taken) {
      const claimed = await claimWaitKey(h.waits, {
        workflowId: h.workflow.id,
        key: KEY,
        scope: "PR-1",
        waitId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        jobName: "main",
        stepName: "next",
        deadline: new Date(NOW.getTime() + 60_000).toISOString(),
      }, NOW);
      assert(claimed.kind === "acquired", claimed.kind);
      const { waitId, runId } = claimed.claim;
      const outcome = acceptedOutcomeFor(
        { id: waitId, deadline: new Date(NOW.getTime() + 60_000) },
        {},
        { at: NOW, runId },
      );
      await h.waits.settle({
        ...outcome,
        workflowId: h.workflow.id,
        receipt: { ...outcome.receipt, ...sent },
      });
    } else {
      await signal(h, { scope: "PR-1", payload: { title: "other" } });
      await signal(h, { ...PR_1, idempotencyKey: "k-1" });
      await endSignalStart(h.waits, h.started[1].start, NOW);
      // as if serve stopped between holding the retry and dropping the payload
      await h.waits.saveSignalStartPayload(lost);
    }
    const before = h.started.length;
    assertEquals(await restartLostStart(restartDeps(h, []), lost), "dropped");
    assertEquals(h.started.length, before);
    assertEquals(await payloadKept(h, lost.start), false);
  }
});

Deno.test("workflowSignal: a retry whose own run is lost at once drops the earlier lost run and keeps its own to start again", async () => {
  const h = harness(triggered());
  const lost = await lostStart(h);
  h.deps.startRun = async (request) => {
    await releaseUnrecordedStart(h.waits, request.start, NOW, {
      restart: true,
    });
    h.started.push(request);
    return { kind: "started" };
  };
  assertEquals(
    (await signal(h, { ...PR_1, idempotencyKey: "k-1" })).kind,
    "started",
  );
  assertEquals(await payloadKept(h, lost.start), false);
  assertEquals(await payloadKept(h, h.started[1].start), true);
});

Deno.test("workflowSignal: a retry answered as a duplicate of the run being started again leaves that run its payload", async () => {
  const h = harness(triggered());
  const lost = await lostStart(h);
  const claimed = await claimSignalStart(h.waits, {
    ...lost.start,
    restarts: 1,
  }, NOW);
  assert(claimed.kind === "acquired", claimed.kind);
  const retry = await signal(h, { ...PR_1, idempotencyKey: "k-1" });
  assert(retry.kind === "started" && retry.data.duplicate === true);
  assertEquals(await payloadKept(h, lost.start), true);
});

/** runs `meanwhile` once, just before the store's next call of `name` */
function justBefore(
  waits: InMemorySignalWaitStore,
  name: keyof InMemorySignalWaitStore,
  meanwhile: () => Promise<unknown>,
): SignalWaitStore {
  let pending = true;
  return new Proxy(waits, {
    get: (target, member) => {
      const found = Reflect.get(target, member);
      if (typeof found !== "function") return found;
      return async (...args: unknown[]) => {
        if (member === name && pending) {
          pending = false;
          await meanwhile();
        }
        return await found.apply(target, args);
      };
    },
  });
}

const elsewhere = { instanceId: "b", pid: 2 };
const releaseLost = (h: Harness, store: SignalWaitStore = h.waits) =>
  releaseUnrecordedStart(store, startOf(h), NOW, {
    restart: true,
    mayRemove: () => Promise.resolve(false),
  });
const startOf = (h: Harness) => {
  const [bytes] = h.waits.signalStartRecords.values();
  return JSON.parse(new TextDecoder().decode(bytes)) as SignalStart;
};

Deno.test("restartLostStart: a payload whose run another serve started again meanwhile stays until that run is saved", async () => {
  const h = harness(triggered());
  const told: string[] = [];
  const lost = await lostStart(h);
  // this serve saw the item free, and stalls before it looks at the starts
  let reads = 0;
  const other = { ...restartDeps(h, told), owner: elsewhere };
  const store = new Proxy(h.waits, {
    get: (target, member) => {
      const found = Reflect.get(target, member);
      if (typeof found !== "function") return found;
      return async (...args: unknown[]) => {
        if (member === "listSignalStartGenerations" && ++reads === 2) {
          assertEquals(await restartLostStart(other, lost), "restarted");
        }
        return await found.apply(target, args);
      };
    },
  });
  assertEquals(
    await restartLostStart({ ...restartDeps(h, told), store }, lost),
    "busy",
  );
  const kept = await h.waits.findSignalStartPayload(lost.start);
  assert(kept.kind === "found" && kept.record.lost);
  assertEquals(told, ["restarted"]);
});

Deno.test("restartLostStart: a run is given up on only under a claim that still stands, and is then never started again while its signal can be sent again", async () => {
  for (const takenOver of [true, false]) {
    const h = harness(triggered());
    const told: string[] = [];
    const lost = await lostStart(h);
    const deps = restartDeps(h, told);
    // a stale view: here the trigger is gone, on the serve that takes over not
    const stale = { ...deps, findWorkflowById: () => Promise.resolve(null) };
    const other = { ...deps, owner: elsewhere };
    // the claim is the first record written, giving up the next
    let writes = 0;
    const create = h.waits.createSignalStartRecord.bind(h.waits);
    const store = new Proxy(h.waits, {
      get: (target, member) => {
        if (member === "createSignalStartRecord") {
          return async (record: SignalStart) => {
            if (++writes === 2 && takenOver) {
              await endSignalStart(
                h.waits,
                { ...record, kind: "start", generation: record.generation - 1 },
                NOW,
                { notStarted: true },
              );
              assertEquals(await restartLostStart(other, lost), "restarted");
            }
            return await create(record);
          };
        }
        const found = Reflect.get(target, member);
        return typeof found === "function" ? found.bind(target) : found;
      },
    });
    assertEquals(
      await restartLostStart({ ...stale, store }, lost),
      takenOver ? "busy" : "dropped",
    );
    assertEquals(told, takenOver ? ["restarted"] : ["trigger_removed"]);
    assertEquals(
      (await h.waits.listSignalStartPayloads()).length,
      takenOver ? 1 : 0,
    );
    if (takenOver) continue;
    // a payload written back late starts nothing
    await h.waits.saveSignalStartPayload(lost);
    assertEquals(await restartLostStart(other, lost), "dropped");
    assertEquals(await h.waits.listSignalStartPayloads(), []);
    const again = await signal(h, {
      scope: "PR-1",
      payload: { title: "one" },
      idempotencyKey: "k-1",
    });
    assertEquals(again.kind, "started");
  }
});

Deno.test("workflowSignal: a serve whose claim was released before it kept the payload starts nothing, says so and leaves no payload", async () => {
  const h = harness(triggered());
  h.deps.startOwner = OWNER;
  const store = justBefore(
    h.waits,
    "saveSignalStartPayload",
    async () => assertEquals(await releaseLost(h), "freed"),
  );
  h.deps.signalWaits = { supported: true, store };
  assertEquals(refusal(await signal(h, { scope: "PR-1" })), "busy");
  assertEquals(h.started, []);
  assertEquals(await h.waits.listSignalStartPayloads(), []);
});

Deno.test("workflowSignal: a payload kept while its claim is being released is restarted by the releasing serve, and the sender is told its run id", async () => {
  const h = harness(triggered());
  h.deps.startOwner = OWNER;
  // the releasing serve finds no payload, stalls, and the claimant keeps it
  const read = Promise.withResolvers<void>();
  const kept = Promise.withResolvers<void>();
  let released: Promise<string> | undefined;
  const accepting = justBefore(h.waits, "saveSignalStartPayload", async () => {
    released = releaseLost(
      h,
      justBefore(h.waits, "createSignalStartRecord", async () => {
        read.resolve();
        await kept.promise;
      }),
    );
    await read.promise;
  });
  const save = accepting.saveSignalStartPayload;
  h.deps.signalWaits = {
    supported: true,
    store: new Proxy(accepting, {
      get: (target, member) =>
        member !== "saveSignalStartPayload" ? Reflect.get(target, member) : (
          async (record: SignalStartPayload) => {
            await save(record);
            kept.resolve();
            assertEquals(await released, "kept");
          }
        ),
    }),
  };
  const answer = await signal(h, { scope: "PR-1" });
  assert(answer.kind === "started");
  assertEquals(h.started, []);
  const [at] = await h.waits.listSignalStartPayloads();
  assertEquals(at.runId, answer.data.runId);
  const lost = await h.waits.findSignalStartPayload(at);
  assert(lost.kind === "found" && lost.record.lost);
  const deps = { ...restartDeps(h, []), owner: elsewhere };
  assertEquals(await restartLostStart(deps, lost.record), "restarted");
  assertEquals(h.started.map(({ start }) => start.runId), [at.runId]);
});

Deno.test("workflowSignal: a claim that cannot be read after its payload is kept is never answered as started by another serve", async () => {
  const h = harness(triggered());
  h.deps.startOwner = OWNER;
  let kept = false;
  let failing = false;
  const store = new Proxy(h.waits, {
    get: (target, member) => {
      const found = Reflect.get(target, member);
      if (typeof found !== "function") return found;
      return async (...args: unknown[]) => {
        if (member === "findSignalStartRecord" && failing) {
          failing = false;
          return { kind: "unreadable" };
        }
        const answer = await found.apply(target, args);
        if (member === "saveSignalStartPayload" && !kept) kept = failing = true;
        return answer;
      };
    },
  });
  h.deps.signalWaits = { supported: true, store };
  assertEquals(refusal(await signal(h, { scope: "PR-1" })), "busy");
  assertEquals([kept, failing], [true, false]);
  assertEquals(h.started, []);
  assertEquals(await h.waits.listSignalStartPayloads(), []);
  // nothing is left behind, so the signal sent again starts its run
  assertEquals((await signal(h, { scope: "PR-1" })).kind, "started");
  assertEquals(h.started.length, 1);
});
