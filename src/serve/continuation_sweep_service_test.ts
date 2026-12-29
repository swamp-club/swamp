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

import { assert, assertEquals } from "@std/assert";
import { trace } from "@opentelemetry/api";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  ContinuationSweepService,
  decideContinuationSweepStart,
  heldSignalSweeper,
  sweepContinuations,
  sweepHeldSignals,
} from "./continuation_sweep_service.ts";
import { ActiveRunRegistry } from "./active_run_registry.ts";
import type { ConnectionContext } from "./handlers/shared.ts";
import type { MergedServeOptions } from "./serve_config.ts";
import { Workflow } from "../domain/workflows/workflow.ts";
import { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import { Job } from "../domain/workflows/job.ts";
import { Step } from "../domain/workflows/step.ts";
import { StepTask } from "../domain/workflows/step_task.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { holdEarlySignal } from "../domain/workflows/early_signal.ts";
import { PENDING_SIGNAL_LAPSE_GRACE_MS } from "../domain/workflows/pending_signal.ts";
import { InMemorySignalWaitStore } from "../domain/workflows/signal_wait_store_test_helpers.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";
import { withRootSpan, withSpan } from "../infrastructure/tracing/mod.ts";

await initializeLogging({});

function gatedWorkflow(name: string, autoResume: boolean): Workflow {
  return Workflow.create({
    name,
    autoResume,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("ok?") }),
        ],
      }),
    ],
  });
}

function gatedRun(workflow: Workflow, decided: boolean): WorkflowRun {
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const gate = job.getStep("gate")!;
  gate.start();
  gate.waitForApproval();
  run.suspend();
  if (decided) gate.succeed();
  return run;
}

function harness(
  workflows: Workflow[],
  runs: WorkflowRun[],
  options: {
    failListingOf?: string;
    listing?: (
      workflowId: string,
      signal: AbortSignal | undefined,
    ) => Promise<{ id: string }[]> | undefined;
    onFindById?: () => void;
  } = {},
): {
  ctx: ConnectionContext;
  registry: ActiveRunRegistry;
  launched: string[];
  listed: string[];
} {
  const launched: string[] = [];
  const listed: string[] = [];
  const registry = new class extends ActiveRunRegistry {
    override register(run: Parameters<ActiveRunRegistry["register"]>[0]) {
      super.register(run);
      launched.push(run.runId);
    }
  }();
  const ctx = {
    repoDir: "/nonexistent-swamp-repo",
    activeRunRegistry: registry,
    serveOptions: { autoResume: false } as MergedServeOptions,
    authConfig: { mode: "none" },
    repoContext: {
      workflowRepo: {
        findAll: () => Promise.resolve(workflows),
        findByName: (name: string) =>
          Promise.resolve(workflows.find((w) => w.name === name) ?? null),
        findById: (id: string) =>
          Promise.resolve(workflows.find((w) => w.id === id) ?? null),
      },
      workflowRunRepo: {
        findById: (_workflowId: string, runId: string) => {
          options.onFindById?.();
          return Promise.resolve(runs.find((r) => r.id === runId) ?? null);
        },
        findAllByWorkflowId: () => Promise.resolve(runs),
        findSummariesByStatus: (
          workflowId: string,
          status: string,
          signal?: AbortSignal,
        ) => {
          listed.push(workflowId);
          const replaced = options.listing?.(workflowId, signal);
          if (replaced) return replaced;
          if (workflowId === options.failListingOf) {
            return Promise.reject(new Error("index unreadable"));
          }
          return Promise.resolve(
            runs
              .filter((r) => r.workflowId === workflowId && r.status === status)
              .map((r) => ({ id: r.id })),
          );
        },
      },
    },
  } as unknown as ConnectionContext;
  return { ctx, registry, launched, listed };
}

async function settle(registry: ActiveRunRegistry, runIds: string[]) {
  for (const runId of runIds) await registry.get(runId)?.completion;
}

