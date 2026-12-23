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
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { createWorkflowRunId } from "../src/domain/workflows/workflow_id.ts";
import {
  type ContinuationClaim,
  OPERATOR_CLAIM_STALE_MS,
  serveHolder,
  suspensionKeyOf,
} from "../src/domain/workflows/continuation_claim.ts";
import {
  claimsFor,
  InMemoryContinuationClaimStore,
} from "../src/domain/workflows/continuation_claim_test_helpers.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { continueInterruptedRuns } from "../src/serve/interrupted_run_continuation.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { startProcessHost } from "./process_host.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";
import { runCli } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

const HOLDER = serveHolder("this-serve");
const TEST = { sanitizeOps: false, sanitizeResources: false };

function workflowOf(model: string, guard?: string): Workflow {
  return Workflow.create({
    name: `wf-${crypto.randomUUID().slice(0, 8)}`,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "cut-off",
            task: StepTask.modelMethod(model, "noop"),
            guard,
          }),
        ],
      }),
    ],
  });
}

/** as the boot reaper leaves a run serve was driving when it was killed */
function interruptedRun(workflow: Workflow): WorkflowRun {
  const startedAt = "2026-12-01T10:00:00.000Z";
  const run = WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: "running",
    startedAt,
    instanceId: "serve-gone",
    jobs: [{
      jobName: "main",
      status: "running",
      startedAt,
      steps: [{ stepName: "cut-off", status: "running", startedAt }],
    }],
    tags: {},
  });
  run.interrupt("server_crash");
  run.markContinuable(new Date());
  return run;
}

interface Fixture {
  repo: ServeRepo;
  ctx: ConnectionContext;
  registry: ActiveRunRegistry;
  claims: InMemoryContinuationClaimStore;
  workflow: Workflow;
  run: WorkflowRun;
  status(): Promise<string | undefined>;
}

async function withInterrupted(
  fn: (f: Fixture) => Promise<void>,
  guard?: string,
): Promise<void> {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "target");
    const workflow = workflowOf(model.name, guard);
    await repo.repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow);
    await repo.repoContext.workflowRunRepo.save(workflow.id, run);
    const claims = new InMemoryContinuationClaimStore();
    repo.repoContext.continuationClaims = claimsFor(claims, HOLDER, {
      [HOLDER]: "alive",
    });
    const registry = new ActiveRunRegistry();
    await fn({
      repo,
      ctx: createServeCtx(repo, undefined, { activeRunRegistry: registry }),
      registry,
      claims,
      workflow,
      run,
      status: async () =>
        (await repo.repoContext.workflowRunRepo.findById(
          workflow.id,
          createWorkflowRunId(run.id),
        ))?.status,
    });
  });
}

function recover(
  f: Pick<Fixture, "ctx" | "workflow" | "run">,
  payload: Record<string, unknown> = {},
): Promise<Frame[]> {
  return sendRequest(f.ctx, {
    type: "workflow.recover",
    id: crypto.randomUUID(),
    payload: {
      workflowIdOrName: f.workflow.name,
      runId: f.run.id,
      ...payload,
    },
  });
}

// deno-lint-ignore no-explicit-any
function replyData(frames: Frame[]): Record<string, any> {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const reply = frames.find((frame) => frame.type === "workflow.recover");
  // deno-lint-ignore no-explicit-any
  return (reply!.payload as any).data;
}

function refusal(frames: Frame[]): string {
  const error = errorFrame(frames)?.error;
  assertEquals(error?.code, "workflow_recover_failed", JSON.stringify(frames));
  return error!.message;
}

async function claimLeft(
  f: Fixture,
  holder: string,
  ageMs: number,
): Promise<ContinuationClaim> {
  const claim = {
    runId: f.run.id,
    suspensionKey: await suspensionKeyOf(f.run),
    generation: 1,
    holder,
    claimedAt: new Date(Date.now() - ageMs).toISOString(),
  };
  await f.claims.create(claim);
  return claim;
}

/** holds the first save of the run until let go */
function pauseNextSave(f: Fixture): { reached: () => boolean; go: () => void } {
  const repo = f.repo.repoContext.workflowRunRepo;
  const save = repo.save.bind(repo);
  let reached = false;
  const gate = Promise.withResolvers<void>();
  repo.save = async (...args: Parameters<typeof save>) => {
    if (!reached) {
      reached = true;
      await gate.promise;
    }
    return await save(...args);
  };
  return { reached: () => reached, go: () => gate.resolve() };
}

