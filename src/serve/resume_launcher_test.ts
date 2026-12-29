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

import { GrantBasedAccessDecisionService } from "../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../domain/access/policy_snapshot_loader.ts";
import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  autoResumeAfterApproval,
  autoResumeParentAfterChild,
  CONTINUATION_BACKOFF_BASE_MS,
  CONTINUATION_BACKOFF_MAX_MS,
  continuationRetryAt,
  continueSettledRun,
  HELD_ELSEWHERE_RECHECK_MS,
  noteParkedParent,
  ownerResumesRun,
  RUN_NOT_SUSPENDED_CODE,
  serveMayActOnRun,
  startDetachedResume,
} from "./resume_launcher.ts";
import {
  type HolderLiveness,
  serveHolder,
  suspensionKeyOf,
} from "../domain/workflows/continuation_claim.ts";
import {
  claimsFor,
  InMemoryContinuationClaimStore,
} from "../domain/workflows/continuation_claim_test_helpers.ts";
import { SignalWait } from "../domain/workflows/signal_wait.ts";
import { registrationOf } from "../domain/workflows/signal_wait_records.ts";
import {
  acceptedOutcomeFor,
  inMemorySignalWaits,
  type InMemorySignalWaitStore,
  unsignalledOutcomeFor,
} from "../domain/workflows/signal_wait_store_test_helpers.ts";
import { type ActiveRun, ActiveRunRegistry } from "./active_run_registry.ts";
import {
  type ConnectionContext,
  MAX_CLIENT_ERROR_LENGTH,
} from "./handlers/shared.ts";
import type { BufferTerminal } from "./run_event_buffer.ts";
import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type { InputsSchema } from "../domain/definitions/definition.ts";
import type { MergedServeOptions } from "./serve_config.ts";
import { Workflow } from "../domain/workflows/workflow.ts";
import { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import { Job } from "../domain/workflows/job.ts";
import { Step } from "../domain/workflows/step.ts";
import { StepTask } from "../domain/workflows/step_task.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";

await initializeLogging({});

class RecordingRegistry extends ActiveRunRegistry {
  readonly registered: ActiveRun[] = [];
  override register(run: ActiveRun): void {
    super.register(run);
    this.registered.push(run);
  }
}

function makeWorkflow(
  opts: { autoResume?: boolean; inputs?: InputsSchema } = {},
): Workflow {
  return Workflow.create({
    name: "gated",
    autoResume: opts.autoResume,
    inputs: opts.inputs,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve"),
          }),
          Step.create({
            name: "deploy",
            task: StepTask.model("deployer", "run"),
          }),
        ],
      }),
    ],
  });
}

function makeApprovedRun(
  workflow: Workflow,
  instanceId?: string,
): WorkflowRun {
  const run = WorkflowRun.create(workflow, {}, "user:starter");
  run.start(undefined, instanceId);
  const job = run.getJob("main")!;
  job.start();
  const gate = job.getStep("gate")!;
  gate.start();
  gate.waitForApproval();
  run.suspend();
  gate.succeed();
  return run;
}

interface Harness {
  ctx: ConnectionContext;
  registry: RecordingRegistry;
  audit: Array<{ action: string; detail?: string }>;
  lookedUp: string[];
}

function makeHarness(
  workflow: Workflow,
  run: WorkflowRun,
  serveAutoResume = false,
): Harness {
  const registry = new RecordingRegistry();
  const audit: Array<{ action: string; detail?: string }> = [];
  const lookedUp: string[] = [];
  const ctx = {
    repoDir: "/nonexistent-swamp-repo",
    activeRunRegistry: registry,
    serveOptions: { autoResume: serveAutoResume } as MergedServeOptions,
    auditEmitter: {
      emit: (event: { action: string; detail?: string }) => {
        audit.push({ action: event.action, detail: event.detail });
      },
    } as unknown as AuditEmitter,
    // Enough to resolve the run. Anything past resolution is missing, so a
    // launched resume fails and reports through its terminal.
    repoContext: {
      workflowRepo: {
        findByName: (name: string) => {
          lookedUp.push(name);
          return Promise.resolve(name === workflow.name ? workflow : null);
        },
        findById: () => Promise.resolve(null),
      },
      workflowRunRepo: {
        findById: () => Promise.resolve(run),
        findAllByWorkflowId: () => Promise.resolve([run]),
      },
    },
  } as unknown as ConnectionContext;
  return { ctx, registry, audit, lookedUp };
}

function outcomeFor(run: WorkflowRun, allGatesDecided = true) {
  return {
    workflowName: "gated",
    runId: run.id,
    decidedBy: "user:approver",
    allGatesDecided,
  };
}

Deno.test("startDetachedResume: refuses a run that is not suspended without registering it", async () => {
  const workflow = makeWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  const { ctx, registry } = makeHarness(workflow, run);

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    principalId: null,
  });

  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.code, "workflow_resume_failed");
  assertEquals(registry.registered.length, 0);
});

for (const from of ["deploy", undefined]) {
  Deno.test(
    `startDetachedResume: refuses ${
      from ? "--from" : "a retry"
    } on a workflow whose structure changed, without registering it`,
    async () => {
      const run = WorkflowRun.create(makeWorkflow());
      run.start();
      const job = run.getJob("main")!;
      job.getStep("gate")!.succeed();
      job.getStep("deploy")!.fail("boom");
      job.fail();
      run.complete();
      const edited = Workflow.create({
        name: "gated",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "gate",
                task: StepTask.manualApproval("ok"),
              }),
              Step.create({ name: "deploy", task: StepTask.model("d", "run") }),
              Step.create({ name: "verify", task: StepTask.model("v", "run") }),
            ],
          }),
        ],
      });
      const { ctx, registry } = makeHarness(edited, run);

      const result = await startDetachedResume(ctx, registry, {
        workflowIdOrName: "gated",
        runId: run.id,
        principalId: null,
        from,
      });

      assertEquals(result.ok, false);
      if (!result.ok) {
        assertEquals(result.code, "workflow_resume_failed");
        assertStringIncludes(
          result.message,
          `Step "verify" in job "main" is not in the run. Start a new run.`,
        );
        assertEquals(
          result.message.length <= MAX_CLIENT_ERROR_LENGTH,
          true,
          result.message,
        );
      }
      assertEquals(registry.registered.length, 0);
    },
  );
}

Deno.test("startDetachedResume: registers the resume and unwinds the registration when it fails", async () => {
  const workflow = makeWorkflow();
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = makeHarness(workflow, run);
  const terminals: BufferTerminal[] = [];

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    principalId: "user:operator",
    onTerminal: (t) => {
      terminals.push(t);
    },
  });

  assertEquals(result.ok, true);
  assertEquals(registry.registered.length, 1);
  assertEquals(registry.registered[0].kind, "workflow-resume");
  assertEquals(registry.registered[0].runId, run.id);
  assertEquals(registry.registered[0].principalId, "user:operator");
  if (!result.ok) throw new Error("expected a launch");
  assertStrictEquals(registry.registered[0].completedRun, result.completedRun);

  await waitFor(() => terminals.length === 1, "resume terminal reported");
  assertEquals(terminals[0].kind, "error");
  assertEquals(registry.get(run.id), undefined);
  assertEquals(result.completedRun.run, undefined);
});

Deno.test("startDetachedResume: keeps who started the run only when serve recorded it", async () => {
  for (
    const [instanceId, startedBy] of [
      ["serve-1", "user:starter"],
      [undefined, undefined],
    ] as const
  ) {
    const workflow = makeWorkflow();
    const run = makeApprovedRun(workflow, instanceId);
    const { ctx, registry } = makeHarness(workflow, run);
    const ended = Promise.withResolvers<void>();
    const result = await startDetachedResume(ctx, registry, {
      workflowIdOrName: "gated",
      runId: run.id,
      principalId: null,
      onTerminal: () => ended.resolve(),
    });
    assertEquals(result.ok, true);
    assertEquals(registry.registered[0].startedBy, startedBy);
    await ended.promise;
  }
});

Deno.test("startDetachedResume: refuses a manual resume of a run waiting at its gate, naming the gate, without registering it", async () => {
  const workflow = makeWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const gate = job.getStep("gate")!;
  gate.start();
  gate.waitForApproval();
  run.suspend();
  const { ctx, registry } = makeHarness(workflow, run);

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    principalId: "user:operator",
    resumer: { principal: null, accessAdmin: false, vaultScope: null },
  });

  assertEquals(result.ok, false);
  if (result.ok) throw new Error("expected a refusal");
  assertEquals(result.code, "workflow_resume_failed");
  assertEquals(result.refusal, "awaiting_approval");
  assertEquals(result.gate, { job: "main", step: "gate" });
  assertStringIncludes(result.message, "is still awaiting approval");
  assertEquals(registry.registered.length, 0);
});

Deno.test("startDetachedResume: refuses a run that is already registered", async () => {
  const workflow = makeWorkflow();
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = makeHarness(workflow, run);
  registry.register({
    runId: run.id,
    kind: "workflow-resume",
    resourceName: "gated",
    buffer: undefined as unknown as ActiveRun["buffer"],
    controller: new AbortController(),
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: null,
  });

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    principalId: null,
  });

  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.code, "already_registered");
  registry.deregister(run.id);
});

Deno.test("autoResumeAfterApproval: does nothing unless the policy and gate state allow it", async () => {
  const withInputs: InputsSchema = {
    type: "object",
    properties: { authKey: { type: "string" } },
  };
  const cases = [
    {
      name: "a gate still waits",
      workflow: makeWorkflow({ autoResume: true }),
      serve: true,
      decided: false,
    },
    {
      name: "not opted in",
      workflow: makeWorkflow(),
      serve: false,
      decided: true,
    },
    {
      name: "workflow opts out",
      workflow: makeWorkflow({ autoResume: false }),
      serve: true,
      decided: true,
    },
    {
      name: "server flag, workflow has inputs",
      workflow: makeWorkflow({ inputs: withInputs }),
      serve: true,
      decided: true,
    },
  ];
  for (const c of cases) {
    const run = makeApprovedRun(c.workflow);
    const { ctx, registry, audit } = makeHarness(c.workflow, run, c.serve);

    const launched = await autoResumeAfterApproval(
      ctx,
      outcomeFor(run, c.decided),
      "user:approver",
    );

    assertEquals(launched, false, c.name);
    assertEquals(registry.registered.length, 0, c.name);
    assertEquals(audit, [], c.name);
  }
});

