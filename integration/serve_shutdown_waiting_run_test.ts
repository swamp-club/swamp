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

import { join } from "@std/path";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import { waitFor } from "@swamp-club/swamp-testing";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { createWorkflowId } from "../src/domain/workflows/workflow_id.ts";
import type { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { RunTrackerStore } from "../src/infrastructure/persistence/run_tracker_store.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import { sweepContinuations } from "../src/serve/continuation_sweep_service.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  continueInterruptedRuns,
  type InterruptedRunTarget,
} from "../src/serve/interrupted_run_continuation.ts";
import { runShutdownDrain } from "../src/serve/shutdown_drain.ts";
import { interruptShutdownRuns } from "../src/serve/shutdown_interrupt.ts";
import {
  createServeCtx,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

const opts = { sanitizeOps: false, sanitizeResources: false };

type Serve = ConnectionContext & { activeRunRegistry: ActiveRunRegistry };

interface Fixture {
  repo: ServeRepo;
  /** how often the step the stop cuts off started */
  calls: () => number;
  finish: () => void;
  replies: Promise<Frame[]>[];
}

async function withSlowModel(
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  await withServeRepo(async (repo) => {
    const type = ModelType.create(`test/waiting-${crypto.randomUUID()}`);
    const finished = Promise.withResolvers<void>();
    let calls = 0;
    modelRegistry.register({
      type,
      version: "2026.01.01.1",
      globalArguments: z.object({}),
      resources: {},
      methods: {
        wait: {
          description: "runs until aborted or finished",
          arguments: z.object({}),
          execute: (_args, context) => {
            calls++;
            const aborted = new Promise<never>((_resolve, reject) => {
              context.signal.addEventListener("abort", () => {
                reject(new DOMException("aborted", "AbortError"));
              }, { once: true });
            });
            return Promise.race([
              aborted,
              finished.promise.then(() => ({ dataHandles: [] })),
            ]);
          },
        },
      },
    });
    try {
      await repo.repoContext.definitionRepo.save(
        type,
        Definition.create({ name: "slow", type: type.normalized }),
      );
      const replies: Promise<Frame[]>[] = [];
      await fn({
        repo,
        calls: () => calls,
        finish: () => finished.resolve(),
        replies,
      });
      await Promise.all(replies);
    } finally {
      finished.resolve();
      modelRegistry.invalidateType(type);
    }
  });
}

const GATES = {
  approval: () => StepTask.manualApproval("ok?"),
  signal: () =>
    StepTask.fromData({
      type: "wait_for_signal",
      key: "approved",
      timeout: 3600,
      schema: { type: "object" },
    }),
};

const gateJob = (kind: keyof typeof GATES) =>
  Job.create({
    name: "gate",
    steps: [Step.create({ name: "approve", task: GATES[kind]() })],
  });

const slowJob = (guard?: string) =>
  Job.create({
    name: "main",
    steps: [
      Step.create({
        name: "slow",
        guard,
        task: StepTask.model("slow", "wait"),
      }),
    ],
  });

const callJob = (child: Workflow) =>
  Job.create({
    name: "outer",
    steps: [Step.create({ name: "call", task: StepTask.workflow(child.name) })],
  });

const GUARD = "${{ false }}";

async function saved(
  { repo }: Fixture,
  name: string,
  jobs: Job[],
  autoResume = true,
): Promise<Workflow> {
  const workflow = Workflow.create({
    name: `${name}-${crypto.randomUUID().slice(0, 8)}`,
    autoResume,
    jobs,
  });
  await repo.repoContext.workflowRepo.save(workflow);
  return workflow;
}

function serveOver(
  repo: ServeRepo,
  runTracker?: ConnectionContext["runTracker"],
): Serve {
  return {
    ...createServeCtx(repo, [
      grant({
        actions: ["read", "write", "run", "approve", "signal"],
        resource: { kind: "workflow", pattern: "*" },
      }),
      grant({}),
    ], { runTracker }),
    activeRunRegistry: new ActiveRunRegistry(),
    instanceId: `serve-${crypto.randomUUID()}`,
  };
}

function send(
  serve: Serve,
  type: string,
  payload: Record<string, unknown>,
): Promise<Frame[]> {
  return sendRequest(
    serve,
    { type, id: `${type}-${crypto.randomUUID()}`, payload },
    undefined,
    { awaitRuns: false },
  );
}

async function runsOf(
  { repo }: Fixture,
  workflow: Workflow,
): Promise<WorkflowRun[]> {
  return await repo.repoContext.workflowRunRepo.findAllByWorkflowId(
    createWorkflowId(workflow.id),
  );
}

async function onlyRun(f: Fixture, workflow: Workflow): Promise<WorkflowRun> {
  const runs = await runsOf(f, workflow);
  assertEquals(runs.length, 1, `runs of ${workflow.name}`);
  return runs[0];
}

function stepOf(run: WorkflowRun, job: string, step: string): string {
  return run.getJob(job)!.getStep(step)!.status;
}

/**
 * once the slow step runs and the gate waits; the wait is read from the run the
 * engine saves, as its record shows it only when the jobs beside it have ended
 */
async function startUntilWaiting(
  f: Fixture,
  serve: Serve,
  workflow: Workflow,
  gated: Workflow = workflow,
): Promise<void> {
  const runRepo = f.repo.repoContext.workflowRunRepo;
  const save = runRepo.save;
  let live: WorkflowRun | undefined;
  runRepo.save = (workflowId, run) => {
    if (run.workflowName === gated.name) live = run;
    return save.call(runRepo, workflowId, run);
  };
  try {
    // answered only once the stop ends the run
    f.replies.push(
      send(serve, "workflow.run", { workflowIdOrName: workflow.name }),
    );
    await waitFor(
      () => f.calls() === 1 && live?.holdsOwnWait === true,
      "the slow step to run and the gate to wait",
    );
  } finally {
    runRepo.save = save;
  }
}

async function stop(f: Fixture, serve: Serve): Promise<readonly string[]> {
  const aborted = await runShutdownDrain({
    webhookService: null,
    scheduledExecution: null,
    activeRunRegistry: serve.activeRunRegistry,
    drainTimeoutMs: 0,
    abortGraceMs: 30_000,
  });
  const result = await interruptShutdownRuns(aborted, {
    repoContext: f.repo.repoContext,
    runTracker: serve.runTracker,
  });
  return result.interrupted;
}

function idle(serve: Serve): Promise<void> {
  return waitFor(
    () => serve.activeRunRegistry.size === 0,
    "every run to leave the registry",
  );
}

/** as the boot pass and then each sweep: only what was deferred is judged again */
async function judge(
  serve: Serve,
  targets?: readonly InterruptedRunTarget[],
): Promise<readonly InterruptedRunTarget[]> {
  const later: InterruptedRunTarget[] = [];
  const { deferred } = await continueInterruptedRuns(serve, "boot", {
    ...(targets ? { targets } : {}),
    onDeferredLater: (target) => later.push(target),
  });
  await idle(serve);
  return [...deferred, ...later];
}

async function sweep(serve: Serve): Promise<number> {
  return (await sweepContinuations(serve, { takeover: false })).launched;
}

const approve = (serve: Serve, workflow: Workflow, run: WorkflowRun) =>
  send(serve, "workflow.approve", {
    workflowIdOrName: workflow.name,
    stepName: "approve",
    runId: run.id,
  });

const signal = (serve: Serve, workflow: Workflow) =>
  send(serve, "workflow.signal", {
    workflow: workflow.name,
    key: "approved",
    payload: {},
  });

function refusalOf(frames: Frame[]): string {
  return frames.find((frame) => frame.type === "error")?.error?.message ?? "";
}

for (const kind of ["approval", "signal"] as const) {
  Deno.test({
    name:
      `serve shutdown: a run waiting on its ${kind} beside a cut-off guarded step waits again after the restart, and the step runs once the wait is settled`,
    ...opts,
    fn: () =>
      withSlowModel(async (f) => {
        const tracker = new RunTrackerStore(
          join(f.repo.repoDir, "tracker.db"),
        );
        try {
          const workflow = await saved(f, "waits", [
            slowJob(GUARD),
            gateJob(kind),
          ]);
          const first = serveOver(f.repo, tracker);
          await startUntilWaiting(f, first, workflow);
          const interrupted = await stop(f, first);

          const cut = await onlyRun(f, workflow);
          assertEquals(interrupted, [cut.id]);
          assertEquals(cut.status, "interrupted");
          assertEquals(stepOf(cut, "main", "slow"), "unknown");
          assertEquals(cut.holdsOwnWait, true);
          assertEquals(tracker.findById(cut.id)?.status, "interrupted");

          const second = serveOver(f.repo, tracker);
          assertEquals(await judge(second), []);
          const waiting = await onlyRun(f, workflow);
          assertEquals(waiting.status, "suspended");
          assertEquals(stepOf(waiting, "main", "slow"), "pending");
          assertEquals(tracker.findById(cut.id)?.status, "suspended");
          assertEquals(await sweep(second), 0);
          assertEquals(f.calls(), 1);

          f.finish();
          await (kind === "approval"
            ? approve(second, workflow, waiting)
            : signal(second, workflow));
          await waitFor(
            async () => (await onlyRun(f, workflow)).status === "succeeded",
            "the run to succeed",
          );
          await idle(second);
          assertEquals(f.calls(), 2);
          assertEquals(tracker.findById(cut.id)?.status, "completed");
        } finally {
          tracker.close();
        }
      }),
  });
}

Deno.test({
  name:
    "serve shutdown: with autoResume off a waiting run put back after the restart is not resumed by the sweep once it is approved",
  ...opts,
  fn: () =>
    withSlowModel(async (f) => {
      const workflow = await saved(f, "manual", [
        slowJob(GUARD),
        gateJob("approval"),
      ], false);
      const first = serveOver(f.repo);
      await startUntilWaiting(f, first, workflow);
      await stop(f, first);
      const second = serveOver(f.repo);
      await judge(second);

      await approve(second, workflow, await onlyRun(f, workflow));
      assertEquals(await sweep(second), 0);
      assertEquals((await onlyRun(f, workflow)).status, "suspended");
      assertEquals(f.calls(), 1);

      f.finish();
      await send(second, "workflow.resume", {
        workflowIdOrName: workflow.name,
        runId: (await onlyRun(f, workflow)).id,
      });
      await waitFor(
        async () => (await onlyRun(f, workflow)).status === "succeeded",
        "the resumed run to succeed",
      );
      await idle(second);
    }),
});

Deno.test({
  name:
    "serve shutdown: a signal accepted while the waiting run is interrupted is applied once the run is put back",
  ...opts,
  fn: () =>
    withSlowModel(async (f) => {
      const workflow = await saved(f, "early", [
        slowJob(GUARD),
        gateJob("signal"),
      ]);
      const first = serveOver(f.repo);
      await startUntilWaiting(f, first, workflow);
      await stop(f, first);
      f.finish();
      const second = serveOver(f.repo);
      assertEquals(refusalOf(await signal(second, workflow)), "");
      assertEquals((await onlyRun(f, workflow)).status, "interrupted");

      await judge(second);
      assertEquals(await sweep(second), 1);
      await idle(second);
      assertEquals((await onlyRun(f, workflow)).status, "succeeded");
      assertEquals(f.calls(), 2);
    }),
});

Deno.test({
  name:
    "serve shutdown: an unguarded cut-off step leaves the waiting run to an operator, and after an acknowledged recover its signal wakes it",
  ...opts,
  fn: () =>
    withSlowModel(async (f) => {
      const workflow = await saved(f, "unguarded", [
        slowJob(),
        gateJob("signal"),
      ]);
      const first = serveOver(f.repo);
      await startUntilWaiting(f, first, workflow);
      await stop(f, first);
      const second = serveOver(f.repo);
      await judge(second);
      const refused = await onlyRun(f, workflow);
      assertEquals(refused.status, "interrupted");
      assertEquals(
        refused.autoContinuation?.refused?.reason,
        "unguarded_step",
      );

      const recover = (acknowledgeUnknown: boolean) =>
        send(second, "workflow.recover", {
          workflowIdOrName: workflow.name,
          runId: refused.id,
          acknowledgeUnknown,
        });
      assertStringIncludes(
        refusalOf(await recover(false)),
        "--acknowledge-unknown",
      );
      const reply = (await recover(true)).find((frame) =>
        frame.type === "workflow.recover"
      );
      const data = reply?.payload?.data as { waits?: boolean } | undefined;
      assertEquals(data?.waits, true, JSON.stringify(reply));
      assertEquals((await onlyRun(f, workflow)).status, "suspended");

      f.finish();
      await signal(second, workflow);
      await waitFor(
        async () => (await onlyRun(f, workflow)).status === "succeeded",
        "the signalled run to succeed",
      );
      await idle(second);
      assertEquals(f.calls(), 2);
    }),
});

for (const signalled of ["while interrupted", "once it waits again"] as const) {
  Deno.test({
    name:
      `serve shutdown: a nested run waiting beside a cut-off step is kept, and its parent finishes when it is signalled ${signalled}`,
    ...opts,
    fn: () =>
      withSlowModel(async (f) => {
        const child = await saved(f, "child", [
          slowJob(GUARD),
          gateJob("signal"),
        ]);
        const parent = await saved(f, "parent", [callJob(child)]);
        const first = serveOver(f.repo);
        await startUntilWaiting(f, first, parent, child);
        const interrupted = await stop(f, first);
        const parentRun = await onlyRun(f, parent);
        const childRun = await onlyRun(f, child);
        assertEquals(interrupted, [parentRun.id, childRun.id]);
        assertEquals(parentRun.awaitsNestedRun(childRun), true);

        f.finish();
        let serve = serveOver(f.repo);
        if (signalled === "while interrupted") await signal(serve, child);
        let deferred = await judge(serve);
        assertEquals(deferred.map((t) => t.runId), [parentRun.id]);
        if (signalled === "once it waits again") {
          assertEquals((await onlyRun(f, child)).status, "suspended");
          assertEquals(await stop(f, serve), []);
          serve = serveOver(f.repo);
          deferred = await judge(serve);
          assertEquals(deferred.map((t) => t.runId), [parentRun.id]);
          await signal(serve, child);
        } else {
          await sweep(serve);
        }
        await waitFor(
          async () => (await onlyRun(f, child)).status === "succeeded",
          "the child to succeed",
        );
        await idle(serve);
        assertEquals(await judge(serve, deferred), []);
        assertEquals((await onlyRun(f, parent)).status, "succeeded");
        await onlyRun(f, child);
        assertEquals(f.calls(), 2);
      }),
  });
}

Deno.test({
  name:
    "serve shutdown: a grandchild's gate beside its parent's cut-off step holds the whole chain, which finishes once the gate is approved",
  ...opts,
  fn: () =>
    withSlowModel(async (f) => {
      const grandchild = await saved(f, "grandchild", [gateJob("approval")]);
      const child = await saved(f, "child", [
        slowJob(GUARD),
        callJob(grandchild),
      ]);
      const parent = await saved(f, "parent", [callJob(child)]);
      const first = serveOver(f.repo);
      await startUntilWaiting(f, first, parent, grandchild);
      const interrupted = await stop(f, first);
      const parentRun = await onlyRun(f, parent);
      const childRun = await onlyRun(f, child);
      assertEquals(interrupted, [parentRun.id, childRun.id]);
      const gated = await onlyRun(f, grandchild);
      assertEquals(gated.status, "suspended");

      f.finish();
      const second = serveOver(f.repo);
      let deferred = await judge(second);
      assertEquals(
        deferred.map((t) => t.runId).sort(),
        [parentRun.id, childRun.id].sort(),
      );
      await approve(second, grandchild, gated);
      await waitFor(
        async () => (await onlyRun(f, grandchild)).status === "succeeded",
        "the grandchild to succeed",
      );
      await idle(second);
      for (let pass = 0; pass < 2 && deferred.length > 0; pass++) {
        deferred = await judge(second, deferred);
      }
      assertEquals(deferred, []);
      assertEquals((await onlyRun(f, child)).status, "succeeded");
      assertEquals((await onlyRun(f, parent)).status, "succeeded");
      assertEquals(f.calls(), 2);
    }),
});

Deno.test({
  name:
    "serve shutdown: a waiting run a user cancelled first is not interrupted or continued",
  ...opts,
  fn: () =>
    withSlowModel(async (f) => {
      const workflow = await saved(f, "cancelled", [
        slowJob(GUARD),
        gateJob("approval"),
      ]);
      const first = serveOver(f.repo);
      await startUntilWaiting(f, first, workflow);
      const runId = (await onlyRun(f, workflow)).id;
      first.activeRunRegistry.cancel(runId, "cancelled by user:alice");
      assertEquals(await stop(f, first), []);

      const before = (await onlyRun(f, workflow)).status;
      const second = serveOver(f.repo);
      assertEquals(await judge(second), []);
      assertEquals((await onlyRun(f, workflow)).status, before);
      assertEquals(f.calls(), 1);
    }),
});