Deno.test("sweepContinuations: continues the settled runs whose policy allows, and counts what it looked at", async () => {
  const on = gatedWorkflow("on", true);
  const off = gatedWorkflow("off", false);
  const settled = gatedRun(on, true);
  const undecided = gatedRun(on, false);
  const policyOff = gatedRun(off, true);
  const { ctx, registry, launched } = harness([on, off], [
    settled,
    undecided,
    policyOff,
  ]);

  const result = await sweepContinuations(ctx, { takeover: true });

  assertEquals(result, { examined: 3, launched: 1 });
  assertEquals(launched, [settled.id]);
  await settle(registry, launched);
});

Deno.test("sweepContinuations: a workflow whose runs cannot be listed does not stop the pass", async () => {
  const broken = gatedWorkflow("broken", true);
  const fine = gatedWorkflow("fine", true);
  const run = gatedRun(fine, true);
  const { ctx, registry, launched } = harness(
    [broken, fine],
    [gatedRun(broken, true), run],
    { failListingOf: broken.id },
  );

  const result = await sweepContinuations(ctx, { takeover: true });

  assertEquals(result, { examined: 1, launched: 1 });
  assertEquals(launched, [run.id]);
  await settle(registry, launched);
});

Deno.test("sweepContinuations: stops between runs once the server is stopping", async () => {
  const workflow = gatedWorkflow("on", true);
  const { ctx, launched } = harness([workflow], [
    gatedRun(workflow, true),
    gatedRun(workflow, true),
  ]);

  const result = await sweepContinuations(ctx, {
    takeover: true,
    isStopping: () => true,
  });

  assertEquals(result, { examined: 0, launched: 0 });
  assertEquals(launched, []);
});

Deno.test("sweepContinuations: stops waiting for a listing once its signal aborts", async () => {
  const held = gatedWorkflow("held", true);
  const next = gatedWorkflow("next", true);
  const abort = new AbortController();
  let listingSignal: AbortSignal | undefined;
  // A listing that never settles: a rebuild queued behind another reader
  // of the run index, which does not watch the signal while it waits.
  const { ctx, launched, listed } = harness(
    [held, next],
    [gatedRun(held, true), gatedRun(next, true)],
    {
      listing: (workflowId, signal) => {
        if (workflowId !== held.id) return undefined;
        listingSignal = signal;
        return new Promise(() => {});
      },
    },
  );

  const pass = sweepContinuations(ctx, {
    takeover: true,
    signal: abort.signal,
  });
  await waitFor(() => listed.length === 1, "the listing to start");
  abort.abort();

  assertEquals(await pass, { examined: 0, launched: 0 });
  assertEquals(listingSignal, abort.signal);
  assertEquals(listed, [held.id]);
  assertEquals(launched, []);
});

Deno.test("sweepContinuations: a listing its signal aborted ends the pass rather than skipping to the next workflow", async () => {
  const aborted = gatedWorkflow("aborted", true);
  const next = gatedWorkflow("next", true);
  const abort = new AbortController();
  // The repository's own rebuild stops at its next record and rejects.
  const { ctx, launched, listed } = harness(
    [aborted, next],
    [gatedRun(aborted, true), gatedRun(next, true)],
    {
      listing: (workflowId, signal) => {
        if (workflowId !== aborted.id) return undefined;
        abort.abort(new DOMException("shutting down", "AbortError"));
        return Promise.reject(signal?.reason);
      },
    },
  );

  const result = await sweepContinuations(ctx, {
    takeover: true,
    signal: abort.signal,
  });

  assertEquals(result, { examined: 0, launched: 0 });
  assertEquals(listed, [aborted.id]);
  assertEquals(launched, []);
});

function waitsCtx(
  store: InMemorySignalWaitStore | undefined,
): Pick<ConnectionContext, "repoContext"> {
  return {
    repoContext: {
      signalWaits: store
        ? { supported: true, store }
        : { supported: false, reason: "no control-plane store" },
    },
  } as unknown as Pick<ConnectionContext, "repoContext">;
}

function activeSpanId(): string | undefined {
  return trace.getActiveSpan()?.spanContext().spanId;
}