Deno.test("autoResumeAfterApproval: launches with the resolved identity, charged to the approver", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry, audit, lookedUp } = makeHarness(workflow, run);

  const launched = await autoResumeAfterApproval(
    ctx,
    outcomeFor(run),
    "user:approver",
  );

  assertEquals(launched, true);
  assertEquals(lookedUp[0], "gated");
  assertEquals(registry.registered.length, 1);
  assertEquals(registry.registered[0].runId, run.id);
  assertEquals(registry.registered[0].principalId, "user:approver");
  assertEquals(audit[0].action, "workflow.auto_resume");
});

Deno.test("autoResumeAfterApproval: the server flag covers a workflow that declares no inputs", async () => {
  const workflow = makeWorkflow();
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = makeHarness(workflow, run, true);

  const launched = await autoResumeAfterApproval(
    ctx,
    outcomeFor(run),
    null,
  );

  assertEquals(launched, true);
  assertEquals(registry.registered.length, 1);
});

Deno.test("autoResumeAfterApproval: audits a resume that fails with no client listening", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, audit } = makeHarness(workflow, run);

  await autoResumeAfterApproval(ctx, outcomeFor(run), "user:approver");

  await waitFor(
    () => audit.some((e) => e.action === "workflow.auto_resume_failed"),
    "auto-resume failure audited",
  );
});

Deno.test("autoResumeAfterApproval: audits a launch the registry refuses and reports no resume", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry, audit } = makeHarness(workflow, run);
  registry.register({
    runId: run.id,
    kind: "workflow-resume",
    resourceName: "gated",
    buffer: undefined as unknown as ActiveRun["buffer"],
    controller: new AbortController(),
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: null,
  });

  const launched = await autoResumeAfterApproval(
    ctx,
    outcomeFor(run),
    "user:approver",
  );

  assertEquals(launched, false);
  assertEquals(audit.map((e) => e.action), ["workflow.auto_resume_failed"]);
  registry.deregister(run.id);
});

function makeFailedRun(workflow: Workflow): WorkflowRun {
  const run = makeApprovedRun(workflow);
  const job = run.getJob("main")!;
  const deploy = job.getStep("deploy")!;
  deploy.start();
  deploy.fail("deploy failed");
  job.fail();
  run.complete();
  return run;
}

Deno.test("startDetachedResume: registers a retry of a failed run named by id", async () => {
  const workflow = makeWorkflow();
  const run = makeFailedRun(workflow);
  const { ctx, registry } = makeHarness(workflow, run);

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    principalId: null,
  });

  assertEquals(result.ok, true);
  assertEquals(registry.registered.length, 1);
  assertEquals(registry.registered[0].runId, run.id);
  await waitFor(() => registry.get(run.id) === undefined, "resume finished");
});

Deno.test("startDetachedResume: --from passes fromJob through to pick the job of a shared step name", async () => {
  const workflow = Workflow.create({
    name: "gated",
    jobs: ["one", "two"].map((name) =>
      Job.create({
        name,
        steps: [
          Step.create({ name: "s", task: StepTask.model("deployer", "run") }),
        ],
      })
    ),
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  run.getJob("one")!.getStep("s")!.succeed();
  run.getJob("one")!.succeed();
  run.getJob("two")!.getStep("s")!.fail("s failed");
  run.getJob("two")!.fail();
  run.complete();
  const { ctx, registry } = makeHarness(workflow, run);

  const refused = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    from: "s",
    principalId: null,
  });
  assertEquals(refused.ok, false);
  if (!refused.ok) {
    assertStringIncludes(refused.message, `Step "s" is in more than one job`);
  }
  assertEquals(registry.registered.length, 0);

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    from: "s",
    fromJob: "two",
    principalId: null,
  });
  assertEquals(result.ok, true);
  assertEquals(registry.registered.length, 1);
  await waitFor(() => registry.get(run.id) === undefined, "resume finished");
});

Deno.test("startDetachedResume: refuses an ineligible failed run before registering it", async () => {
  const workflow = makeWorkflow();
  const run = makeFailedRun(workflow);
  run.getJob("main")!.getStep("deploy")!.resetToPending();
  const { ctx, registry } = makeHarness(workflow, run);

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    principalId: "user:operator",
  });

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.code, "workflow_resume_failed");
    assertStringIncludes(result.message, `Step "deploy" in job "main"`);
  }
  assertEquals(registry.registered.length, 0);
});

Deno.test("startDetachedResume: suspendedOnly refuses a failed run before registering it", async () => {
  const workflow = makeWorkflow();
  const run = makeFailedRun(workflow);
  const { ctx, registry } = makeHarness(workflow, run);

  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    suspendedOnly: true,
    principalId: null,
  });

  assertEquals(result.ok, false);
  if (!result.ok) assertStringIncludes(result.message, "is not suspended");
  assertEquals(registry.registered.length, 0);
});

Deno.test("autoResumeAfterApproval: never retries a run that failed before launch", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeFailedRun(workflow);
  const { ctx, registry, audit } = makeHarness(workflow, run);

  const launched = await autoResumeAfterApproval(
    ctx,
    outcomeFor(run),
    "user:approver",
  );

  assertEquals(launched, false);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((e) => e.action), ["workflow.auto_resume_failed"]);
});

function makeEditedWorkflow(opts: { autoResume?: boolean } = {}): Workflow {
  return Workflow.create({
    name: "gated",
    autoResume: opts.autoResume,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve"),
          }),
          Step.create({
            name: "deploy",
            task: StepTask.model("deployer", "run"),
          }),
          Step.create({ name: "verify", task: StepTask.model("v", "run") }),
        ],
      }),
    ],
  });
}

function makeServeOwnedApprovedRun(workflow: Workflow): WorkflowRun {
  return WorkflowRun.fromData({
    ...makeApprovedRun(workflow).toData(),
    instanceId: crypto.randomUUID(),
  });
}

for (
  const [label, suspendedOnly, serveOwned] of [
    ["a", false, false],
    ["an auto-resume of a", true, false],
    ["a serve-owned", false, true],
    ["an auto-resume of a serve-owned", true, true],
  ] as const
) {
  Deno.test(
    `startDetachedResume: refuses ${label} suspended run whose workflow changed shape, without registering it`,
    async () => {
      const run = serveOwned
        ? makeServeOwnedApprovedRun(makeWorkflow())
        : makeApprovedRun(makeWorkflow());
      const before = JSON.stringify(run.toData());
      const { ctx, registry } = makeHarness(makeEditedWorkflow(), run);

      const result = await startDetachedResume(ctx, registry, {
        workflowIdOrName: "gated",
        runId: run.id,
        suspendedOnly,
        principalId: null,
      });

      assertEquals(result.ok, false);
      if (!result.ok) {
        assertEquals(result.code, "workflow_resume_failed");
        const wayOut = serveOwned
          ? `To cancel it: 'swamp workflow cancel --run ${run.id} --server <url>'.`
          : `To cancel it: 'swamp workflow cancel gated --run ${run.id}'.`;
        assertEquals(
          result.message,
          `The workflow changed shape since the run started. ${wayOut} ` +
            `Step "verify" in job "main" is not in the run.`,
        );
      }
      assertEquals(registry.registered.length, 0);
      assertEquals(JSON.stringify(run.toData()), before);
    },
  );
}

Deno.test("autoResumeAfterApproval: audits a launch refused because the workflow changed shape", async () => {
  const run = makeServeOwnedApprovedRun(makeWorkflow({ autoResume: true }));
  const { ctx, registry, audit } = makeHarness(
    makeEditedWorkflow({ autoResume: true }),
    run,
  );

  const launched = await autoResumeAfterApproval(
    ctx,
    outcomeFor(run),
    "user:approver",
  );

  assertEquals(launched, false);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((e) => e.action), ["workflow.auto_resume_failed"]);
  assertStringIncludes(audit[0].detail ?? "", "code=workflow_resume_failed");
  assertEquals(run.status, "suspended");
});

function nestedWorkflows(autoResume: boolean): {
  parent: Workflow;
  child: Workflow;
} {
  const child = Workflow.create({
    name: "child",
    jobs: [
      Job.create({
        name: "child-job",
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("ok") }),
        ],
      }),
    ],
  });
  const parent = Workflow.create({
    name: "parent",
    autoResume,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-child",
            task: StepTask.workflow("child"),
          }),
        ],
      }),
    ],
  });
  return { parent, child };
}

function settledPair(parent: Workflow, child: Workflow): {
  parentRun: WorkflowRun;
  childRun: WorkflowRun;
} {
  const parentRun = WorkflowRun.create(parent);
  parentRun.start();
  const childRun = WorkflowRun.create(child);
  childRun.recordParentRun({
    workflowId: parent.id,
    workflowName: parent.name,
    runId: parentRun.id,
    jobName: "main",
    stepName: "call-child",
    nestingDepth: 1,
    ancestorWorkflowNames: [parent.name],
  });
  childRun.start();
  childRun.getJob("child-job")!.getStep("gate")!.succeed();
  childRun.getJob("child-job")!.succeed();
  childRun.complete();
  parentRun.getJob("main")!.start();
  parentRun.getJob("main")!.getStep("call-child")!.waitForNestedRun({
    workflowId: child.id,
    workflowName: child.name,
    runId: childRun.id,
  });
  parentRun.suspend();
  return { parentRun, childRun };
}