Deno.test({
  ...TEST,
  name:
    "workflow.recover: assesses without a change, refuses an unguarded step, and resets it once acknowledged",
  fn: () =>
    withInterrupted(async (f) => {
      const assessed = replyData(await recover(f, { assessOnly: true }));
      assertEquals(assessed.outcome, "assessed");
      assertEquals(assessed.assessment.canAutoRecover, false);
      assertEquals(assessed.assessment.unguardedSteps, ["cut-off"]);
      assertEquals(await f.status(), "interrupted");

      const refused = refusal(await recover(f));
      assertStringIncludes(refused, "Unguarded steps: cut-off");
      assertStringIncludes(refused, "--acknowledge-unknown");
      assertEquals(await f.status(), "interrupted");
      assertEquals(f.claims.claims, []);

      const recovered = replyData(
        await recover(f, { acknowledgeUnknown: true }),
      );
      assertEquals(recovered, {
        outcome: "recovered",
        workflowName: f.workflow.name,
        runId: f.run.id,
        resumesOnServe: false,
      });
      assertEquals(await f.status(), "suspended");
      // released, so the resume can register the run
      const release = f.registry.reserve(f.run.id);
      assert(release !== null, "the reservation outlived the request");
      release();
    }),
});

Deno.test({
  ...TEST,
  name:
    "workflow.recover: needs run on the workflow, also to assess, and changes nothing when denied",
  fn: () =>
    withInterrupted(async (f) => {
      const ctx = createServeCtx(f.repo, [
        grant({
          actions: ["read"],
          resource: { kind: "workflow", pattern: "*" },
        }),
      ], { activeRunRegistry: f.registry });
      for (
        const payload of [{ assessOnly: true }, { acknowledgeUnknown: true }]
      ) {
        const frames = await recover({ ...f, ctx }, payload);
        assertEquals(errorFrame(frames)?.error?.code, "unauthorized");
      }
      assertEquals(await f.status(), "interrupted");
    }),
});

Deno.test({
  ...TEST,
  name:
    "workflow.recover: a claim this serve took moments ago is refused, and one it left past five minutes is taken over",
  fn: () =>
    withInterrupted(async (f) => {
      const fresh = await claimLeft(f, HOLDER, 0);
      assertStringIncludes(
        refusal(await recover(f, { acknowledgeUnknown: true })),
        "retry in",
      );
      assertEquals(await f.status(), "interrupted");
      assertEquals(f.claims.claims, [fresh]);

      await f.claims.release(fresh);
      await claimLeft(f, HOLDER, OPERATOR_CLAIM_STALE_MS + 60_000);
      const recovered = replyData(
        await recover(f, { acknowledgeUnknown: true }),
      );
      assertEquals(recovered.tookOverFrom, undefined);
      assertEquals(await f.status(), "suspended");
    }),
});

Deno.test({
  ...TEST,
  name:
    "workflow.recover: a copy behind the datastore is refused, and its claim and reservation are released",
  fn: () =>
    withInterrupted(async (f) => {
      f.repo.repoContext.runRecordCurrency = () => Promise.resolve(false);
      assertStringIncludes(
        refusal(await recover(f, { acknowledgeUnknown: true })),
        "differs from the one in the datastore, so it was not recovered",
      );
      assertEquals(await f.status(), "interrupted");
      assertEquals(f.claims.claims, []);

      f.repo.repoContext.runRecordCurrency = () => Promise.resolve(true);
      replyData(await recover(f, { acknowledgeUnknown: true }));
      assertEquals(await f.status(), "suspended");
    }),
});

Deno.test({
  ...TEST,
  name:
    "workflow.recover: a run a team member drives is refused, naming the command to run in its checkout",
  fn: () =>
    withInterrupted(async (f) => {
      f.repo.repoContext.takesForwardedRunRecords = true;
      const data = f.run.toData();
      delete data.instanceId;
      await f.repo.repoContext.workflowRunRepo.save(
        f.workflow.id,
        WorkflowRun.fromData(data),
      );
      const message = refusal(await recover(f, { acknowledgeUnknown: true }));
      assertStringIncludes(
        message,
        `swamp workflow recover ${f.workflow.name} --run ${f.run.id}`,
      );
      assertStringIncludes(message, "in the checkout that started it");
      assertEquals(await f.status(), "interrupted");
    }),
});