Deno.test("sweepContinuations: lists inside the caller's span, counts the workflows there, and continues runs outside it", async () => {
  const on = gatedWorkflow("on", true);
  const idle = gatedWorkflow("idle", true);
  const settled = gatedRun(on, true);
  const listedUnder: (string | undefined)[] = [];
  const continuedUnder: (string | undefined)[] = [];
  const { ctx, registry, launched } = harness([on, idle], [settled], {
    listing: () => {
      listedUnder.push(activeSpanId());
      return undefined;
    },
    onFindById: () => continuedUnder.push(activeSpanId()),
  });

  await withCapturedSpans(async (spans) => {
    const result = await withRootSpan(
      "test.sweep",
      {},
      () => sweepContinuations(ctx, { takeover: true }),
    );
    assertEquals(result, { examined: 1, launched: 1 });
    const sweep = findSpan(spans, "test.sweep");
    assertEquals(
      sweep.attributes["swamp.serve.continuation_sweep.workflows"],
      2,
    );
    const sweepId = sweep.spanContext().spanId;
    assertEquals(listedUnder, [sweepId, sweepId]);
    assert(continuedUnder.length > 0);
    assert(continuedUnder.every((id) => id === undefined));
  });
  assertEquals(launched, [settled.id]);
  await settle(registry, launched);
});

Deno.test("sweepHeldSignals: lapses a pending signal no wait took, once its grace has passed", async () => {
  const store = new InMemorySignalWaitStore();
  const received = new Date("2026-01-01T00:00:00.000Z");
  const arrival = await holdEarlySignal(store, {
    workflowId: "wf-kitchen",
    key: "kitchen-verdict",
    payload: {},
    submittedBy: "camera",
    acceptEarly: 10,
  }, received);
  assertEquals(arrival.kind, "pending");

  assertEquals(await sweepHeldSignals(waitsCtx(store), received), 0);
  const later = new Date(
    received.getTime() + 10_000 + PENDING_SIGNAL_LAPSE_GRACE_MS + 1,
  );
  assertEquals(await sweepHeldSignals(waitsCtx(store), later), 1);
  const head = await store.highestPendingRecord({
    scopeHash: undefined,
    workflowId: "wf-kitchen",
    key: "kitchen-verdict",
    slot: 1,
  });
  assertEquals(head.kind === "found" && head.record.kind, "lapse");
  assertEquals(store.pendingRecords.size, 1);
});

Deno.test("sweepHeldSignals: a datastore that holds no waits, and a sweep that fails, are passed over", async () => {
  assertEquals(await sweepHeldSignals(waitsCtx(undefined)), 0);
  const failing = new class extends InMemorySignalWaitStore {
    override listPendingAddresses(): Promise<never> {
      return Promise.reject(new Error("listing failed"));
    }
  }();
  assertEquals(await sweepHeldSignals(waitsCtx(failing)), 0);
});

Deno.test("heldSignalSweeper: sweeps on the first call, then only once the interval has passed", async () => {
  let sweeps = 0;
  const store = new class extends InMemorySignalWaitStore {
    override listPendingAddresses() {
      sweeps++;
      return super.listPendingAddresses();
    }
  }();
  const ctx = waitsCtx(store);
  const boot = new Date("2026-01-01T00:00:00.000Z");
  const at = (ms: number) => new Date(boot.getTime() + ms);
  const sweep = heldSignalSweeper(600_000);

  await sweep(ctx, boot);
  assertEquals(sweeps, 1);
  await sweep(ctx, at(30_000));
  await sweep(ctx, at(599_999));
  assertEquals(sweeps, 1);
  await sweep(ctx, at(600_000));
  assertEquals(sweeps, 2);
  await sweep(ctx, at(1_199_999));
  assertEquals(sweeps, 2);
  await sweep(ctx, at(1_200_000));
  assertEquals(sweeps, 3);
  await heldSignalSweeper(600_000)(ctx, at(1_200_001));
  assertEquals(sweeps, 4);
});

Deno.test("heldSignalSweeper: a clock set back sweeps, and the interval runs from that sweep", async () => {
  let sweeps = 0;
  const store = new class extends InMemorySignalWaitStore {
    override listPendingAddresses() {
      sweeps++;
      return super.listPendingAddresses();
    }
  }();
  const ctx = waitsCtx(store);
  const boot = new Date("2026-01-01T12:00:00.000Z");
  const at = (ms: number) => new Date(boot.getTime() + ms);
  const sweep = heldSignalSweeper(600_000);

  await sweep(ctx, boot);
  // Six hours earlier: without this the next sweep would be six hours away.
  await sweep(ctx, at(-21_600_000));
  assertEquals(sweeps, 2);
  await sweep(ctx, at(-21_600_000 + 599_999));
  assertEquals(sweeps, 2);
  await sweep(ctx, at(-21_600_000 + 600_000));
  assertEquals(sweeps, 3);
});