function nestedHarness(
  workflows: Workflow[],
  runs: WorkflowRun[],
  authMode: "none" | "token" = "none",
): Harness {
  const registry = new RecordingRegistry();
  const audit: Array<{ action: string; detail?: string }> = [];
  const ctx = {
    repoDir: "/nonexistent-swamp-repo",
    activeRunRegistry: registry,
    serveOptions: { autoResume: false } as MergedServeOptions,
    authConfig: { mode: authMode },
    auditEmitter: {
      emit: (event: { action: string; detail?: string }) => {
        audit.push({ action: event.action, detail: event.detail });
      },
    } as unknown as AuditEmitter,
    repoContext: {
      workflowRepo: {
        findByName: (name: string) =>
          Promise.resolve(workflows.find((w) => w.name === name) ?? null),
        findById: (id: string) =>
          Promise.resolve(workflows.find((w) => w.id === id) ?? null),
      },
      workflowRunRepo: {
        findById: (_workflowId: string, runId: string) =>
          Promise.resolve(runs.find((r) => r.id === runId) ?? null),
        findAllByWorkflowId: () => Promise.resolve(runs),
      },
    },
  } as unknown as ConnectionContext;
  return { ctx, registry, audit, lookedUp: [] };
}

const subject = { principal: { kind: "user" as const, id: "approver" } };

Deno.test("autoResumeParentAfterChild: resumes the parent once its nested run finished", async () => {
  const { parent, child } = nestedWorkflows(true);
  const { parentRun, childRun } = settledPair(parent, child);
  const { ctx, registry, audit } = nestedHarness([parent, child], [
    parentRun,
    childRun,
  ]);

  const launched = await autoResumeParentAfterChild(
    ctx,
    { workflowId: child.id, runId: childRun.id },
    subject,
  );

  assertEquals(launched, true);
  assertEquals(registry.registered.map((r) => r.runId), [parentRun.id]);
  assertEquals(audit.map((a) => a.action), ["workflow.auto_resume"]);
});

Deno.test("autoResumeParentAfterChild: skips and audits when the parent's policy is off or the subject may not approve it", async () => {
  for (
    const [autoResume, authMode, reason] of [
      [false, "none", "policy"],
      [true, "token", "not_authorized"],
    ] as const
  ) {
    const { parent, child } = nestedWorkflows(autoResume);
    const { parentRun, childRun } = settledPair(parent, child);
    const { ctx, registry, audit } = nestedHarness(
      [parent, child],
      [parentRun, childRun],
      authMode,
    );
    const launched = await autoResumeParentAfterChild(
      ctx,
      { workflowId: child.id, runId: childRun.id },
      subject,
    );
    assertEquals(launched, false);
    assertEquals(registry.registered.length, 0);
    assertEquals(audit.map((a) => a.action), ["workflow.auto_resume_skipped"]);
    assertStringIncludes(audit[0].detail ?? "", `reason=${reason}`);
  }
});

Deno.test("autoResumeParentAfterChild: leaves alone a parent another process may still drive, or one that no longer waits", async () => {
  const { parent, child } = nestedWorkflows(true);

  const running = settledPair(parent, child);
  const sibling = running.parentRun.getJob("main")!;
  const extra = WorkflowRun.fromData({
    ...running.parentRun.toData(),
    jobs: [{
      ...sibling.toData(),
      steps: [...sibling.toData().steps, {
        stepName: "sibling",
        status: "running",
      }],
    }],
  });
  let h = nestedHarness([parent, child], [extra, running.childRun]);
  assertEquals(
    await autoResumeParentAfterChild(
      h.ctx,
      { workflowId: child.id, runId: running.childRun.id },
      subject,
    ),
    false,
  );
  assertStringIncludes(h.audit[0].detail ?? "", "reason=parent_steps_running");

  const ended = settledPair(parent, child);
  ended.parentRun.endAsCancelled("stop");
  h = nestedHarness([parent, child], [ended.parentRun, ended.childRun]);
  assertEquals(
    await autoResumeParentAfterChild(
      h.ctx,
      { workflowId: child.id, runId: ended.childRun.id },
      subject,
    ),
    false,
  );
  assertEquals(h.registry.registered.length, 0);
  assertEquals(h.audit, []);
});

Deno.test("autoResumeParentAfterChild: waits for a parent this instance still drives, then resumes it", async () => {
  const { parent, child } = nestedWorkflows(true);
  const { parentRun, childRun } = settledPair(parent, child);
  const { ctx, registry } = nestedHarness([parent, child], [
    parentRun,
    childRun,
  ]);
  const driving = Promise.withResolvers<void>();
  let awaited = false;
  registry.register({
    runId: parentRun.id,
    kind: "workflow-run",
    resourceName: parent.name,
    buffer: {} as ActiveRun["buffer"],
    controller: new AbortController(),
    startedAt: new Date(),
    get completion() {
      awaited = true;
      return driving.promise;
    },
    principalId: null,
  });

  const pending = autoResumeParentAfterChild(
    ctx,
    { workflowId: child.id, runId: childRun.id },
    subject,
  );
  await waitFor(() => awaited, "the parent's driver awaited");
  assertEquals(registry.registered.length, 1);
  registry.deregister(parentRun.id);
  driving.resolve();

  assertEquals(await pending, true);
  assertEquals(registry.registered.length, 2);
  assertEquals(registry.registered.at(-1)?.runId, parentRun.id);
});

Deno.test("autoResumeParentAfterChild: refuses to start anything once shutdown began", async () => {
  const { parent, child } = nestedWorkflows(true);
  const { parentRun, childRun } = settledPair(parent, child);
  const { ctx, registry, audit } = nestedHarness([parent, child], [
    parentRun,
    childRun,
  ]);
  registry.beginDraining();
  assertEquals(
    await autoResumeParentAfterChild(
      ctx,
      { workflowId: child.id, runId: childRun.id },
      subject,
    ),
    false,
  );
  assertStringIncludes(audit[0].detail ?? "", "reason=shutting_down");
});

Deno.test("startDetachedResume: a nested refusal names a grandchild only when every named run is readable", async () => {
  const secret = Workflow.create({
    name: "secret-child",
    jobs: [
      Job.create({
        name: "child-job",
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("ok") }),
        ],
      }),
    ],
  });
  const middle = Workflow.create({
    name: "middle",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-child",
            task: StepTask.workflow("secret-child"),
          }),
        ],
      }),
    ],
  });
  const root = Workflow.create({
    name: "root",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-child",
            task: StepTask.workflow("middle"),
          }),
        ],
      }),
    ],
  });
  const link = (
    parent: WorkflowRun,
    parentWf: Workflow,
    child: WorkflowRun,
  ) => {
    child.recordParentRun({
      workflowId: parentWf.id,
      workflowName: parentWf.name,
      runId: parent.id,
      jobName: "main",
      stepName: "call-child",
      nestingDepth: 1,
      ancestorWorkflowNames: [parentWf.name],
    });
    parent.getJob("main")!.getStep("call-child")!.waitForNestedRun({
      workflowId: child.workflowId,
      workflowName: child.workflowName,
      runId: child.id,
    });
  };
  const rootRun = WorkflowRun.create(root);
  const middleRun = WorkflowRun.create(middle);
  const secretRun = WorkflowRun.create(secret);
  for (const run of [rootRun, middleRun, secretRun]) run.start();
  secretRun.getJob("child-job")!.getStep("gate")!.waitForApproval("ok");
  link(rootRun, root, middleRun);
  link(middleRun, middle, secretRun);
  for (const run of [rootRun, middleRun, secretRun]) run.suspend();
  const { ctx, registry } = nestedHarness([root, middle, secret], [
    rootRun,
    middleRun,
    secretRun,
  ]);

  const refuse = async (readable: (name: string) => boolean) => {
    const result = await startDetachedResume(ctx, registry, {
      workflowIdOrName: root.name,
      runId: rootRun.id,
      principalId: null,
      canReadWorkflow: (w) => Promise.resolve(readable(w.workflowName)),
    });
    assertEquals(result.ok, false);
    return result.ok ? "" : result.message;
  };

  const hidden = await refuse((name) => name !== "secret-child");
  assertEquals(hidden.includes(secretRun.id), false);
  assertEquals(hidden.includes("secret-child"), false);
  const shown = await refuse(() => true);
  assertStringIncludes(shown, secretRun.id);
  assertEquals(registry.registered.length, 0);
});

const WAIT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" as const, enum: ["ship", "fix"] } },
};

function waitingWorkflow(autoResume: boolean | undefined = true): Workflow {
  return Workflow.create({
    name: "release",
    autoResume,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(60, WAIT_SCHEMA),
          }),
        ],
      }),
    ],
  });
}

function makeWaitingRun(
  workflow: Workflow,
): { run: WorkflowRun; wait: SignalWait } {
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const step = job.getStep("review")!;
  step.start();
  const wait = SignalWait.open(WAIT_SCHEMA, 60, new Date());
  step.waitForSignal(wait);
  run.suspend();
  return { run, wait };
}

function continuationHarness(
  workflows: Workflow[],
  runs: WorkflowRun[],
  holder = serveHolder("a"),
  liveness: Record<string, HolderLiveness> = {},
): Harness & {
  waits: InMemorySignalWaitStore;
  claims: InMemoryContinuationClaimStore;
} {
  const harness = nestedHarness(workflows, runs);
  const signalWaits = inMemorySignalWaits();
  const claims = new InMemoryContinuationClaimStore();
  const repoContext = harness.ctx.repoContext as {
    signalWaits?: unknown;
    continuationClaims?: unknown;
  };
  repoContext.signalWaits = signalWaits;
  repoContext.continuationClaims = claimsFor(claims, holder, liveness);
  return { ...harness, waits: signalWaits.store, claims };
}

const SWEEP = { kind: "sweep", principalId: null, takeover: false } as const;

