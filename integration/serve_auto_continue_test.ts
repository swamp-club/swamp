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
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import type { WorkflowRunEvent } from "../src/libswamp/workflows/run.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../src/domain/workflows/workflow_id.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { executeWorkflowWithLocks } from "../src/serve/deps.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import { continueInterruptedRuns } from "../src/serve/interrupted_run_continuation.ts";
import { ContinuedScheduledRuns } from "../src/serve/continued_scheduled_runs.ts";
import { continueSettledRun } from "../src/serve/resume_launcher.ts";
import { MAX_CONSECUTIVE_AUTO_CONTINUATIONS } from "../src/domain/workflows/auto_continuation.ts";
import {
  claimsFor,
  InMemoryContinuationClaimStore,
} from "../src/domain/workflows/continuation_claim_test_helpers.ts";
import {
  CancelIntentRecorder,
  localHolder,
  OPERATOR_CLAIM_STALE_MS,
  serveHolder,
  suspensionKeyOf,
} from "../src/domain/workflows/continuation_claim.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import type { MergedServeOptions } from "../src/serve/serve_config.ts";
import type { ServeAuthConfig } from "../src/domain/access/serve_auth_config.ts";
import type { AuditEmitter } from "../src/domain/serve_audit/audit_emitter.ts";

import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { captureLogs } from "./remote_secrets_baseline_harness.ts";

await initializeLogging({});

const modeNone: ServeAuthConfig = {
  mode: "none",
  admins: [],
  allowedCollectives: [],
  allowedUsers: [],
  oauthProvider: "",
  groupsField: "",
  restrictedModelTypes: [],
  restrictedCommands: [],
  approveRequiresExplicitGrant: false,
  signalRequiresExplicitGrant: false,
  tagRequiresExplicitGrant: false,
  stepsRequireExplicitGrant: false,
};

type Cut = "boundary" | "mid-step";

interface Shape {
  name: string;
  guard?: string;
  autoContinue?: boolean;
}

function shellStep(
  name: string,
  counter: string,
  guard?: string,
  after?: string,
): Step {
  return Step.create({
    name,
    guard,
    task: StepTask.directExecution(
      "command/shell",
      `${name}-shell`,
      "execute",
      { run: `echo ${name} >> ${counter}` },
    ),
    dependsOn: after === undefined
      ? []
      : [{ step: after, condition: TriggerCondition.succeeded() }],
  });
}

function twoStepWorkflow(shape: Shape, counter: string): Workflow {
  const first = shellStep("first", counter);
  const second = shellStep("second", counter, shape.guard, "first");
  return Workflow.create({
    name: shape.name,
    autoContinue: shape.autoContinue,
    jobs: [Job.create({ name: "main", steps: [first, second] })],
  });
}