Deno.test("heldSignalSweeper: a sweep that fails is not retried before the interval has passed", async () => {
  let attempts = 0;
  const failing = new class extends InMemorySignalWaitStore {
    override listPendingAddresses(): Promise<never> {
      attempts++;
      return Promise.reject(new Error("listing failed"));
    }
  }();
  const ctx = waitsCtx(failing);
  const boot = new Date("2026-01-01T00:00:00.000Z");
  const sweep = heldSignalSweeper(600_000);

  assertEquals(await sweep(ctx, boot), 0);
  assertEquals(await sweep(ctx, new Date(boot.getTime() + 30_000)), 0);
  assertEquals(attempts, 1);
  assertEquals(await sweep(ctx, new Date(boot.getTime() + 600_000)), 0);
  assertEquals(attempts, 2);
});

Deno.test("ContinuationSweepService: the first pass is the boot pass, and later ones are not", async () => {
  const passes: boolean[] = [];
  const service = new ContinuationSweepService({
    intervalMs: 3_600_000,
    sweep: ({ boot }) => {
      passes.push(boot);
      return Promise.resolve({ examined: 0, launched: 0 });
    },
  });
  try {
    service.start();
    await service.runOnce();
    await service.runOnce();
    assertEquals(passes, [true, false]);
  } finally {
    await service.dispose();
  }
});

Deno.test("ContinuationSweepService: each pass is a root span with its outcome, and the sweep's work nests under it", async () => {
  let pass = 0;
  const service = new ContinuationSweepService({
    intervalMs: 3_600_000,
    sweep: async () => {
      pass++;
      await withSpan(`test.work.${pass}`, {}, () => Promise.resolve());
      return { examined: pass + 1, launched: pass };
    },
  });
  try {
    await withCapturedSpans(async (spans) => {
      await withSpan("swamp.cli", {}, async () => {
        await service.runOnce();
        await service.runOnce();
      });
      const sweeps = spans.filter((s) =>
        s.name === "swamp.serve.continuation_sweep"
      );
      assertEquals(sweeps.length, 2);
      for (const [i, sweep] of sweeps.entries()) {
        assertEquals(sweep.parentSpanId, undefined);
        assertEquals(
          sweep.attributes["swamp.serve.continuation_sweep.boot"],
          i === 0,
        );
        assertEquals(
          sweep.attributes["swamp.serve.continuation_sweep.examined"],
          i + 2,
        );
        assertEquals(
          sweep.attributes["swamp.serve.continuation_sweep.launched"],
          i + 1,
        );
        assert(isChildOf(findSpan(spans, `test.work.${i + 1}`), sweep));
      }
    });
  } finally {
    await service.dispose();
  }
});

Deno.test("ContinuationSweepService: a boot-pass-only sweep schedules no later pass", async () => {
  const counting = (bootPassOnly: boolean) => {
    const state = { passes: 0 };
    const service = new ContinuationSweepService({
      intervalMs: 1,
      bootPassOnly,
      sweep: () => {
        state.passes++;
        return Promise.resolve({ examined: 0, launched: 0 });
      },
    });
    return { state, service };
  };
  const once = counting(true);
  const repeating = counting(false);
  try {
    once.service.start();
    await waitFor(() => once.state.passes === 1, "the boot pass");
    // Started second with the same interval: by the time it has run three
    // passes, a second pass of the first sweep would have been due.
    repeating.service.start();
    await waitFor(() => repeating.state.passes >= 3, "the repeating sweep");
    assertEquals(once.state.passes, 1);
  } finally {
    await once.service.dispose();
    await repeating.service.dispose();
  }
});

Deno.test("ContinuationSweepService: a pass that fails is survived, and the next one still runs", async () => {
  let calls = 0;
  const service = new ContinuationSweepService({
    intervalMs: 3_600_000,
    sweep: () => {
      calls++;
      return calls === 1
        ? Promise.reject(new Error("store unreachable"))
        : Promise.resolve({ examined: 0, launched: 0 });
    },
  });
  try {
    service.start();
    await service.runOnce();
    await service.runOnce();
    assertEquals(calls, 2);
  } finally {
    await service.dispose();
  }
});