Deno.test("continueSettledRun: leaves a run alone until every wait has an outcome, then launches it", async () => {
  const workflow = waitingWorkflow();
  const { run, wait } = makeWaitingRun(workflow);
  const { ctx, registry, audit, waits } = continuationHarness([workflow], [
    run,
  ]);
  const target = { workflowId: workflow.id, runId: run.id };

  assertEquals(await continueSettledRun(ctx, target, SWEEP), false);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);

  await waits.settle(
    acceptedOutcomeFor(wait, { verdict: "ship" }, { runId: run.id }),
  );
  assertEquals(await continueSettledRun(ctx, target, SWEEP), true);
  assertEquals(registry.registered.map((r) => r.runId), [run.id]);
  assertEquals(registry.registered[0].principalId, null);
  assertEquals(audit[0].action, "workflow.auto_resume");
  assertStringIncludes(audit[0].detail ?? "", "cause=sweep");
  await registry.registered[0].completion;
});

function parentWaitingOnChildAndSignal(childFinished: boolean): {
  workflows: Workflow[];
  parentRun: WorkflowRun;
  childRun: WorkflowRun;
  wait: SignalWait;
} {
  const { child } = nestedWorkflows(true);
  const parent = Workflow.create({
    name: "parent",
    autoResume: true,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "call-child", task: StepTask.workflow("child") }),
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(60, WAIT_SCHEMA),
          }),
        ],
      }),
    ],
  });
  const parentRun = WorkflowRun.create(parent);
  parentRun.start();
  const job = parentRun.getJob("main")!;
  job.start();
  const childRun = WorkflowRun.create(child);
  childRun.recordParentRun({
    workflowId: parent.id,
    workflowName: parent.name,
    runId: parentRun.id,
    jobName: "main",
    stepName: "call-child",
    nestingDepth: 1,
    ancestorWorkflowNames: [parent.name],
  });
  childRun.start();
  const gate = childRun.getJob("child-job")!.getStep("gate")!;
  gate.start();
  if (childFinished) {
    gate.succeed();
    childRun.getJob("child-job")!.succeed();
    childRun.complete();
  } else {
    gate.waitForApproval();
    childRun.suspend();
  }
  const callChild = job.getStep("call-child")!;
  callChild.start();
  callChild.waitForNestedRun({
    workflowId: child.id,
    workflowName: child.name,
    runId: childRun.id,
  });
  const review = job.getStep("review")!;
  review.start();
  const wait = SignalWait.open(WAIT_SCHEMA, 60, new Date());
  review.waitForSignal(wait);
  parentRun.suspend();
  return { workflows: [parent, child], parentRun, childRun, wait };
}

const SIGNAL = {
  kind: "signal",
  principalId: "user:ada",
  takeover: false,
} as const;

Deno.test("continueSettledRun: a signal continues a parent whose nested run finished first, and the sweep leaves it alone", async () => {
  const { workflows, parentRun, childRun, wait } =
    parentWaitingOnChildAndSignal(true);
  const { ctx, registry, audit, waits } = continuationHarness(workflows, [
    parentRun,
    childRun,
  ]);
  await waits.settle(
    acceptedOutcomeFor(wait, { verdict: "ship" }, { runId: parentRun.id }),
  );
  const target = { workflowId: parentRun.workflowId, runId: parentRun.id };

  assertEquals(await continueSettledRun(ctx, target, SWEEP), false);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);

  assertEquals(await continueSettledRun(ctx, target, SIGNAL), true);
  assertEquals(registry.registered.map((r) => r.runId), [parentRun.id]);
  assertEquals(audit[0].action, "workflow.auto_resume");
  assertStringIncludes(audit[0].detail ?? "", "cause=signal");
  await registry.registered[0].completion;
});

Deno.test("continueSettledRun: a signal leaves a parent alone while the record of its finished nested run is not here, and audits it once", async () => {
  const { workflows, parentRun, wait } = parentWaitingOnChildAndSignal(true);
  const { ctx, registry, audit, waits } = continuationHarness(workflows, [
    parentRun,
  ]);
  await waits.settle(
    acceptedOutcomeFor(wait, { verdict: "ship" }, { runId: parentRun.id }),
  );
  const target = { workflowId: parentRun.workflowId, runId: parentRun.id };

  assertEquals(await continueSettledRun(ctx, target, SIGNAL), false);
  assertEquals(await continueSettledRun(ctx, target, SIGNAL), false);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((a) => a.action), ["workflow.auto_resume_skipped"]);
  assertStringIncludes(audit[0].detail ?? "", "reason=nested_run_unread");

  assertEquals(await continueSettledRun(ctx, target, SWEEP), false);
  assertEquals(audit.length, 1);
});

Deno.test("continueSettledRun: a signal leaves a parent alone while its nested run has not finished", async () => {
  const { workflows, parentRun, childRun, wait } =
    parentWaitingOnChildAndSignal(false);
  const { ctx, registry, audit, waits } = continuationHarness(workflows, [
    parentRun,
    childRun,
  ]);
  await waits.settle(
    acceptedOutcomeFor(wait, { verdict: "ship" }, { runId: parentRun.id }),
  );

  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: parentRun.workflowId, runId: parentRun.id },
      SIGNAL,
    ),
    false,
  );
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

async function registerWait(
  waits: InMemorySignalWaitStore,
  run: WorkflowRun,
  wait: SignalWait,
): Promise<void> {
  await waits.register(
    registrationOf(
      {
        workflowId: run.workflowId,
        workflowName: run.workflowName,
        runId: run.id,
        jobName: "main",
        stepName: "review",
      },
      wait,
      new Date(),
    ),
  );
}

Deno.test("continueSettledRun: settles a registered wait past its deadline as timed out, and launches the run", async () => {
  const workflow = waitingWorkflow();
  const { run, wait } = makeWaitingRun(workflow);
  const { ctx, registry, audit, waits } = continuationHarness([workflow], [
    run,
  ]);
  await registerWait(waits, run, wait);
  const target = { workflowId: workflow.id, runId: run.id };
  const deadline = wait.deadline.getTime();

  assertEquals(
    await continueSettledRun(ctx, target, SWEEP, () => deadline),
    false,
  );
  assertEquals(waits.outcomes.size, 0);
  assertEquals(audit, []);

  assertEquals(
    await continueSettledRun(ctx, target, SWEEP, () => deadline + 1),
    true,
  );
  const outcome = await waits.findOutcome(wait.id);
  assert(outcome.kind === "found");
  assertEquals(outcome.record.kind, "timed_out");
  assertEquals(registry.registered.map((r) => r.runId), [run.id]);
  assertEquals(audit[0].action, "workflow.auto_resume");
  assertStringIncludes(audit[0].detail ?? "", "cause=sweep waitsTimedOut=1");
  await registry.registered[0].completion;
});

Deno.test("continueSettledRun: an expired wait is left alone when its registration is gone or its workflow is not resumed by serve", async () => {
  const unregistered = waitingWorkflow();
  const policyOff = Workflow.create({
    name: "manual",
    autoResume: false,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(60, WAIT_SCHEMA),
          }),
        ],
      }),
    ],
  });
  const gone = makeWaitingRun(unregistered);
  const manual = makeWaitingRun(policyOff);
  const { ctx, registry, audit, waits } = continuationHarness(
    [unregistered, policyOff],
    [gone.run, manual.run],
  );
  await registerWait(waits, manual.run, manual.wait);
  const late = () => gone.wait.deadline.getTime() + 60_000;

  for (const { run } of [gone, manual]) {
    assertEquals(
      await continueSettledRun(
        ctx,
        { workflowId: run.workflowId, runId: run.id },
        SWEEP,
        late,
      ),
      false,
    );
  }
  assertEquals(waits.outcomes.size, 0);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

Deno.test("continueSettledRun: launches an approved run whose auto-resume launch was lost", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = continuationHarness([workflow], [run]);

  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: workflow.id, runId: run.id },
      { kind: "signal", principalId: "user:ada", takeover: false },
    ),
    true,
  );
  assertEquals(registry.registered[0].principalId, "user:ada");
  await registry.registered[0].completion;
});

Deno.test("continueSettledRun: a recovered run is left for the resume its recovery asked for", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  run.resumeFromSuspended({ pid: 1 });
  run.getJob("main")!.getStep("deploy")!.start();
  run.interrupt("server_crash");
  run.resetUnknownStepsForRecovery();
  const { ctx, registry, audit } = continuationHarness([workflow], [run]);
  const target = { workflowId: workflow.id, runId: run.id };

  for (const takeover of [true, false]) {
    assertEquals(
      await continueSettledRun(ctx, target, { ...SWEEP, takeover }),
      false,
    );
  }
  assertEquals(
    await continueSettledRun(
      ctx,
      target,
      { kind: "signal", principalId: "user:ada", takeover: false },
    ),
    false,
  );
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

Deno.test("continueSettledRun: a run whose policy is off is left alone without a word", async () => {
  const workflow = waitingWorkflow(false);
  const { run, wait } = makeWaitingRun(workflow);
  const { ctx, registry, audit, waits } = continuationHarness([workflow], [
    run,
  ]);
  await waits.settle(
    acceptedOutcomeFor(wait, { verdict: "ship" }, { runId: run.id }),
  );
  const target = { workflowId: workflow.id, runId: run.id };

  for (let pass = 0; pass < 3; pass++) {
    assertEquals(await continueSettledRun(ctx, target, SWEEP), false);
  }
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

Deno.test("continueSettledRun: a suspension another holder has is left alone without a word", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const other = serveHolder("other");
  for (const liveness of ["alive", "unknown", "dead"] as const) {
    const { ctx, registry, audit, claims } = continuationHarness(
      [workflow],
      [run],
      serveHolder("a"),
      { [other]: liveness },
    );
    await claims.create({
      runId: run.id,
      suspensionKey: await suspensionKeyOf(run),
      generation: 1,
      holder: other,
      claimedAt: new Date().toISOString(),
    });

    assertEquals(
      await continueSettledRun(
        ctx,
        { workflowId: workflow.id, runId: run.id },
        SWEEP,
      ),
      false,
      liveness,
    );
    assertEquals(registry.registered.length, 0);
    assertEquals(audit, []);
  }
});

Deno.test("continueSettledRun: a dead holder's suspension is launched only by a pass told its records are current", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const dead = serveHolder("dead");
  const { ctx, registry, claims } = continuationHarness(
    [workflow],
    [run],
    serveHolder("a"),
    { [dead]: "dead" },
  );
  await claims.create({
    runId: run.id,
    suspensionKey: await suspensionKeyOf(run),
    generation: 1,
    holder: dead,
    claimedAt: new Date().toISOString(),
  });

  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: workflow.id, runId: run.id },
      { ...SWEEP, takeover: true },
    ),
    true,
  );
  await registry.registered[0].completion;
});