for (
  const { verdict, guard } of [
    { verdict: "refusing", guard: undefined },
    { verdict: "continuing", guard: "${{ false }}" },
  ]
) {
  Deno.test({
    ...TEST,
    name:
      `workflow.recover: an automatic pass ${verdict} the run while it is being recovered leaves it to the operator`,
    fn: () =>
      withInterrupted(async (f) => {
        const paused = pauseNextSave(f);
        const recovering = recover(f, { acknowledgeUnknown: true });
        await waitFor(paused.reached, "the recover reached its save");

        const pass = await continueInterruptedRuns(f.ctx, "sweep");
        assertEquals(pass.continued, []);
        assertEquals(pass.refused, []);
        assertEquals(pass.deferred.map((t) => t.runId), [f.run.id]);
        assertEquals(f.claims.claims.length, 1, "the operator's claim is kept");

        paused.go();
        assertEquals(replyData(await recovering).outcome, "recovered");
        assertEquals(await f.status(), "suspended");
        await continueInterruptedRuns(f.ctx, "sweep", {
          targets: pass.deferred,
        });
        assertEquals(await f.status(), "suspended");
      }, guard),
  });
}

Deno.test({
  ...TEST,
  name:
    "workflow.recover: is refused while serve records why it did not continue the run, then recovers it",
  fn: () =>
    withInterrupted(async (f) => {
      const paused = pauseNextSave(f);
      const pass = continueInterruptedRuns(f.ctx, "boot");
      await waitFor(paused.reached, "the refusal reached its save");

      assertStringIncludes(
        refusal(await recover(f, { acknowledgeUnknown: true })),
        "Serve is already working on run",
      );
      paused.go();
      assertEquals((await pass).refused.map((r) => r.reason), [
        "unguarded_step",
      ]);
      assertEquals(await f.status(), "interrupted");

      replyData(await recover(f, { acknowledgeUnknown: true }));
      assertEquals(await f.status(), "suspended");
    }),
});

type CliReply = { lines: string[] } | { error: string };

/** a CLI in a process of its own, giving up on a lock after a moment */
function runInOtherProcess(args: string[]): Promise<CliReply> {
  const reply = Promise.withResolvers<CliReply>();
  const host = startProcessHost<string[], CliReply>(
    "cli-beside-serve",
    (post) => (argv) => {
      withMockedEnv(
        { SWAMP_LOCK_TIMEOUT_MS: "200" },
        () => runCli({ args: argv }),
      ).then(
        (lines) => post({ lines }),
        (error) => post({ error: String(error) }),
      );
    },
    reply.resolve,
  );
  host.postMessage(args);
  return reply.promise.finally(() => host.terminate());
}

Deno.test({
  ...TEST,
  name:
    "workflow.recover: on a v3 datastore a run is assessed beside serve, recovered through it and resumed to the end (swamp-club#6323)",
  fn: () =>
    withV3RowRepos(
      { serveAddress: "http://127.0.0.1:9090" },
      async ({ a, serveRepo: repo }) => {
        const inRoot = <T>(fn: () => Promise<T>) =>
          runInRootUnitOfWork(a.repoContext, { flush: undefined }, fn);
        const { workflow, run } = await inRoot(async () => {
          const model = await saveModel(repo, "target");
          const workflow = workflowOf(model.name);
          await a.repoContext.workflowRepo.save(workflow);
          const run = interruptedRun(workflow);
          await a.repoContext.workflowRunRepo.save(workflow.id, run);
          return { workflow, run };
        });
        const cli = [
          "workflow",
          "recover",
          workflow.name,
          "--run",
          run.id,
          "--json",
          "--repo-dir",
          repo.repoDir,
        ];

        const assessed = await runInOtherProcess([...cli, "--assess-only"]);
        assert("lines" in assessed, JSON.stringify(assessed));
        assertEquals(
          JSON.parse(assessed.lines.join("\n")).unguardedSteps,
          ["cut-off"],
        );
        const local = await runInOtherProcess([
          ...cli,
          "--acknowledge-unknown",
        ]);
        assert("error" in local, JSON.stringify(local));
        assertStringIncludes(local.error, "add --server");

        const ctx = {
          ...createServeCtx(repo, undefined, { detached: true }),
          holdRepliesUntilCommitted: true,
        };
        const recovered = replyData(
          await recover({ ctx, workflow, run }, { acknowledgeUnknown: true }),
        );
        assertEquals(recovered.outcome, "recovered");

        const resumed = await sendRequest(
          ctx,
          {
            type: "workflow.resume",
            id: crypto.randomUUID(),
            payload: { workflowIdOrName: workflow.name, runId: run.id },
          },
          undefined,
          { awaitRuns: true },
        );
        assertEquals(errorFrame(resumed), undefined, JSON.stringify(resumed));
        const ended = await a.repoContext.workflowRunRepo.findById(
          workflow.id,
          createWorkflowRunId(run.id),
        );
        assertEquals(ended?.status, "succeeded");
      },
    ),
});