async function withRepo(fn: (repoDir: string) => Promise<void>): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-auto-continue-" });
  try {
    await Deno.writeTextFile(
      join(repoDir, ".swamp.yaml"),
      "swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\n",
    );
    await fn(repoDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

interface Serve {
  ctx: ConnectionContext;
  registry: ActiveRunRegistry;
  audit: Array<{ action: string; detail?: string }>;
}

async function serveOver(
  repoDir: string,
  holder: string,
  claims?: InMemoryContinuationClaimStore,
): Promise<Serve> {
  const { repoDir: resolved, repoContext, datastoreConfig } =
    await requireInitializedRepoUnlocked({ repoDir, outputMode: "log" });
  if (claims) {
    repoContext.continuationClaims = claimsFor(claims, holder);
  }
  const registry = new ActiveRunRegistry();
  const audit: Serve["audit"] = [];
  const ctx = {
    repoDir: resolved,
    repoContext,
    datastoreConfig,
    authConfig: modeNone,
    activeRunRegistry: registry,
    instanceId: holder,
    serveOptions: { autoResume: false } as MergedServeOptions,
    auditEmitter: {
      emit: (event: { action: string; detail?: string }) => {
        audit.push({ action: event.action, detail: event.detail });
      },
    } as unknown as AuditEmitter,
  } as ConnectionContext;
  return { ctx, registry, audit };
}

/**
 * runs the workflow to the end, then rewrites the record as a serve that died
 * at `cut` would have left it, stamped as serve stamps its own interruptions
 */
async function interruptedRun(
  repoDir: string,
  workflow: Workflow,
  cut: Cut,
  options: {
    stamp?: boolean;
    triggerSource?: string;
    delegation?: string;
  } = {},
): Promise<string> {
  await new YamlWorkflowRepository(repoDir).save(workflow);
  const { repoDir: resolved, repoContext, datastoreConfig, syncService } =
    await requireInitializedRepoUnlocked({ repoDir, outputMode: "log" });
  let runId: string | undefined;
  await executeWorkflowWithLocks(
    resolved,
    repoContext,
    datastoreConfig,
    { workflowIdOrName: workflow.name, inputs: {} },
    new AbortController().signal,
    (event: WorkflowRunEvent) => {
      if (event.kind === "started") runId = event.runId;
    },
    syncService,
    undefined,
    { syncGate: undefined },
  );
  if (!runId) throw new Error("no run id observed");
  const repo = repoContext.workflowRunRepo;
  const workflowId = createWorkflowId(workflow.id);
  const finished = await repo.findById(workflowId, createWorkflowRunId(runId));
  const data = finished!.toData();
  data.status = "running";
  data.completedAt = undefined;
  data.instanceId = "serve-gone";
  if (options.triggerSource) data.triggerSource = options.triggerSource;
  if (options.delegation) {
    data.triggeringPrincipal = {
      kind: "user",
      id: "pat",
      tokenBinding: {
        name: `delegation:${options.delegation}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        principalId: "user:pat",
      },
      membership: { localGroups: [], idpGroups: [], collectives: [] },
    };
  }
  const job = data.jobs[0];
  job.status = "running";
  job.completedAt = undefined;
  const second = job.steps.find((s) => s.stepName === "second")!;
  second.status = cut === "mid-step" ? "running" : "pending";
  second.completedAt = undefined;
  if (cut === "boundary") second.startedAt = undefined;
  const run = WorkflowRun.fromData(data);
  run.interrupt("server_crash");
  if (options.stamp !== false) run.markContinuable(new Date());
  await repo.save(workflowId, run);
  return runId;
}

async function storedRun(serve: Serve, workflow: Workflow, runId: string) {
  return await serve.ctx.repoContext.workflowRunRepo.findById(
    createWorkflowId(workflow.id),
    createWorkflowRunId(runId),
  );
}

async function ranSteps(counter: string): Promise<string[]> {
  try {
    // a Windows shell step's echo writes a BOM and CRLF
    return (await Deno.readTextFile(counter)).replace(/^\uFEFF/, "").split(
      /\r?\n/,
    ).filter(Boolean);
  } catch {
    return [];
  }
}

async function finished(serve: Serve, runId: string): Promise<void> {
  await waitFor(
    () => serve.registry.get(runId) === undefined,
    "continued run deregistered",
  );
}

const TEST = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...TEST,
  name:
    "auto-continue: a run stopped at a step boundary continues under the same id without re-running finished steps",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "boundary" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(result.continued, [runId]);
      await finished(serve, runId);

      const run = await storedRun(serve, workflow, runId);
      assertEquals(run?.status, "succeeded");
      assertEquals(await ranSteps(counter), ["second"]);
      assertEquals(run?.autoContinuation?.count, 1);
      assertEquals(run?.autoContinuation?.interruptReason, "server_crash");
      assertEquals(serve.audit.map((a) => a.action), [
        "workflow.auto_continue",
      ]);
      assertStringIncludes(serve.audit[0].detail ?? "", "cause=boot");
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a guarded step cut off is continued, and its guard decides whether it runs again",
  fn: () =>
    withRepo(async (repoDir) => {
      for (
        const [guard, expected] of [
          ["${{ true }}", "skipped"],
          ["${{ false }}", "succeeded"],
        ] as const
      ) {
        const counter = join(repoDir, `ran-${expected}.txt`);
        const workflow = twoStepWorkflow(
          { name: `guarded-${expected}`, guard },
          counter,
        );
        const runId = await interruptedRun(repoDir, workflow, "mid-step");
        await Deno.writeTextFile(counter, "");
        const serve = await serveOver(repoDir, serveHolder("a"));

        const result = await continueInterruptedRuns(serve.ctx, "boot");
        assertEquals(result.continued, [runId]);
        await finished(serve, runId);

        const run = await storedRun(serve, workflow, runId);
        assertEquals(run?.status, "succeeded");
        assertEquals(run?.getJob("main")?.getStep("second")?.status, expected);
        assertEquals(
          await ranSteps(counter),
          expected === "succeeded" ? ["second"] : [],
        );
      }
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: an unguarded step cut off stays interrupted, and the run, log and audit name it once",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "unguarded" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "mid-step");
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));

      const first = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(first.continued, []);
      assertEquals(first.refused.map((r) => [r.runId, r.reason]), [
        [runId, "unguarded_step"],
      ]);
      assertStringIncludes(first.refused[0].message, "second");
      const again = await continueInterruptedRuns(serve.ctx, "reconciliation");
      assertEquals(again.refused, []);

      const run = await storedRun(serve, workflow, runId);
      assertEquals(run?.status, "interrupted");
      assertEquals(run?.autoContinuation?.refused?.reason, "unguarded_step");
      assertEquals(run?.autoContinuation?.refused?.steps, ["second"]);
      assertEquals(await ranSteps(counter), []);
      assertEquals(serve.audit.map((a) => a.action), [
        "workflow.auto_continue_refused",
      ]);
      assertStringIncludes(serve.audit[0].detail ?? "", "step=second");
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: an opted-out workflow and a changed definition are refused",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const optedOut = twoStepWorkflow(
        { name: "opted-out", autoContinue: false },
        counter,
      );
      const optedOutRun = await interruptedRun(repoDir, optedOut, "boundary");
      const changed = twoStepWorkflow({ name: "changed" }, counter);
      const changedRun = await interruptedRun(repoDir, changed, "boundary");
      const edited = Workflow.fromData({
        ...changed.toData(),
        jobs: [{
          ...changed.toData().jobs[0],
          steps: [
            ...changed.toData().jobs[0].steps,
            shellStep("third", counter).toData(),
          ],
        }],
      });
      await new YamlWorkflowRepository(repoDir).save(edited);
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(result.continued, []);
      const reasons = Object.fromEntries(
        result.refused.map((r) => [r.runId, r.reason]),
      );
      assertEquals(reasons[optedOutRun], "opted_out");
      assertEquals(reasons[changedRun], "definition_changed");
      assertEquals(await ranSteps(counter), []);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a run serve never stamped, or one not started through serve, is left alone",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "unstamped" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary", {
        stamp: false,
      });
      const serve = await serveOver(repoDir, serveHolder("a"));

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(result, { continued: [], refused: [], deferred: [] });
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "interrupted",
      );
      assertEquals(serve.audit, []);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a scheduled run is continued like an API run and handed to the scheduler until it ends",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "nightly" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary", {
        triggerSource: "schedule",
      });
      const serve = await serveOver(repoDir, serveHolder("a"));
      let ended = 0;
      const held = new ContinuedScheduledRuns(() => ended++);
      serve.ctx.continuedScheduledRuns = held;

      await continueInterruptedRuns(serve.ctx, "boot");
      assert(held.holds([workflow.id]), "the scheduler is not held off");
      await finished(serve, runId);
      await waitFor(() => ended === 1, "the continued run released");
      assertEquals(held.holds([workflow.id]), false);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "succeeded",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: two serve processes finding the same interrupted run continue it exactly once",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "raced" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      await Deno.writeTextFile(counter, "");
      const claims = new InMemoryContinuationClaimStore();
      const a = await serveOver(repoDir, serveHolder("a"), claims);
      const b = await serveOver(repoDir, serveHolder("b"), claims);
      // a filesystem datastore keeps no heartbeats, so each reads the other dead
      a.ctx.repoContext.continuationClaims = claimsFor(
        claims,
        serveHolder("a"),
        { [serveHolder("b")]: "dead" },
      );
      b.ctx.repoContext.continuationClaims = claimsFor(
        claims,
        serveHolder("b"),
        { [serveHolder("a")]: "dead" },
      );

      const [ra, rb] = await Promise.all([
        continueInterruptedRuns(a.ctx, "boot"),
        continueInterruptedRuns(b.ctx, "lead"),
      ]);
      assertEquals(ra.continued.length + rb.continued.length, 1);
      await finished(a, runId);
      await finished(b, runId);

      assertEquals(await ranSteps(counter), ["second"]);
      const run = await storedRun(a, workflow, runId);
      assertEquals(run?.status, "succeeded");
      assertEquals(run?.autoContinuation?.count, 1);
      const continuedAudits = [...a.audit, ...b.audit].filter((e) =>
        e.action === "workflow.auto_continue"
      );
      assertEquals(continuedAudits.length, 1);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a run serve recovered and died before resuming is finished by the continuation sweep",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "half-done" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary", {
        triggerSource: "schedule",
      });
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));
      const held = new ContinuedScheduledRuns(() => {});
      serve.ctx.continuedScheduledRuns = held;
      const repo = serve.ctx.repoContext.workflowRunRepo;
      const run = (await storedRun(serve, workflow, runId))!;
      run.resetUnknownStepsForRecovery({
        holder: serveHolder("gone"),
        at: new Date(),
      });
      await repo.save(createWorkflowId(workflow.id), run);

      const launched = await continueSettledRun(
        serve.ctx,
        { workflowId: workflow.id, runId },
        { kind: "sweep", principalId: null, takeover: true },
      );
      assert(launched, "the sweep left the run suspended");
      // a scheduled run the sweep finishes holds off its workflow's fires too
      assert(held.holds([workflow.id]), "the scheduler is not held off");
      await finished(serve, runId);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "succeeded",
      );
      assertEquals(await ranSteps(counter), ["second"]);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a run cut off at the same step every time is refused once the cap is reached",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow(
        { name: "crash-loop", guard: "${{ false }}" },
        counter,
      );
      const runId = await interruptedRun(repoDir, workflow, "mid-step");
      const serve = await serveOver(repoDir, serveHolder("a"));
      const repo = serve.ctx.repoContext.workflowRunRepo;
      const run = (await storedRun(serve, workflow, runId))!;
      for (let i = 0; i < MAX_CONSECUTIVE_AUTO_CONTINUATIONS; i++) {
        run.resetUnknownStepsForRecovery({
          holder: serveHolder("a"),
          at: new Date(),
        });
        run.resumeFromSuspended({ pid: 1, instanceId: "serve-gone" });
        run.getJob("main")!.start();
        run.getJob("main")!.getStep("second")!.start();
        run.interrupt("server_crash");
        run.markContinuable(new Date());
      }
      await repo.save(createWorkflowId(workflow.id), run);

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(result.continued, []);
      assertEquals(result.refused[0]?.reason, "continued_too_often");
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "interrupted",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a refusal is not written over a copy the datastore has moved past",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "operator-first" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "mid-step");
      const serve = await serveOver(repoDir, serveHolder("a"));
      // an operator's recover landed in the datastore after this copy was read
      serve.ctx.repoContext.runRecordCurrency = () => Promise.resolve(false);

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      // judged again once the copy catches up
      assertEquals(result, {
        continued: [],
        refused: [],
        deferred: [{ workflowId: workflow.id, runId }],
      });
      const run = await storedRun(serve, workflow, runId);
      assertEquals(run?.autoContinuation, undefined);
      assertEquals(serve.audit, []);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a continuation recover refuses before its own claim leaves no claim behind",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "edited-mid-launch" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      // the definition changes after the verdict and the launch resolved it
      const edited = Workflow.fromData({
        ...workflow.toData(),
        jobs: [{
          ...workflow.toData().jobs[0],
          steps: [
            ...workflow.toData().jobs[0].steps,
            shellStep("third", counter).toData(),
          ],
        }],
      });
      const repo = serve.ctx.repoContext.workflowRepo;
      const findById = repo.findById.bind(repo);
      let lookups = 0;
      repo.findById = (id) =>
        ++lookups <= 2 ? findById(id) : Promise.resolve(edited);
      const findByName = repo.findByName.bind(repo);
      repo.findByName = (name) =>
        lookups >= 2 ? Promise.resolve(null) : findByName(name);

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(result.continued, [runId]);
      await finished(serve, runId);
      await waitFor(
        () =>
          serve.audit.some((a) => a.action === "workflow.auto_continue_failed"),
        "the failed continuation audited",
      );

      assertEquals(claims.claims, []);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "interrupted",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: the claim on the interrupted record is released once the continuation ends, and a stale pass after it does nothing",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "released" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      await Deno.writeTextFile(counter, "");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      const repo = serve.ctx.repoContext.workflowRunRepo;
      const stale = await repo.findGlobalByStatus("interrupted");
      const interruptedKey = await suspensionKeyOf(stale[0].run);

      const won = await continueInterruptedRuns(serve.ctx, "lead");
      assertEquals(won.continued, [runId]);
      await finished(serve, runId);
      await waitFor(
        () => !claims.claims.some((c) => c.suspensionKey === interruptedKey),
        "the interrupted record's claim released",
      );
      // a pass that read the interrupted copy before the lead won
      repo.findGlobalByStatus = () => Promise.resolve(stale);
      const lost = await continueInterruptedRuns(serve.ctx, "reconciliation");
      assertEquals(lost.continued, []);
      assertEquals(await ranSteps(counter), ["second"]);
      assertEquals(
        serve.audit.filter((a) => a.action === "workflow.auto_continue_failed"),
        [],
      );
    }),
});

async function operatorClaimLeft(
  serve: Serve,
  claims: InMemoryContinuationClaimStore,
  workflow: Workflow,
  runId: string,
  ageMs: number,
): Promise<void> {
  const holder = localHolder();
  await claimsFor(claims, holder).store.create({
    runId,
    suspensionKey: await suspensionKeyOf(
      (await storedRun(serve, workflow, runId))!,
    ),
    generation: 1,
    holder,
    claimedAt: new Date(Date.now() - ageMs).toISOString(),
  });
}

Deno.test({
  ...TEST,
  name:
    "auto-continue: an operator's recover that may still be running holds the run off without a warning",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "recover-in-flight" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      await operatorClaimLeft(serve, claims, workflow, runId, 0);

      const logs = await captureLogs(async () => {
        const result = await continueInterruptedRuns(serve.ctx, "boot");
        assertEquals(result.continued, []);
        assertEquals(result.deferred.map((t) => t.runId), [runId]);
      });

      assertEquals(
        logs.filter((l) => l.level === "warning" && l.text.includes(runId)),
        [],
      );
      assertEquals(claims.claims.length, 1);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "interrupted",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a claim an operator's failed recover left past five minutes leaves the run interrupted and says so once",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "recover-left-claim" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      await Deno.writeTextFile(counter, "");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      await operatorClaimLeft(
        serve,
        claims,
        workflow,
        runId,
        OPERATOR_CLAIM_STALE_MS + 60_000,
      );

      const logs = await captureLogs(async () => {
        assertEquals(await continueInterruptedRuns(serve.ctx, "boot"), {
          continued: [],
          refused: [],
          deferred: [],
        });
        await continueInterruptedRuns(serve.ctx, "reconciliation");
      });

      const warned = logs.filter((l) =>
        l.level === "warning" && l.text.includes(runId)
      );
      assertEquals(warned.length, 1);
      assertStringIncludes(warned[0].text, "recover");
      assertStringIncludes(
        warned[0].text,
        `swamp workflow recover ${workflow.name} --run ${runId} --server <url>`,
      );
      assertEquals(claims.claims.length, 1);
      assertEquals(await ranSteps(counter), []);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "interrupted",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a stale local claim is not reported while serve's copy of the run is behind",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow(
        { name: "recover-not-arrived" },
        counter,
      );
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      await operatorClaimLeft(
        serve,
        claims,
        workflow,
        runId,
        OPERATOR_CLAIM_STALE_MS + 60_000,
      );
      serve.ctx.repoContext.runRecordCurrency = () => Promise.resolve(false);

      const logs = await captureLogs(async () => {
        const result = await continueInterruptedRuns(serve.ctx, "boot");
        assertEquals(result.continued, []);
        assertEquals(result.deferred.map((t) => t.runId), [runId]);
      });

      assertEquals(
        logs.filter((l) => l.level === "warning" && l.text.includes(runId)),
        [],
      );
      assertEquals(claims.claims.length, 1);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a refusal is not written over a claim an operator's failed recover left, which is reported once",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow(
        { name: "recover-left-refusal" },
        counter,
      );
      const runId = await interruptedRun(repoDir, workflow, "mid-step");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      await operatorClaimLeft(
        serve,
        claims,
        workflow,
        runId,
        OPERATOR_CLAIM_STALE_MS + 60_000,
      );

      const logs = await captureLogs(async () => {
        const first = await continueInterruptedRuns(serve.ctx, "boot");
        assertEquals(first.refused, []);
        await continueInterruptedRuns(serve.ctx, "reconciliation");
      });

      assertEquals(
        logs.filter((l) => l.level === "warning" && l.text.includes(runId))
          .length,
        1,
      );
      const run = await storedRun(serve, workflow, runId);
      assertEquals(run?.status, "interrupted");
      assertEquals(run?.autoContinuation?.refused, undefined);
      assertEquals(serve.audit, []);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a claim a gone serve left before its reset leaves the run interrupted and says so once",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "orphaned-claim" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      const gone = serveHolder("gone");
      serve.ctx.repoContext.continuationClaims = claimsFor(
        claims,
        serveHolder("a"),
        { [gone]: "dead" },
      );
      await claimsFor(claims, gone).store.create({
        runId,
        suspensionKey: await suspensionKeyOf(
          (await storedRun(serve, workflow, runId))!,
        ),
        generation: 1,
        holder: gone,
        claimedAt: new Date().toISOString(),
      });

      const logs = await captureLogs(async () => {
        // left to the operator, so not judged again
        assertEquals(await continueInterruptedRuns(serve.ctx, "boot"), {
          continued: [],
          refused: [],
          deferred: [],
        });
        await continueInterruptedRuns(serve.ctx, "reconciliation");
      });

      const warned = logs.filter((l) =>
        l.text.includes("holds its continuation") && l.text.includes(runId)
      );
      assertEquals(warned.length, 1);
      assertStringIncludes(warned[0].text, "swamp workflow recover");
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "interrupted",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a launch the resume refuses for good is recorded once and not retried",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "ended-link" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary", {
        delegation: "0b9f6f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
      });
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));
      (serve.ctx as { delegationDirectory?: unknown }).delegationDirectory = {
        standingOf: () => ({ kind: "ended" }),
      };

      assertEquals(
        (await continueInterruptedRuns(serve.ctx, "boot")).continued,
        [],
      );
      await continueInterruptedRuns(serve.ctx, "lead");

      const run = await storedRun(serve, workflow, runId);
      assertEquals(run?.status, "interrupted");
      assertEquals(run?.autoContinuation?.refused?.reason, "launch_refused");
      assertEquals(serve.audit.map((a) => a.action), [
        "workflow.auto_continue_refused",
      ]);
      assertEquals(await ranSteps(counter), []);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a run a pass could not act on is deferred, and a later pass of just that run continues it",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "deferred" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));
      // the reaped record is still being pushed, so this copy reads behind
      let current = false;
      serve.ctx.repoContext.runRecordCurrency = () => Promise.resolve(current);

      const first = await continueInterruptedRuns(serve.ctx, "reconciliation");
      assertEquals(first.continued, []);
      assertEquals(first.deferred, [{ workflowId: workflow.id, runId }]);
      assertEquals(serve.audit, []);

      current = true;
      const later = await continueInterruptedRuns(serve.ctx, "sweep", {
        targets: first.deferred,
      });
      assertEquals(later.continued, [runId]);
      assertEquals(later.deferred, []);
      await finished(serve, runId);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "succeeded",
      );
      assertEquals(await ranSteps(counter), ["second"]);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a launch that fails for a fault is deferred and reported once, then continued once the fault clears",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "full-registry" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));
      const registry = new ActiveRunRegistry({ maxConcurrent: 1 });
      (serve.ctx as { activeRunRegistry?: unknown }).activeRunRegistry =
        registry;
      serve.registry = registry;
      const occupant = Promise.withResolvers<void>();
      registry.register(
        {
          runId: crypto.randomUUID(),
          kind: "workflow-run",
          resourceName: "other",
          controller: new AbortController(),
          startedAt: new Date(),
          completion: occupant.promise,
          principalId: null,
        } as Parameters<typeof registry.register>[0],
      );

      const first = await continueInterruptedRuns(serve.ctx, "boot");
      const again = await continueInterruptedRuns(serve.ctx, "sweep", {
        targets: first.deferred,
      });
      assertEquals(first.deferred, [{ workflowId: workflow.id, runId }]);
      assertEquals(again.deferred, [{ workflowId: workflow.id, runId }]);
      assertEquals(
        serve.audit.filter((a) => a.action === "workflow.auto_continue_failed")
          .length,
        1,
      );

      for (const run of registry.list()) registry.deregister(run.runId);
      occupant.resolve();
      const cleared = await continueInterruptedRuns(serve.ctx, "sweep", {
        targets: again.deferred,
      });
      assertEquals(cleared.continued, [runId]);
      await finished(serve, runId);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "succeeded",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a refused launch whose record moved on before the refusal is written is deferred, not audited",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "ended-link-busy" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary", {
        delegation: "0b9f6f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
      });
      const serve = await serveOver(repoDir, serveHolder("a"));
      (serve.ctx as { delegationDirectory?: unknown }).delegationDirectory = {
        standingOf: () => ({ kind: "ended" }),
      };
      // current for the launch's hold, behind by the time the refusal is held
      let reads = 0;
      let behind = true;
      serve.ctx.repoContext.runRecordCurrency = () =>
        Promise.resolve(++reads === 1 || !behind);

      const first = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(first.refused, []);
      assertEquals(first.deferred, [{ workflowId: workflow.id, runId }]);
      assertEquals(serve.audit, []);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.autoContinuation,
        undefined,
      );

      behind = false;
      const later = await continueInterruptedRuns(serve.ctx, "sweep", {
        targets: first.deferred,
      });
      assertEquals(later.refused.map((r) => r.reason), ["launch_refused"]);
      assertEquals(serve.audit.map((a) => a.action), [
        "workflow.auto_continue_refused",
      ]);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a refusal is never written from a copy read before an operator's recover",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "operator-recovered" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "mid-step");
      const serve = await serveOver(repoDir, serveHolder("a"));
      const repo = serve.ctx.repoContext.workflowRunRepo;
      // the pass read the interrupted copy, then the operator recovered the run
      const stale = await repo.findGlobalByStatus("interrupted");
      const recovered = (await storedRun(serve, workflow, runId))!;
      recovered.resetUnknownStepsForRecovery();
      await repo.save(createWorkflowId(workflow.id), recovered);
      repo.findGlobalByStatus = () => Promise.resolve(stale);

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(result.refused, []);
      const after = await storedRun(serve, workflow, runId);
      assertEquals(after?.status, "suspended");
      assertEquals(after?.autoContinuation, undefined);
      assertEquals(serve.audit, []);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a recover refused after its launch is handed back to be judged again, which records the refusal",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow(
        { name: "edited-after-launch" },
        counter,
      );
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      const serve = await serveOver(repoDir, serveHolder("a"));
      const edited = Workflow.fromData({
        ...workflow.toData(),
        jobs: [{
          ...workflow.toData().jobs[0],
          steps: [
            ...workflow.toData().jobs[0].steps,
            shellStep("third", counter).toData(),
          ],
        }],
      });
      const repo = serve.ctx.repoContext.workflowRepo;
      const findById = repo.findById.bind(repo);
      const findByName = repo.findByName.bind(repo);
      let editedNow = false;
      let lookups = 0;
      repo.findById = (id) =>
        editedNow || ++lookups > 2 ? Promise.resolve(edited) : findById(id);
      repo.findByName = (name) =>
        lookups >= 2 ? Promise.resolve(null) : findByName(name);

      const handedBack: { workflowId: string; runId: string }[] = [];
      const first = await continueInterruptedRuns(serve.ctx, "boot", {
        onDeferredLater: (target) => handedBack.push(target),
      });
      assertEquals(first.continued, [runId]);
      await finished(serve, runId);
      await waitFor(() => handedBack.length === 1, "the failure handed back");
      assertEquals(handedBack, [{ workflowId: workflow.id, runId }]);

      editedNow = true;
      repo.findByName = () => Promise.resolve(null);
      const later = await continueInterruptedRuns(serve.ctx, "sweep", {
        targets: handedBack,
      });
      assertEquals(later.refused.map((r) => r.reason), ["definition_changed"]);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.autoContinuation?.refused
          ?.reason,
        "definition_changed",
      );
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: on a synced datastore the resume after serve's own unpushed reset still runs",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "synced" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));
      // as runRecordCurrencyOver: a copy changed here and not yet pushed reads
      // as different from the remote
      const unpushed = new Set<string>();
      const repo = serve.ctx.repoContext.workflowRunRepo;
      const save = repo.save.bind(repo);
      repo.save = (workflowId, run) => {
        unpushed.add(run.id);
        return save(workflowId, run);
      };
      serve.ctx.repoContext.runRecordCurrency = ({ runId: id }) =>
        Promise.resolve(!unpushed.has(id));

      assertEquals(
        (await continueInterruptedRuns(serve.ctx, "boot")).continued,
        [runId],
      );
      await finished(serve, runId);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "succeeded",
      );
      assertEquals(await ranSteps(counter), ["second"]);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a copy that reads stale only at the recover is handed back to be judged again",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "stale-at-recover" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "boundary");
      const serve = await serveOver(repoDir, serveHolder("a"));
      let reads = 0;
      serve.ctx.repoContext.runRecordCurrency = () =>
        Promise.resolve(++reads === 1);

      const handedBack: { workflowId: string; runId: string }[] = [];
      await continueInterruptedRuns(serve.ctx, "boot", {
        onDeferredLater: (target) => handedBack.push(target),
      });
      await finished(serve, runId);
      await waitFor(
        () => handedBack.length === 1,
        "the stale copy handed back",
      );
      assertEquals(handedBack, [{ workflowId: workflow.id, runId }]);
      assertEquals(
        (await storedRun(serve, workflow, runId))?.status,
        "interrupted",
      );
    }),
});

function fakeActiveRun(runId: string, controller: AbortController) {
  return {
    runId,
    kind: "workflow-run",
    resourceName: "wf",
    controller,
    startedAt: new Date(),
    completion: new Promise<void>(() => {}),
    principalId: null,
  } as unknown as Parameters<ActiveRunRegistry["register"]>[0];
}

function cancelRecorderOver(serve: Serve): CancelIntentRecorder {
  return new CancelIntentRecorder(async (runId, reason) => {
    await serve.ctx.repoContext.continuationClaims!.store.recordCancel({
      runId,
      requestedAt: new Date().toISOString(),
      reason,
    });
  }, () => {});
}

Deno.test({
  ...TEST,
  name:
    "auto-continue: a cancel that had not settled when serve crashed is never continued, on any pass",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow(
        { name: "cancel-then-crash", guard: "${{ false }}" },
        counter,
      );
      const runId = await interruptedRun(repoDir, workflow, "mid-step");
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));
      // the cancel the user asked for before the crash, through serve's registry
      const recorder = cancelRecorderOver(serve);
      const registry = new ActiveRunRegistry({ cancelIntents: recorder });
      const hung = new AbortController();
      registry.register(fakeActiveRun(runId, hung));
      assert(registry.cancel(runId, "cancelled by user"));
      assert(hung.signal.aborted);
      // settled() also returns at the write deadline, before a slow write lands
      const store = serve.ctx.repoContext.continuationClaims!.store;
      await waitFor(
        async () => (await store.findCancel(runId)) !== undefined,
        "the cancel recorded",
      );

      for (const cause of ["boot", "lead", "reconciliation"] as const) {
        const result = await continueInterruptedRuns(serve.ctx, cause);
        assertEquals(result.continued, [], cause);
      }
      const run = await storedRun(serve, workflow, runId);
      assertEquals(run?.status, "interrupted");
      assertEquals(run?.autoContinuation?.refused?.reason, "cancel_requested");
      assertEquals(
        serve.audit.filter((a) => a.action === "workflow.auto_continue_refused")
          .length,
        1,
      );
      assertEquals(await ranSteps(counter), []);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a run aborted for its maximum duration records the cancel with its reason",
  fn: () =>
    withRepo(async (repoDir) => {
      const serve = await serveOver(repoDir, serveHolder("a"));
      const recorder = cancelRecorderOver(serve);
      const registry = new ActiveRunRegistry({
        cancelIntents: recorder,
        maxRunDurationMs: 1,
      });
      const runId = crypto.randomUUID();
      const timedOut = new AbortController();
      registry.register(fakeActiveRun(runId, timedOut));
      await waitFor(() => timedOut.signal.aborted, "the run aborted");
      // settled() also returns at the write deadline, before a slow write lands
      const store = serve.ctx.repoContext.continuationClaims!.store;
      await waitFor(
        async () => (await store.findCancel(runId)) !== undefined,
        "the cancel recorded",
      );
      const intent = await store.findCancel(runId);
      assertEquals(intent?.reason, "max run duration exceeded");
      registry.deregister(runId);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: serve defers a run an operator's recover or a serve of unknown liveness holds",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const workflow = twoStepWorkflow({ name: "operator-holds" }, counter);
      const runId = await interruptedRun(repoDir, workflow, "mid-step");
      const claims = new InMemoryContinuationClaimStore();
      const serve = await serveOver(repoDir, serveHolder("a"), claims);
      const key = await suspensionKeyOf(
        (await storedRun(serve, workflow, runId))!,
      );
      for (
        const holder of [localHolder(), serveHolder("unreachable")]
      ) {
        claims.claims.length = 0;
        await claims.create({
          runId,
          suspensionKey: key,
          generation: 1,
          holder,
          claimedAt: new Date().toISOString(),
        });
        const result = await continueInterruptedRuns(serve.ctx, "boot");
        assertEquals(result.refused, [], holder);
        assertEquals(result.deferred, [{ workflowId: workflow.id, runId }]);
      }
      const run = await storedRun(serve, workflow, runId);
      assertEquals(run?.autoContinuation, undefined);
      assertEquals(serve.audit, []);
    }),
});

/** both records are rewritten as a serve shutdown leaves them */
async function shutdownNestedPair(
  repoDir: string,
  parent: Workflow,
  child: Workflow,
): Promise<{ parentRunId: string; childRunId: string }> {
  const workflows = new YamlWorkflowRepository(repoDir);
  await workflows.save(child);
  await workflows.save(parent);
  const { repoDir: resolved, repoContext, datastoreConfig, syncService } =
    await requireInitializedRepoUnlocked({ repoDir, outputMode: "log" });
  let parentRunId: string | undefined;
  await executeWorkflowWithLocks(
    resolved,
    repoContext,
    datastoreConfig,
    { workflowIdOrName: parent.name, inputs: {} },
    new AbortController().signal,
    (event: WorkflowRunEvent) => {
      if (event.kind === "started" && event.parentRunId === undefined) {
        parentRunId = event.runId;
      }
    },
    syncService,
    undefined,
    { syncGate: undefined },
  );
  if (!parentRunId) throw new Error("no run id observed");
  const repo = repoContext.workflowRunRepo;
  const childId = createWorkflowId(child.id);
  const [ranChild] = await repo.findAllByWorkflowId(childId);
  const childData = ranChild.toData();
  childData.status = "running";
  childData.completedAt = undefined;
  childData.instanceId = "serve-gone";
  childData.jobs[0].status = "running";
  childData.jobs[0].completedAt = undefined;
  const second = childData.jobs[0].steps.find((s) => s.stepName === "second")!;
  second.status = "running";
  second.completedAt = undefined;
  const cutChild = WorkflowRun.fromData(childData);
  cutChild.interrupt("server_shutdown");
  cutChild.markContinuable(new Date());

  const parentId = createWorkflowId(parent.id);
  const ranParent = await repo.findById(
    parentId,
    createWorkflowRunId(parentRunId),
  );
  const parentData = ranParent!.toData();
  parentData.status = "running";
  parentData.completedAt = undefined;
  parentData.instanceId = "serve-gone";
  parentData.jobs[0].status = "running";
  parentData.jobs[0].completedAt = undefined;
  parentData.jobs[0].steps[0].status = "running";
  parentData.jobs[0].steps[0].completedAt = undefined;
  parentData.jobs[0].steps[0].output = undefined;
  const cutParent = WorkflowRun.fromData(parentData);
  cutParent.interrupt("server_shutdown");
  cutParent.markContinuable(new Date());
  assert(cutParent.awaitCutOffNestedRun(cutChild));
  await repo.save(childId, cutChild);
  await repo.save(parentId, cutParent);
  return { parentRunId, childRunId: cutChild.id };
}

function callingParent(child: Workflow): Workflow {
  return Workflow.create({
    name: `${child.name}-parent`,
    jobs: [Job.create({
      name: "outer",
      steps: [Step.create({
        name: "call-child",
        task: StepTask.workflow(child.name),
      })],
    })],
  });
}

Deno.test({
  ...TEST,
  name:
    "auto-continue: a nested run a shutdown cut off is continued first, and its parent, deferred until then, adopts its outcome without starting another child",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const child = twoStepWorkflow(
        { name: "nested-guarded", guard: "${{ false }}" },
        counter,
      );
      const parent = callingParent(child);
      const { parentRunId, childRunId } = await shutdownNestedPair(
        repoDir,
        parent,
        child,
      );
      await Deno.writeTextFile(counter, "");
      const serve = await serveOver(repoDir, serveHolder("a"));

      const first = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(first.continued, [childRunId]);
      assertEquals(first.deferred.map((t) => t.runId), [parentRunId]);
      await finished(serve, childRunId);
      assertEquals(
        (await storedRun(serve, child, childRunId))?.status,
        "succeeded",
      );

      const second = await continueInterruptedRuns(serve.ctx, "sweep", {
        targets: first.deferred,
      });
      assertEquals(second.continued, [parentRunId]);
      await finished(serve, parentRunId);

      const resumed = await storedRun(serve, parent, parentRunId);
      assertEquals(resumed?.status, "succeeded");
      assertEquals(
        resumed?.getJob("outer")?.getStep("call-child")?.status,
        "succeeded",
      );
      assertEquals(await ranSteps(counter), ["second"]);
      const childRuns = await serve.ctx.repoContext.workflowRunRepo
        .findAllByWorkflowId(createWorkflowId(child.id));
      assertEquals(childRuns.map((run) => run.id), [childRunId]);
    }),
});

Deno.test({
  ...TEST,
  name:
    "auto-continue: a nested run cut off at an unguarded step is refused, and its parent stays deferred with a refusal naming it",
  fn: () =>
    withRepo(async (repoDir) => {
      const counter = join(repoDir, "ran.txt");
      const child = twoStepWorkflow({ name: "nested-unguarded" }, counter);
      const parent = callingParent(child);
      const { parentRunId, childRunId } = await shutdownNestedPair(
        repoDir,
        parent,
        child,
      );
      const serve = await serveOver(repoDir, serveHolder("a"));

      const result = await continueInterruptedRuns(serve.ctx, "boot");
      assertEquals(result.continued, []);
      assertEquals(result.deferred.map((t) => t.runId), [parentRunId]);
      const reasons = Object.fromEntries(
        result.refused.map((r) => [r.runId, r]),
      );
      assertEquals(reasons[childRunId]?.reason, "unguarded_step");
      assertEquals(reasons[parentRunId]?.reason, "nested_run_unsettled");
      assertStringIncludes(reasons[parentRunId]?.message ?? "", childRunId);
      assertEquals(
        (await storedRun(serve, parent, parentRunId))?.status,
        "interrupted",
      );
    }),
});