Deno.test("continueSettledRun: never continues a run that waits on a nested run", async () => {
  const { parent, child } = nestedWorkflows(true);
  const { parentRun, childRun } = settledPair(parent, child);
  const { ctx, registry, audit } = continuationHarness([parent, child], [
    parentRun,
    childRun,
  ]);

  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: parent.id, runId: parentRun.id },
      { ...SWEEP, takeover: true },
    ),
    false,
  );
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

Deno.test("continueSettledRun: starts nothing once shutdown began", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = continuationHarness([workflow], [run]);
  registry.beginDraining();

  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: workflow.id, runId: run.id },
      SWEEP,
    ),
    false,
  );
  assertEquals(registry.registered.length, 0);
});

Deno.test("autoResumeParentAfterChild: a parent that waits for a signal of its own continues only once that wait has an outcome", async () => {
  const child = nestedWorkflows(true).child;
  const parent = Workflow.create({
    name: "parent",
    autoResume: true,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "call-child", task: StepTask.workflow("child") }),
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(60, WAIT_SCHEMA),
          }),
        ],
      }),
    ],
  });
  const { parentRun, childRun } = settledPair(parent, child);
  const review = parentRun.getJob("main")!.getStep("review")!;
  review.start();
  const wait = SignalWait.open(WAIT_SCHEMA, 60, new Date());
  review.waitForSignal(wait);
  const { ctx, registry, waits } = continuationHarness([parent, child], [
    parentRun,
    childRun,
  ]);
  const link = { workflowId: child.id, runId: childRun.id };

  assertEquals(
    await autoResumeParentAfterChild(ctx, link, subject, "signal"),
    false,
  );
  assertEquals(registry.registered.length, 0);

  await waits.settle(
    acceptedOutcomeFor(wait, { verdict: "ship" }, { runId: parentRun.id }),
  );
  assertEquals(
    await autoResumeParentAfterChild(ctx, link, subject, "signal"),
    true,
  );
  assertEquals(registry.registered.map((r) => r.runId), [parentRun.id]);
  await registry.registered[0].completion;
});

Deno.test("autoResumeParentAfterChild: a parent whose own wait was cancelled is never resumed", async () => {
  const child = nestedWorkflows(true).child;
  const parent = Workflow.create({
    name: "parent",
    autoResume: true,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "call-child", task: StepTask.workflow("child") }),
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(60, WAIT_SCHEMA),
          }),
        ],
      }),
    ],
  });
  const { parentRun, childRun } = settledPair(parent, child);
  const review = parentRun.getJob("main")!.getStep("review")!;
  review.start();
  const wait = SignalWait.open(WAIT_SCHEMA, 60, new Date());
  review.waitForSignal(wait);
  const { ctx, registry, waits } = continuationHarness([parent, child], [
    parentRun,
    childRun,
  ]);
  await waits.settle(
    unsignalledOutcomeFor(wait, "cancelled", { runId: parentRun.id }),
  );

  assertEquals(
    await autoResumeParentAfterChild(
      ctx,
      { workflowId: child.id, runId: childRun.id },
      subject,
      "signal",
    ),
    false,
  );
  assertEquals(registry.registered.length, 0);
});

Deno.test("autoResumeParentAfterChild: after a signal the subject must hold signal on the parent", async () => {
  const { parent, child } = nestedWorkflows(true);
  const { parentRun, childRun } = settledPair(parent, child);
  const { ctx, registry, audit } = nestedHarness(
    [parent, child],
    [parentRun, childRun],
    "token",
  );

  assertEquals(
    await autoResumeParentAfterChild(
      ctx,
      { workflowId: child.id, runId: childRun.id },
      subject,
      "signal",
    ),
    false,
  );
  assertEquals(registry.registered.length, 0);
  assertStringIncludes(audit[0].detail ?? "", "reason=not_authorized");
});

Deno.test("startDetachedResume: a run no longer suspended is a lost race only for the continuation of a settled run", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  run.endAsCancelled();
  const { ctx, registry } = continuationHarness([workflow], [run]);
  const request = {
    workflowIdOrName: workflow.id,
    byId: true,
    expectedName: workflow.name,
    runId: run.id,
    suspendedOnly: true,
    principalId: null,
  };

  const asked = await startDetachedResume(ctx, registry, request);
  assertEquals(asked.ok ? "" : asked.code, "workflow_resume_failed");
  const automatic = await startDetachedResume(ctx, registry, {
    ...request,
    continuation: { kind: "automatic", takeover: false },
    lostRaceIsOrdinary: true,
  });
  assertEquals(automatic.ok ? "" : automatic.code, RUN_NOT_SUSPENDED_CODE);
  assertEquals(registry.registered.length, 0);
});

Deno.test("continueSettledRun: a run a peer resumed between the look and the launch is left alone without a word", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry, audit } = continuationHarness([workflow], [run]);
  // The launcher reads the run, then the resume reads it again: by then a
  // peer has taken it.
  const runRepo = ctx.repoContext.workflowRunRepo as unknown as {
    findById: (workflowId: string, runId: string) => Promise<WorkflowRun>;
  };
  const findById = runRepo.findById;
  let reads = 0;
  runRepo.findById = (workflowId, runId) => {
    if (++reads === 2) run.endAsCancelled();
    return findById(workflowId, runId);
  };

  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: workflow.id, runId: run.id },
      { ...SWEEP, takeover: true },
    ),
    false,
  );
  assertEquals(reads, 2);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

Deno.test("continueSettledRun: claims that cannot be read leave the run suspended and are audited once", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry, audit, claims } = continuationHarness([workflow], [
    run,
  ]);
  claims.find = () => Promise.reject(new Error("permission denied"));
  const target = { workflowId: workflow.id, runId: run.id };

  for (let pass = 0; pass < 3; pass++) {
    assertEquals(
      await continueSettledRun(ctx, target, { ...SWEEP, takeover: true }),
      false,
    );
  }
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((a) => a.action), ["workflow.auto_resume_failed"]);
  assertStringIncludes(audit[0].detail ?? "", "code=claim_store_unavailable");
});

Deno.test("continueSettledRun: a claim a local command left behind is audited once, where the run records are current", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const target = { workflowId: workflow.id, runId: run.id };
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();

  for (
    const [claimedAt, takeover, audited] of [
      [minutesAgo(10), true, true],
      [minutesAgo(0), true, false],
      [minutesAgo(10), false, false],
    ] as const
  ) {
    const { ctx, registry, audit, claims } = continuationHarness(
      [workflow],
      [run],
    );
    await claims.create({
      runId: run.id,
      suspensionKey: await suspensionKeyOf(run),
      generation: 1,
      holder: "local:5b0c1f0e-6f0e-4c56-9c56-0d6c3f6f3a11",
      claimedAt,
    });

    for (let pass = 0; pass < 2; pass++) {
      assertEquals(
        await continueSettledRun(ctx, target, { ...SWEEP, takeover }),
        false,
      );
    }
    assertEquals(registry.registered.length, 0);
    assertEquals(
      audit.map((a) => a.action),
      audited ? ["workflow.auto_resume_skipped"] : [],
    );
    if (audited) {
      assertStringIncludes(
        audit[0].detail ?? "",
        "reason=held_by_local_command",
      );
    }
  }
});

Deno.test("noteParkedParent: names the parent only of a finished run its parent still waits on", async () => {
  const { parent, child } = nestedWorkflows(true);
  const { parentRun, childRun } = settledPair(parent, child);
  const { ctx } = continuationHarness([parent, child], [parentRun, childRun]);
  assertEquals(await noteParkedParent(ctx, childRun), true);
  assertEquals(await noteParkedParent(ctx, parentRun), false);

  const again = settledPair(parent, child);
  const waiting = WorkflowRun.create(child);
  waiting.recordParentRun({
    workflowId: parent.id,
    workflowName: parent.name,
    runId: again.parentRun.id,
    jobName: "main",
    stepName: "call-child",
    nestingDepth: 1,
    ancestorWorkflowNames: [parent.name],
  });
  waiting.start();
  waiting.suspend();
  const second = continuationHarness([parent, child], [
    again.parentRun,
    waiting,
  ]);
  assertEquals(await noteParkedParent(second.ctx, waiting), false);
});

Deno.test("continueSettledRun: a resume that fails and leaves the run suspended is tried again after a backoff that doubles, and reported once", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  // The harness has no datastore to resume against, so every launch fails
  // and the run stays suspended.
  const { ctx, registry, audit } = continuationHarness([workflow], [run]);
  const target = { workflowId: workflow.id, runId: run.id };
  let clock = 0;
  const attempt = () =>
    continueSettledRun(ctx, target, { ...SWEEP, takeover: true }, () => clock);
  const failedLaunches = async (count: number, wait: number) => {
    assertEquals(registry.registered.length, count);
    await waitFor(
      () => continuationRetryAt(registry, run.id) === clock + wait,
      `backoff after launch ${count}`,
    );
  };

  assertEquals(await attempt(), true);
  await failedLaunches(1, CONTINUATION_BACKOFF_BASE_MS);

  clock = CONTINUATION_BACKOFF_BASE_MS - 1;
  assertEquals(await attempt(), false);
  assertEquals(registry.registered.length, 1);

  clock = CONTINUATION_BACKOFF_BASE_MS;
  assertEquals(await attempt(), true);
  await failedLaunches(2, 2 * CONTINUATION_BACKOFF_BASE_MS);
  clock += 2 * CONTINUATION_BACKOFF_BASE_MS - 1;
  assertEquals(await attempt(), false);
  clock += 1;
  assertEquals(await attempt(), true);
  await failedLaunches(3, 4 * CONTINUATION_BACKOFF_BASE_MS);

  for (let i = 0; i < 12; i++) {
    clock += CONTINUATION_BACKOFF_MAX_MS;
    assertEquals(await attempt(), true, `attempt ${i}`);
    await failedLaunches(
      4 + i,
      Math.min(
        CONTINUATION_BACKOFF_BASE_MS * 2 ** (3 + i),
        CONTINUATION_BACKOFF_MAX_MS,
      ),
    );
  }
  assertEquals(
    continuationRetryAt(registry, run.id),
    clock + CONTINUATION_BACKOFF_MAX_MS,
  );

  assertEquals(audit.map((a) => a.action), [
    "workflow.auto_resume",
    "workflow.auto_resume_failed",
  ]);
});