Deno.test("ContinuationSweepService: dispose waits for the pass in flight and tells it to stop", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sawStopping = false;
  let sawAborted = false;
  const service = new ContinuationSweepService({
    intervalMs: 3_600_000,
    sweep: async ({ isStopping, signal }) => {
      await gate;
      sawStopping = isStopping();
      sawAborted = signal.aborted;
      return { examined: 0, launched: 0 };
    },
  });
  const pass = service.runOnce();
  const disposed = service.dispose();
  release();
  await disposed;
  await pass;
  assertEquals(sawStopping, true);
  assertEquals(sawAborted, true);

  service.start();
});

Deno.test("ContinuationSweepService: start does not wait for the boot pass, and dispose does", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finished = false;
  const service = new ContinuationSweepService({
    intervalMs: 3_600_000,
    sweep: async () => {
      await held;
      finished = true;
      return { examined: 0, launched: 0 };
    },
  });

  service.start();
  assertEquals(finished, false);
  const disposed = service.dispose();
  release();
  await disposed;
  assertEquals(finished, true);
});

Deno.test("ContinuationSweepService: dispose does not wait for the boot pass's listing of suspended runs", async () => {
  const workflow = gatedWorkflow("on", true);
  // the boot pass's listing never settles on its own, as a run index rebuild
  // queued behind a request's rebuild does not
  const { ctx, listed } = harness([workflow], [gatedRun(workflow, true)], {
    listing: () => new Promise(() => {}),
  });
  const service = new ContinuationSweepService({
    intervalMs: 3_600_000,
    sweep: ({ isStopping, signal }) =>
      sweepContinuations(ctx, { takeover: true, isStopping, signal }),
  });

  service.start();
  await waitFor(() => listed.length === 1, "the boot pass's listing");
  await service.dispose();
});

Deno.test("decideContinuationSweepStart: a synced datastore needs claims every instance reads, and current run records", () => {
  const filesystem = {
    intervalMs: 30_000,
    syncedDatastore: false,
    sharedClaims: false,
    runRecordsCurrentAtBoot: true,
  };
  const synced = { ...filesystem, syncedDatastore: true, sharedClaims: true };

  assertEquals(decideContinuationSweepStart(filesystem), "start");
  assertEquals(decideContinuationSweepStart(synced), "start");
  assertEquals(
    decideContinuationSweepStart({ ...synced, intervalMs: 0 }),
    "disabled",
  );
  assertEquals(
    decideContinuationSweepStart({ ...synced, sharedClaims: false }),
    "no_shared_claims",
  );
  assertEquals(
    decideContinuationSweepStart({ ...synced, runRecordsCurrentAtBoot: false }),
    "records_not_current",
  );
});

Deno.test("ContinuationSweepService: rearm makes a lowered interval take effect without waiting out the timer already set", async () => {
  let intervalMs = 3_600_000;
  let passes = 0;
  const service = new ContinuationSweepService({
    get intervalMs() {
      return intervalMs;
    },
    sweep: () => {
      passes++;
      return Promise.resolve({ examined: 0, launched: 0 });
    },
  });
  try {
    service.start();
    await waitFor(() => passes === 1, "the boot pass");
    // the boot pass schedules the next one once it settles
    await service.runOnce();
    intervalMs = 10;
    service.rearm();
    await waitFor(() => passes >= 4, "passes at the new interval");
  } finally {
    await service.dispose();
  }
});

Deno.test("ContinuationSweepService: one started by a reload does not treat its first pass as the boot pass", async () => {
  const passes: boolean[] = [];
  const service = new ContinuationSweepService({
    intervalMs: 3_600_000,
    afterBoot: true,
    sweep: ({ boot }) => {
      passes.push(boot);
      return Promise.resolve({ examined: 0, launched: 0 });
    },
  });
  try {
    service.start();
    await service.runOnce();
    await service.runOnce();
    assertEquals(passes, [false, false]);
  } finally {
    await service.dispose();
  }
});