Deno.test("continueSettledRun: a suspended copy of a run whose wait was cancelled is never continued", async () => {
  // What an instance holds after a peer cancelled the run: its own copy
  // still says suspended, and the wait's outcome says the run ended.
  const workflow = waitingWorkflow();
  const { run, wait } = makeWaitingRun(workflow);
  const { ctx, registry, audit, waits } = continuationHarness([workflow], [
    run,
  ]);
  await waits.settle(
    unsignalledOutcomeFor(wait, "cancelled", { runId: run.id }),
  );

  for (const takeover of [false, true]) {
    assertEquals(
      await continueSettledRun(
        ctx,
        { workflowId: workflow.id, runId: run.id },
        { ...SWEEP, takeover },
      ),
      false,
    );
  }
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

Deno.test("continueSettledRun: a suspension found held by another is not read again on every pass", async () => {
  const workflow = waitingWorkflow();
  const { run, wait } = makeWaitingRun(workflow);
  const other = serveHolder("other");
  const { ctx, registry, audit, waits, claims } = continuationHarness(
    [workflow],
    [run],
    serveHolder("a"),
    { [other]: "alive" },
  );
  await waits.settle(
    acceptedOutcomeFor(wait, { verdict: "ship" }, { runId: run.id }),
  );
  await claims.create({
    runId: run.id,
    suspensionKey: await suspensionKeyOf(run),
    generation: 1,
    holder: other,
    claimedAt: new Date().toISOString(),
  });
  let reads = 0;
  const findOutcome = waits.findOutcome.bind(waits);
  waits.findOutcome = (waitId) => {
    reads++;
    return findOutcome(waitId);
  };
  const find = claims.find.bind(claims);
  claims.find = (runId, suspensionKey) => {
    reads++;
    return find(runId, suspensionKey);
  };
  const target = { workflowId: workflow.id, runId: run.id };
  let clock = 0;
  const pass = (takeover: boolean) =>
    continueSettledRun(ctx, target, { ...SWEEP, takeover }, () => clock);

  assertEquals(await pass(false), false);
  assertEquals(reads, 2);
  clock = HELD_ELSEWHERE_RECHECK_MS - 1;
  assertEquals(await pass(false), false);
  assertEquals(reads, 2);
  clock = HELD_ELSEWHERE_RECHECK_MS;
  assertEquals(await pass(false), false);
  assertEquals(reads, 4);
  assertEquals(await pass(true), false);
  assertEquals(reads, 6);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

function withRunRecordCurrency(
  ctx: ConnectionContext,
  answer: () => Promise<boolean>,
): { asked: () => number } {
  let asked = 0;
  (ctx.repoContext as { runRecordCurrency?: unknown }).runRecordCurrency =
    () => {
      asked++;
      return answer();
    };
  return { asked: () => asked };
}

Deno.test("continueSettledRun: a copy of a run that differs from the datastore's is left alone without a word, and not compared on every pass", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry, audit } = continuationHarness([workflow], [run]);
  const remote = withRunRecordCurrency(ctx, () => Promise.resolve(false));
  const target = { workflowId: workflow.id, runId: run.id };
  let clock = 0;
  const pass = (takeover: boolean) =>
    continueSettledRun(ctx, target, { ...SWEEP, takeover }, () => clock);

  assertEquals(await pass(false), false);
  assertEquals(remote.asked(), 1);
  clock = HELD_ELSEWHERE_RECHECK_MS - 1;
  assertEquals(await pass(false), false);
  assertEquals(remote.asked(), 1);
  clock = HELD_ELSEWHERE_RECHECK_MS;
  assertEquals(await pass(false), false);
  assertEquals(remote.asked(), 2);
  assertEquals(await pass(true), false);
  assertEquals(remote.asked(), 3);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit, []);
});

Deno.test("continueSettledRun: a datastore that cannot be read leaves the run suspended and is audited once", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry, audit } = continuationHarness([workflow], [run]);
  const remote = withRunRecordCurrency(
    ctx,
    () => Promise.reject(new Error("offline")),
  );
  const target = { workflowId: workflow.id, runId: run.id };

  for (let pass = 0; pass < 3; pass++) {
    assertEquals(
      await continueSettledRun(ctx, target, { ...SWEEP, takeover: false }),
      false,
    );
  }
  assertEquals(remote.asked(), 3);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((a) => a.action), ["workflow.auto_resume_failed"]);
  assertStringIncludes(audit[0].detail ?? "", "code=run_record_unreadable");
});

Deno.test("continueSettledRun: a copy of a run that matches the datastore's is launched", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = continuationHarness([workflow], [run]);
  const remote = withRunRecordCurrency(ctx, () => Promise.resolve(true));

  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: workflow.id, runId: run.id },
      { ...SWEEP, takeover: false },
    ),
    true,
  );
  assertEquals(remote.asked(), 1);
  assertEquals(registry.registered.length, 1);
  await registry.registered[0].completion;
});

Deno.test("continueSettledRun: gives an open wait the pending signal of its key, and launches the run without timing anything out", async () => {
  const workflow = waitingWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const step = job.getStep("review")!;
  step.start();
  const opened = new Date();
  // a keyed wait with acceptEarly open over a signal its step never read: the
  // signaller stored it and stopped
  const wait = SignalWait.open(WAIT_SCHEMA, 60, opened, undefined, "verdict")
    .withEarly({
      generation: 1,
      overRelease: false,
      from: new Date(opened.getTime() - 10_000).toISOString(),
    });
  step.waitForSignal(wait);
  run.suspend();
  const { ctx, registry, audit, waits } = continuationHarness([workflow], [
    run,
  ]);
  await registerWait(waits, run, wait);
  const target = { workflowId: workflow.id, runId: run.id };
  const beforeDeadline = wait.deadline.getTime() - 1;

  assertEquals(
    await continueSettledRun(ctx, target, SWEEP, () => beforeDeadline),
    false,
  );
  await waits.createPendingRecord({
    kind: "pending",
    workflowId: workflow.id,
    key: "verdict",
    slot: 1,
    number: 1,
    receiptId: crypto.randomUUID(),
    receivedAt: opened.toISOString(),
    submittedBy: "camera",
    payload: { verdict: "ship" },
    acceptEarly: 10,
  });
  assertEquals(
    await continueSettledRun(ctx, target, SWEEP, () => beforeDeadline),
    true,
  );
  const outcome = await waits.findOutcome(wait.id);
  assert(outcome.kind === "found");
  assertEquals(outcome.record.kind, "accepted");
  assertEquals(registry.registered.map((r) => r.runId), [run.id]);
  assertEquals((audit[0].detail ?? "").includes("waitsTimedOut"), false);
  await registry.registered[0].completion;
});

Deno.test("autoResumeAfterApproval: on a v3 serve a member's run is left for its owner; a run serve drives resumes (swamp-club#4245)", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const member = makeApprovedRun(workflow);
  const harness = makeHarness(workflow, member);
  (harness.ctx.repoContext as { takesForwardedRunRecords?: boolean })
    .takesForwardedRunRecords = true;
  assertEquals(
    await ownerResumesRun(harness.ctx, outcomeFor(member)),
    true,
  );
  assertEquals(
    await autoResumeAfterApproval(
      harness.ctx,
      outcomeFor(member),
      "user:approver",
    ),
    false,
  );
  assertEquals(harness.registry.registered.length, 0);

  const driven = WorkflowRun.create(workflow);
  driven.start(1, "team-node-2");
  const job = driven.getJob("main")!;
  job.start();
  const gate = job.getStep("gate")!;
  gate.start();
  gate.waitForApproval();
  driven.suspend();
  gate.succeed();
  const serve = makeHarness(workflow, driven);
  (serve.ctx.repoContext as { takesForwardedRunRecords?: boolean })
    .takesForwardedRunRecords = true;
  assertEquals(await ownerResumesRun(serve.ctx, outcomeFor(driven)), false);
  assertEquals(
    await autoResumeAfterApproval(
      serve.ctx,
      outcomeFor(driven),
      "user:approver",
    ),
    true,
  );
});

Deno.test("ownerResumesRun: a partly approved member-driven run is still its owner's to resume, and serve does not auto-resume it (swamp-club#4290)", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const member = makeApprovedRun(workflow);
  const harness = makeHarness(workflow, member);
  (harness.ctx.repoContext as { takesForwardedRunRecords?: boolean })
    .takesForwardedRunRecords = true;
  assertEquals(
    await ownerResumesRun(harness.ctx, outcomeFor(member, false)),
    true,
  );
  assertEquals(
    await autoResumeAfterApproval(
      harness.ctx,
      outcomeFor(member, false),
      "user:approver",
    ),
    false,
  );
  assertEquals(harness.registry.registered.length, 0);

  const local = makeHarness(workflow, member);
  assertEquals(
    await ownerResumesRun(local.ctx, outcomeFor(member, false)),
    false,
  );
});

Deno.test("continueSettledRun: on a v3 serve the sweep and a signal leave a member's run alone (swamp-club#4245)", async () => {
  const workflow = makeWorkflow({ autoResume: true });
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = makeHarness(workflow, run);
  (ctx.repoContext as { takesForwardedRunRecords?: boolean })
    .takesForwardedRunRecords = true;
  assertEquals(
    await continueSettledRun(
      ctx,
      { workflowId: run.workflowId, runId: run.id },
      { kind: "sweep", principalId: null, takeover: false },
    ),
    false,
  );
  assertEquals(registry.registered.length, 0);
});

Deno.test("serveMayActOnRun: only where members forward records is a run's state a report", () => {
  const ctx = (takes: boolean) =>
    ({
      repoContext: { takesForwardedRunRecords: takes },
    }) as unknown as ConnectionContext;
  const member = { triggeringPrincipal: undefined, instanceId: undefined };
  assertEquals(serveMayActOnRun(ctx(false), member), true);
  assertEquals(serveMayActOnRun(ctx(true), member), false);
  assertEquals(
    serveMayActOnRun(ctx(true), { ...member, instanceId: "node" }),
    true,
  );
});

Deno.test("autoResumeParentAfterChild: on a v3 serve a member's report of a child ending, or a member-driven parent, moves nothing (swamp-club#4245)", async () => {
  const parentId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const child = (instanceId?: string) =>
    WorkflowRun.fromData({
      id: childId,
      workflowId,
      workflowName: "child",
      status: "succeeded",
      tags: {},
      ...(instanceId === undefined ? {} : { instanceId }),
      parentRun: {
        workflowId,
        workflowName: "parent",
        runId: parentId,
        jobName: "main",
        stepName: "call",
        nestingDepth: 1,
        ancestorWorkflowNames: ["parent"],
      },
      jobs: [],
    } as never);
  const parent = WorkflowRun.fromData({
    id: parentId,
    workflowId,
    workflowName: "parent",
    status: "suspended",
    tags: {},
    jobs: [{
      jobName: "main",
      status: "running",
      steps: [{
        stepName: "call",
        status: "waiting_approval",
        nestedRun: { workflowId, workflowName: "child", runId: childId },
      }],
    }],
  } as never);
  const attempt = async (reported: WorkflowRun) => {
    const reads: string[] = [];
    const registry = new RecordingRegistry();
    const ctx = {
      activeRunRegistry: registry,
      repoContext: {
        takesForwardedRunRecords: true,
        workflowRepo: {},
        workflowRunRepo: {
          findById: (_workflow: string, runId: string) => {
            reads.push(runId);
            return Promise.resolve(runId === childId ? reported : parent);
          },
        },
      },
    } as unknown as ConnectionContext;
    const moved = await autoResumeParentAfterChild(
      ctx,
      { workflowId, runId: childId },
      { principal: null } as never,
    );
    return { moved, reads, registered: registry.registered.length };
  };
  // A member's child: nothing past the child is even read.
  assertEquals(await attempt(child()), {
    moved: false,
    reads: [childId],
    registered: 0,
  });
  // A child serve drove, whose parent a member drives: it reads the parent, and
  // stops there.
  const driven = await attempt(child("team-node"));
  assertEquals(driven.moved, false);
  assertEquals(driven.registered, 0);
  assert(driven.reads.includes(parentId));
});

const SELF_APPROVAL_POLICY = {
  decisionService: new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        { effect: "allow" as const, id: "allow" },
        {
          effect: "deny" as const,
          id: "deny",
          condition: "principal.sub == run.initiator.sub",
        },
      ].map((g) => ({
        subject: { kind: "user" as const, name: "approver" },
        actions: ["approve" as const],
        resource: { kind: "workflow" as const, pattern: "*" },
        state: "active" as const,
        source: "method" as const,
        createdBy: { kind: "user" as const, id: "admin" },
        createdAt: "2026-01-01T00:00:00Z",
        ...g,
      })),
      [],
      createConditionEvaluator(),
    ),
  ),
};

function withLiveToken(ctx: ConnectionContext): void {
  const record = {
    name: "t",
    state: "active",
    principalId: "user:approver",
    principalEmail: "a@example.com",
    collectives: [],
    groups: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    vaultName: "_token-secrets",
    secretKey: "server-token-t",
  };
  Object.assign(ctx.repoContext, {
    definitionRepo: { findByName: () => Promise.resolve({ id: "d" }) },
    unifiedDataRepo: {
      getContent: () =>
        Promise.resolve(new TextEncoder().encode(JSON.stringify(record))),
    },
  });
  Object.assign(ctx, { policySnapshotLoader: SELF_APPROVAL_POLICY });
}

const tokenSubject = {
  principal: { kind: "user" as const, id: "approver" },
  token: {
    name: "t",
    createdAt: "2026-01-01T00:00:00.000Z",
    principalId: "user:approver",
  },
};

for (
  const [label, initiatedBy, launches] of [
    ["someone else's", "user:alice", true],
    ["the approver's own", "user:approver", false],
    ["an initiator-less", undefined, false],
  ] as const
) {
  Deno.test(`autoResumeParentAfterChild: a self-approval deny is decided on ${label} parent run`, async () => {
    const { parent, child } = nestedWorkflows(true);
    const pair = settledPair(parent, child);
    const parentRun = WorkflowRun.fromData({
      ...pair.parentRun.toData(),
      initiatedBy,
    });
    const childRun = WorkflowRun.fromData({
      ...pair.childRun.toData(),
      initiatedBy,
    });
    const { ctx, registry, audit } = nestedHarness(
      [parent, child],
      [parentRun, childRun],
      "token",
    );
    withLiveToken(ctx);
    const launched = await autoResumeParentAfterChild(
      ctx,
      { workflowId: child.id, runId: childRun.id },
      tokenSubject,
    );
    assertEquals(launched, launches);
    assertEquals(registry.registered.length, launches ? 1 : 0);
    if (!launches) {
      assertStringIncludes(audit[0].detail ?? "", "reason=not_authorized");
    }
  });
}

Deno.test("autoResumeParentAfterChild: a resume by the initiator is judged on run, not as an approver", async () => {
  const { parent, child } = nestedWorkflows(true);
  const pair = settledPair(parent, child);
  const initiatedBy = "user:approver";
  const parentRun = WorkflowRun.fromData({
    ...pair.parentRun.toData(),
    initiatedBy,
  });
  const childRun = WorkflowRun.fromData({
    ...pair.childRun.toData(),
    initiatedBy,
  });
  const { ctx, registry } = nestedHarness(
    [parent, child],
    [parentRun, childRun],
    "token",
  );
  withLiveToken(ctx);
  const shared = {
    subject: { kind: "user" as const, name: "approver" },
    resource: { kind: "workflow" as const, pattern: "*" },
    state: "active" as const,
    source: "method" as const,
    createdBy: { kind: "user" as const, id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
  Object.assign(ctx, {
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(
          [
            {
              ...shared,
              id: "allow",
              effect: "allow" as const,
              actions: ["run" as const],
            },
            {
              ...shared,
              id: "deny",
              effect: "deny" as const,
              actions: ["approve" as const],
              condition: "principal.sub == run.initiator.sub",
            },
          ],
          [],
          createConditionEvaluator(),
        ),
      ),
    },
  });
  const launched = await autoResumeParentAfterChild(
    ctx,
    { workflowId: child.id, runId: childRun.id },
    tokenSubject,
    "run",
  );
  assertEquals(launched, true);
  assertEquals(registry.registered.length, 1);
});

Deno.test("startDetachedResume: a run bound to a delegation that has ended is refused before any step", async () => {
  const workflow = makeWorkflow();
  const run = makeApprovedRun(workflow);
  const id = "0b9f6f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  run.recordTriggeringPrincipal({
    kind: "user",
    id: "pat",
    tokenBinding: {
      name: `delegation:${id}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:pat",
    },
    membership: { localGroups: [], idpGroups: [], collectives: [] },
  });
  for (const standing of ["ended", "unknown"]) {
    const { ctx, registry } = makeHarness(workflow, run);
    (ctx as { delegationDirectory?: unknown }).delegationDirectory = {
      standingOf: () => ({ kind: standing }),
    };
    const result = await startDetachedResume(ctx, registry, {
      workflowIdOrName: "gated",
      runId: run.id,
      principalId: null,
    });
    assertEquals(result.ok, false, standing);
    if (!result.ok) assertEquals(result.refusal, "refused");
    assertEquals(registry.registered.length, 0);
  }
});

Deno.test("startDetachedResume: a run bound to a delegation whose person is no longer admitted is refused", async () => {
  const workflow = makeWorkflow();
  const run = makeApprovedRun(workflow);
  const id = "0b9f6f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  run.recordTriggeringPrincipal({
    kind: "user",
    id: "pat",
    tokenBinding: {
      name: `delegation:${id}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:pat",
    },
    membership: { localGroups: [], idpGroups: [], collectives: [] },
  });
  const { ctx, registry } = makeHarness(workflow, run);
  (ctx as { delegationDirectory?: unknown }).delegationDirectory = {
    standingOf: () => ({ kind: "standing" }),
    recordOf: () => ({ person: { sub: "pat", collectives: [] } }),
  };
  ctx.tokenAdmission = {
    serverToken: () => Promise.resolve({ admitted: false, reason: "test" }),
    delegation: () => ({ admitted: false, reason: "test" }),
  };
  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: "gated",
    runId: run.id,
    principalId: null,
  });
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.refusal, "refused");
  assertEquals(registry.registered.length, 0);
});

Deno.test("startDetachedResume: serve's own continuation of an interrupted run keeps the ended-delegation refusal", async () => {
  const workflow = makeWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start(1, "serve-gone");
  run.getJob("main")!.start();
  run.getJob("main")!.getStep("gate")!.start();
  run.interrupt("server_crash");
  run.recordTriggeringPrincipal({
    kind: "user",
    id: "pat",
    tokenBinding: {
      name: "delegation:0b9f6f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:pat",
    },
    membership: { localGroups: [], idpGroups: [], collectives: [] },
  });
  const { ctx, registry } = makeHarness(workflow, run);
  (ctx.repoContext.workflowRepo as { findById: unknown }).findById = () =>
    Promise.resolve(workflow);
  (ctx as { delegationDirectory?: unknown }).delegationDirectory = {
    standingOf: () => ({ kind: "ended" }),
  };
  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: workflow.id,
    byId: true,
    runId: run.id,
    recoverInterrupted: { holder: serveHolder("a") },
    principalId: null,
  });
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.refusal, "refused");
  assertEquals(registry.registered.length, 0);
});

Deno.test("startDetachedResume: serve's own continuation refuses a run no longer interrupted without registering it", async () => {
  const workflow = makeWorkflow();
  const run = makeApprovedRun(workflow);
  const { ctx, registry } = makeHarness(workflow, run);
  (ctx.repoContext.workflowRepo as { findById: unknown }).findById = () =>
    Promise.resolve(workflow);
  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: workflow.id,
    byId: true,
    runId: run.id,
    recoverInterrupted: { holder: serveHolder("a") },
    principalId: null,
    lostRaceIsOrdinary: true,
  });
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.code, RUN_NOT_SUSPENDED_CODE);
  assertEquals(registry.registered.length, 0);
});

Deno.test("startDetachedResume: serve's own continuation refuses a workflow renamed since the verdict", async () => {
  const workflow = makeWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start(1, "serve-gone");
  run.interrupt("server_crash");
  const { ctx, registry } = makeHarness(workflow, run);
  (ctx.repoContext.workflowRepo as { findById: unknown }).findById = () =>
    Promise.resolve(workflow);
  const result = await startDetachedResume(ctx, registry, {
    workflowIdOrName: workflow.id,
    byId: true,
    expectedName: "renamed",
    runId: run.id,
    recoverInterrupted: { holder: serveHolder("a") },
    principalId: null,
  });
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.refusal, "not_found");
  assertEquals(registry.registered.length, 0);
});

async function captureResumeLogs(
  fn: () => Promise<void>,
): Promise<LogRecord[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "resume"],
        lowestLevel: "info",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
    await initializeLogging({ _reset: true });
  }
  return records;
}

function saying(records: LogRecord[], text: string): LogRecord[] {
  return records.filter((r) => String(r.rawMessage).includes(text));
}

const PARKED_AFTER_TIMEOUT = "has a wait of its own that timed out";

Deno.test("continueSettledRun: the sweep settles the expired wait of a parent whose nested run finished, does not move it past the child, and names the resume command once a suspension", async () => {
  const { workflows, parentRun, childRun, wait } =
    parentWaitingOnChildAndSignal(true);
  const { ctx, registry, audit, waits } = continuationHarness(workflows, [
    parentRun,
    childRun,
  ]);
  await registerWait(waits, parentRun, wait);
  const target = { workflowId: parentRun.workflowId, runId: parentRun.id };
  const deadline = wait.deadline.getTime();

  const logs = await captureResumeLogs(async () => {
    assertEquals(
      await continueSettledRun(ctx, target, SWEEP, () => deadline),
      false,
    );
    assertEquals(waits.outcomes.size, 0);
    for (let pass = 0; pass < 3; pass++) {
      assertEquals(
        await continueSettledRun(ctx, target, SWEEP, () => deadline + 1),
        false,
      );
    }
  });
  const outcome = await waits.findOutcome(wait.id);
  assert(outcome.kind === "found");
  assertEquals(outcome.record.kind, "timed_out");
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((a) => a.action), ["workflow.auto_resume_skipped"]);
  assertStringIncludes(audit[0].detail ?? "", "reason=nested_run");
  assertEquals(
    saying(logs, PARKED_AFTER_TIMEOUT).length,
    1,
  );
});

Deno.test("continueSettledRun: the sweep settles the expired wait of a parent whose nested run has not finished, and names the parent only once the child ends", async () => {
  const { workflows, parentRun, childRun, wait } =
    parentWaitingOnChildAndSignal(false);
  const { ctx, registry, audit, waits } = continuationHarness(workflows, [
    parentRun,
    childRun,
  ]);
  await registerWait(waits, parentRun, wait);
  const target = { workflowId: parentRun.workflowId, runId: parentRun.id };
  const late = () => wait.deadline.getTime() + 1;

  assertEquals(await continueSettledRun(ctx, target, SWEEP, late), false);
  const outcome = await waits.findOutcome(wait.id);
  assert(outcome.kind === "found");
  assertEquals(outcome.record.kind, "timed_out");
  assertEquals(audit, []);

  const childJob = childRun.getJob("child-job")!;
  childJob.getStep("gate")!.succeed();
  childJob.succeed();
  childRun.complete();

  assertEquals(await continueSettledRun(ctx, target, SWEEP, late), false);
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((a) => a.action), ["workflow.auto_resume_skipped"]);
  assertStringIncludes(audit[0].detail ?? "", "reason=nested_run");
});

Deno.test("continueSettledRun: a signal continues a parent past its finished nested run once its other wait timed out", async () => {
  const { workflows, parentRun, childRun, wait } =
    parentWaitingOnChildAndSignal(true);
  const { ctx, registry, audit, waits } = continuationHarness(workflows, [
    parentRun,
    childRun,
  ]);
  await waits.settle(
    unsignalledOutcomeFor(wait, "timed_out", { runId: parentRun.id }),
  );
  const target = { workflowId: parentRun.workflowId, runId: parentRun.id };

  assertEquals(await continueSettledRun(ctx, target, SIGNAL), true);
  assertEquals(registry.registered.map((r) => r.runId), [parentRun.id]);
  assertEquals(audit[0].action, "workflow.auto_resume");
  await registry.registered[0].completion;
});

Deno.test("continueSettledRun: the sweep names a timed out parent whose nested run record is not here, once a suspension", async () => {
  const { workflows, parentRun, wait } = parentWaitingOnChildAndSignal(true);
  const { ctx, registry, audit, waits } = continuationHarness(workflows, [
    parentRun,
  ]);
  await registerWait(waits, parentRun, wait);
  const target = { workflowId: parentRun.workflowId, runId: parentRun.id };
  const late = () => wait.deadline.getTime() + 1;

  const logs = await captureResumeLogs(async () => {
    for (let pass = 0; pass < 3; pass++) {
      assertEquals(await continueSettledRun(ctx, target, SWEEP, late), false);
    }
  });
  assertEquals(registry.registered.length, 0);
  assertEquals(audit.map((a) => a.action), ["workflow.auto_resume_skipped"]);
  assertStringIncludes(audit[0].detail ?? "", "reason=nested_run_unread");
  assertEquals(saying(logs, "cannot read").length, 1);
  assertEquals(
    saying(logs, PARKED_AFTER_TIMEOUT).length,
    0,
  );
});

Deno.test("continueSettledRun: a timed out parent is not named from a copy a peer has moved on from", async () => {
  const other = serveHolder("other");
  for (const childHere of [true, false]) {
    for (const moved of ["claimed", "behind"] as const) {
      const { workflows, parentRun, childRun, wait } =
        parentWaitingOnChildAndSignal(true);
      const { ctx, registry, audit, waits, claims } = continuationHarness(
        workflows,
        childHere ? [parentRun, childRun] : [parentRun],
        serveHolder("a"),
        { [other]: "alive" },
      );
      await registerWait(waits, parentRun, wait);
      const remote = withRunRecordCurrency(
        ctx,
        () => Promise.resolve(moved !== "behind"),
      );
      if (moved === "claimed") {
        await claims.create({
          runId: parentRun.id,
          suspensionKey: await suspensionKeyOf(parentRun),
          generation: 1,
          holder: other,
          claimedAt: new Date().toISOString(),
        });
      }
      const target = { workflowId: parentRun.workflowId, runId: parentRun.id };
      const late = () => wait.deadline.getTime() + 1;
      const label = `${moved} childHere=${childHere}`;

      const logs = await captureResumeLogs(async () => {
        for (const takeover of [false, false, true]) {
          assertEquals(
            await continueSettledRun(ctx, target, { ...SWEEP, takeover }, late),
            false,
            label,
          );
        }
      });
      assertEquals(saying(logs, "swamp workflow resume"), [], label);
      assertEquals(audit, [], label);
      assertEquals(registry.registered.length, 0, label);
      assertEquals(remote.asked(), moved === "behind" ? 2 : 0, label);
    }
  }
});

Deno.test("continueSettledRun: the command logged for a timed out parent names the workflow as it is now and the server to ask", async () => {
  const bound = { host: "127.0.0.1", port: 9090 };
  for (
    const [options, server] of [
      [bound, "http://127.0.0.1:9090"],
      [{ ...bound, host: "0.0.0.0" }, "http://127.0.0.1:9090"],
      [{ ...bound, host: "::" }, "http://[::1]:9090"],
      [{ ...bound, host: "[::]" }, "http://[::1]:9090"],
      [{ ...bound, host: "[::1]" }, "http://[::1]:9090"],
      [
        { ...bound, certFile: "c.pem", keyFile: "k.pem" },
        "https://127.0.0.1:9090",
      ],
      [{ ...bound, address: "https://swamp.test" }, "https://swamp.test"],
      [{ ...bound, port: 0 }, "<server>"],
    ] as const
  ) {
    for (const childHere of [true, false]) {
      const { workflows, parentRun, childRun, wait } =
        parentWaitingOnChildAndSignal(true);
      const renamed = Workflow.fromData({
        ...workflows[0].toData(),
        name: "renamed-parent",
      });
      const { ctx, waits } = continuationHarness(
        [renamed, workflows[1]],
        childHere ? [parentRun, childRun] : [parentRun],
      );
      ctx.serveOptions = {
        autoResume: false,
        ...options,
      } as MergedServeOptions;
      await registerWait(waits, parentRun, wait);

      const logs = await captureResumeLogs(async () => {
        await continueSettledRun(
          ctx,
          { workflowId: parentRun.workflowId, runId: parentRun.id },
          SWEEP,
          () => wait.deadline.getTime() + 1,
        );
      });
      const named = saying(
        logs,
        "swamp workflow resume {workflow} --run {runId} --server {server}",
      );
      assertEquals(named.map((r) => r.properties), [{
        runId: parentRun.id,
        workflow: "renamed-parent",
        server,
      }]);
    }
  }
});
