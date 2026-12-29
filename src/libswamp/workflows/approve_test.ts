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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  workflowApprove,
  type WorkflowApproveDeps,
  type WorkflowApproveEvent,
} from "./approve.ts";
import {
  workflowReject,
  type WorkflowRejectDeps,
  type WorkflowRejectEvent,
} from "./reject.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { cancelAndSettle } from "../../domain/workflows/abort_settlement.ts";
import {
  unclaimedRuns,
  type WorkflowRunClaims,
} from "../../domain/workflows/run_claim.ts";
import { SignalWait } from "../../domain/workflows/signal_wait.ts";

function rejectDeps(deps: WorkflowApproveDeps): WorkflowRejectDeps {
  return { ...deps, findEvaluatedWorkflow: () => Promise.resolve(null) };
}

function makeWorkflow(gateNames: string[], name = "gated"): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          ...gateNames.map((name) =>
            Step.create({
              name,
              task: StepTask.manualApproval(`Approve ${name}`),
            })
          ),
          Step.create({
            name: "deploy",
            task: StepTask.model("deployer", "run"),
          }),
        ],
      }),
    ],
  });
}

function suspendAtGates(workflow: Workflow, gateNames: string[]): WorkflowRun {
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  for (const name of gateNames) {
    const step = job.getStep(name)!;
    step.start();
    step.waitForApproval();
  }
  run.suspend();
  return run;
}

function makeDeps(workflow: Workflow, run: WorkflowRun): WorkflowApproveDeps {
  return {
    runClaims: unclaimedRuns,
    workflowRepo: {
      findByName: (name: string) =>
        Promise.resolve(name === workflow.name ? workflow : null),
      findById: () => Promise.resolve(null),
    } as unknown as WorkflowApproveDeps["workflowRepo"],
    runRepo: {
      findById: () => Promise.resolve(run),
      findAllByWorkflowId: () => Promise.resolve([run]),
      save: () => Promise.resolve(),
    } as unknown as WorkflowApproveDeps["runRepo"],
  };
}

async function approve(
  deps: WorkflowApproveDeps,
  stepName: string,
): Promise<WorkflowApproveEvent | undefined> {
  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: "gated",
      stepName,
      decidedBy: "approver",
    }),
  );
  return events.at(-1);
}

Deno.test("workflowApprove: reports allGatesDecided when the last gate is approved", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);

  const last = await approve(makeDeps(workflow, run), "gate");

  assertEquals(last?.kind, "completed");
  if (last?.kind === "completed") {
    assertEquals(last.data.allGatesDecided, true);
    assertEquals(last.data.pendingGates, undefined);
    assertEquals(last.data.runId, run.id);
    assertEquals(last.data.workflowName, "gated");
  }
});

Deno.test("workflowApprove: reports allGatesDecided false while a sibling gate still waits", async () => {
  const workflow = makeWorkflow(["gate-a", "gate-b"]);
  const run = suspendAtGates(workflow, ["gate-a", "gate-b"]);
  const deps = makeDeps(workflow, run);

  const first = await approve(deps, "gate-a");
  assertEquals(first?.kind, "completed");
  if (first?.kind === "completed") {
    assertEquals(first.data.allGatesDecided, false);
    assertEquals(first.data.pendingGates, {
      approvals: [{ jobName: "main", stepName: "gate-b" }],
      signalWaits: [],
      nestedRuns: [],
    });
  }

  const second = await approve(deps, "gate-b");
  assertEquals(second?.kind, "completed");
  if (second?.kind === "completed") {
    assertEquals(second.data.allGatesDecided, true);
  }
});

function makeCollidingDeps(): {
  deps: WorkflowApproveDeps;
  target: Workflow;
  targetRun: WorkflowRun;
  impostorRun: WorkflowRun;
  savedFor: string[];
} {
  const target = makeWorkflow(["gate"]);
  const impostor = makeWorkflow(["gate"], target.id);
  const targetRun = suspendAtGates(target, ["gate"]);
  const impostorRun = suspendAtGates(impostor, ["gate"]);
  const workflows = [target, impostor];
  const runs = new Map<string, WorkflowRun>([
    [target.id, targetRun],
    [impostor.id, impostorRun],
  ]);
  const savedFor: string[] = [];
  return {
    target,
    targetRun,
    impostorRun,
    savedFor,
    deps: {
      runClaims: unclaimedRuns,
      workflowRepo: {
        findByName: (name: string) =>
          Promise.resolve(workflows.find((w) => w.name === name) ?? null),
        findById: (id: string) =>
          Promise.resolve(workflows.find((w) => w.id === id) ?? null),
      } as unknown as WorkflowApproveDeps["workflowRepo"],
      runRepo: {
        findById: (wfId: string) => Promise.resolve(runs.get(wfId) ?? null),
        findAllByWorkflowId: (wfId: string) =>
          Promise.resolve(runs.has(wfId) ? [runs.get(wfId)!] : []),
        save: (wfId: string) => {
          savedFor.push(wfId);
          return Promise.resolve();
        },
      } as unknown as WorkflowApproveDeps["runRepo"],
    },
  };
}

Deno.test("workflowApprove: byId approves the workflow whose id matches, not one named with that id", async () => {
  const { deps, target, targetRun, savedFor } = makeCollidingDeps();

  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: target.id,
      byId: true,
      stepName: "gate",
      decidedBy: "approver",
    }),
  );
  const last = events.at(-1);

  assertEquals(last?.kind, "completed");
  if (last?.kind === "completed") {
    assertEquals(last.data.runId, targetRun.id);
    assertEquals(last.data.workflowName, "gated");
  }
  assertEquals(savedFor, [target.id]);
});

Deno.test("workflowApprove: without byId a workflow named with the id wins", async () => {
  const { deps, target, impostorRun } = makeCollidingDeps();

  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: target.id,
      stepName: "gate",
      decidedBy: "approver",
    }),
  );
  const last = events.at(-1);

  assertEquals(last?.kind, "completed");
  if (last?.kind === "completed") {
    assertEquals(last.data.runId, impostorRun.id);
  }
});

function gateBesideNestedWait(childStatus: "suspended" | "succeeded"): {
  workflow: Workflow;
  run: WorkflowRun;
  deps: WorkflowApproveDeps;
} {
  const workflow = Workflow.create({
    name: "gated",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("ok") }),
          Step.create({ name: "call-child", task: StepTask.workflow("child") }),
        ],
      }),
    ],
  });
  const childWorkflow = makeWorkflow([], "child");
  const run = suspendAtGates(workflow, ["gate"]);
  const child = WorkflowRun.create(childWorkflow);
  child.recordParentRun({
    workflowId: workflow.id,
    workflowName: workflow.name,
    runId: run.id,
    jobName: "main",
    stepName: "call-child",
    nestingDepth: 1,
    ancestorWorkflowNames: [workflow.name],
  });
  child.start();
  if (childStatus === "succeeded") {
    child.getJob("main")!.succeed();
    child.complete();
  } else {
    child.suspend();
  }
  run.getJob("main")!.getStep("call-child")!.waitForNestedRun({
    workflowId: childWorkflow.id,
    workflowName: childWorkflow.name,
    runId: child.id,
  });
  const deps: WorkflowApproveDeps = {
    runClaims: unclaimedRuns,
    workflowRepo: {
      findByName: (name: string) =>
        Promise.resolve(name === workflow.name ? workflow : null),
      findById: () => Promise.resolve(null),
    } as unknown as WorkflowApproveDeps["workflowRepo"],
    runRepo: {
      findById: (_w: string, id: string) =>
        Promise.resolve(id === child.id ? child : run),
      findAllByWorkflowId: () => Promise.resolve([run]),
      save: () => Promise.resolve(),
    } as unknown as WorkflowApproveDeps["runRepo"],
  };
  return { workflow, run, deps };
}

Deno.test("workflowApprove: a nested step waiting on its child run is not a gate to approve", async () => {
  const { deps } = gateBesideNestedWait("suspended");
  const last = await approve(deps, "call-child");
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.message.includes("waits on nested run"), true);
    assertEquals(
      last.error.message.includes("swamp workflow resume child --run"),
      true,
    );
  }
});

Deno.test("workflowApprove: allGatesDecided waits for the nested run to finish, derived from the child", async () => {
  const pending = await approve(gateBesideNestedWait("suspended").deps, "gate");
  assertEquals(
    pending?.kind === "completed" && pending.data.allGatesDecided,
    false,
  );
  assertEquals(
    pending?.kind === "completed" && pending.data.pendingGates,
    {
      approvals: [],
      signalWaits: [],
      nestedRuns: [{ jobName: "main", stepName: "call-child" }],
    },
  );
  const settled = await approve(gateBesideNestedWait("succeeded").deps, "gate");
  assertEquals(
    settled?.kind === "completed" && settled.data.allGatesDecided,
    true,
  );
});

Deno.test("workflowApprove: an unreadable linked run after the decision is saved does not turn the approval into an error", async () => {
  const { deps, run } = gateBesideNestedWait("suspended");
  const throwing: WorkflowApproveDeps = {
    ...deps,
    runRepo: {
      ...deps.runRepo,
      findById: (_w: string, id: string) =>
        id === run.id
          ? Promise.resolve(run)
          : Promise.reject(new Error("corrupt run file")),
      save: () => Promise.resolve(),
    } as unknown as WorkflowApproveDeps["runRepo"],
  };
  const last = await approve(throwing, "gate");
  assertEquals(last?.kind, "completed");
  if (last?.kind === "completed") {
    assertEquals(last.data.allGatesDecided, false);
    assertEquals(last.data.pendingGates?.nestedRuns, [
      { jobName: "main", stepName: "call-child" },
    ]);
    assertEquals(last.data.awaitingParent, undefined);
  }
});

Deno.test("workflowApprove: a run failed by a rejected parallel gate names --from that gate", async () => {
  const workflow = Workflow.create({
    name: "gated",
    jobs: ["side", "main"].map((jobName) =>
      Job.create({
        name: jobName,
        steps: [
          Step.create({
            name: `${jobName}-gate`,
            task: StepTask.manualApproval(`Approve ${jobName}`),
          }),
        ],
      })
    ),
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  for (const job of run.jobs) {
    job.start();
    const step = job.steps[0];
    step.start();
    step.waitForApproval();
  }
  run.suspend();
  const deps = makeDeps(workflow, run);
  const rejected = await collect<WorkflowRejectEvent>(
    workflowReject(createLibSwampContext(), rejectDeps(deps), {
      workflowIdOrName: "gated",
      stepName: "side-gate",
      runId: run.id,
      decidedBy: "approver",
    }),
  );
  assertEquals(rejected.at(-1)?.kind, "completed");
  assertEquals(run.getJob("main")!.steps[0].status, "failed");

  const last = await approve(deps, "main-gate");

  if (last?.kind !== "error") {
    throw new Error(`expected an error event, got ${last?.kind}`);
  }
  assertEquals(last.error.code, "validation_failed");
  assertEquals(
    last.error.message,
    `No suspended runs found for workflow "gated". The latest run is failed. ` +
      `Ask again with 'swamp workflow resume gated --run ${run.id} --from side-gate'.`,
  );
});

function makeStoredRunDeps(
  workflow: Workflow,
  run: WorkflowRun,
  beforeClaimed: (stored: { data: ReturnType<WorkflowRun["toData"]> }) => void =
    () => {},
) {
  const stored = { data: run.toData() };
  const saves: string[] = [];
  const claimed: string[] = [];
  const reads: string[] = [];
  let claimHeld = false;
  const runClaims: WorkflowRunClaims = {
    withClaim: async (runId, fn) => {
      claimed.push(runId);
      claimHeld = true;
      beforeClaimed(stored);
      try {
        return await fn();
      } finally {
        claimHeld = false;
      }
    },
  };
  const read = () => {
    reads.push(claimHeld ? "claimed" : "unclaimed");
    return Promise.resolve(WorkflowRun.fromData(stored.data));
  };
  const deps: WorkflowApproveDeps = {
    runClaims,
    workflowRepo: {
      findByName: (name: string) =>
        Promise.resolve(name === workflow.name ? workflow : null),
      findById: () => Promise.resolve(null),
    } as unknown as WorkflowApproveDeps["workflowRepo"],
    runRepo: {
      findById: read,
      findAllByWorkflowId: async () => [await read()],
      save: (_w: string, saved: WorkflowRun) => {
        saves.push(claimHeld ? "claimed" : "unclaimed");
        stored.data = saved.toData();
        return Promise.resolve();
      },
    } as unknown as WorkflowApproveDeps["runRepo"],
  };
  return { deps, stored, saves, claimed, reads };
}

Deno.test("workflowApprove: reads the run and saves the decision under the run's claim", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, stored, saves, claimed } = makeStoredRunDeps(workflow, run);

  const last = await approve(deps, "gate");

  assertEquals(last?.kind, "completed");
  assertEquals(claimed, [run.id]);
  assertEquals(saves, ["claimed"]);
  assertEquals(
    WorkflowRun.fromData(stored.data).getJob("main")!.getStep("gate")!.status,
    "succeeded",
  );
});

Deno.test("workflowApprove: refuses a run cancelled before the claim was taken, and saves nothing", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, stored, saves } = makeStoredRunDeps(
    workflow,
    run,
    (record) => {
      const cancelled = WorkflowRun.fromData(record.data);
      cancelAndSettle(cancelled, workflow, "Cancelled by user");
      record.data = cancelled.toData();
    },
  );

  const last = await approve(deps, "gate");

  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(
      last.error.message.includes("is not suspended (status: cancelled)"),
      true,
    );
  }
  assertEquals(saves, []);
  assertEquals(stored.data.status, "cancelled");
});

Deno.test("workflowReject: refuses a run cancelled before the claim was taken, and saves nothing", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, stored, saves, claimed } = makeStoredRunDeps(
    workflow,
    run,
    (record) => {
      const cancelled = WorkflowRun.fromData(record.data);
      cancelAndSettle(cancelled, workflow, "Cancelled by user");
      record.data = cancelled.toData();
    },
  );

  const events = await collect<WorkflowRejectEvent>(
    workflowReject(createLibSwampContext(), rejectDeps(deps), {
      workflowIdOrName: "gated",
      stepName: "gate",
      decidedBy: "approver",
    }),
  );
  const last = events.at(-1);

  assertEquals(claimed, [run.id]);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(
      last.error.message.includes("is not suspended (status: cancelled)"),
      true,
    );
  }
  assertEquals(saves, []);
  assertEquals(stored.data.status, "cancelled");
});

Deno.test("workflowReject: reads the run and saves the decision under the run's claim", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, stored, saves, claimed } = makeStoredRunDeps(workflow, run);

  const events = await collect<WorkflowRejectEvent>(
    workflowReject(createLibSwampContext(), rejectDeps(deps), {
      workflowIdOrName: "gated",
      stepName: "gate",
      decidedBy: "approver",
    }),
  );

  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(claimed, [run.id]);
  assertEquals(saves, ["claimed"]);
  assertEquals(stored.data.status, "failed");
});

Deno.test("workflowApprove: a given run id is claimed lower-cased and read once, under the claim", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, saves, claimed, reads } = makeStoredRunDeps(workflow, run);

  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: "gated",
      stepName: "gate",
      runId: run.id.toUpperCase(),
      decidedBy: "approver",
    }),
  );

  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(claimed, [run.id]);
  assertEquals(reads, ["claimed"]);
  assertEquals(saves, ["claimed"]);
});

Deno.test("workflowReject: a given run id is claimed lower-cased and read once, under the claim", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, saves, claimed, reads } = makeStoredRunDeps(workflow, run);

  const events = await collect<WorkflowRejectEvent>(
    workflowReject(createLibSwampContext(), rejectDeps(deps), {
      workflowIdOrName: "gated",
      stepName: "gate",
      runId: run.id.toUpperCase(),
      decidedBy: "approver",
    }),
  );

  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(claimed, [run.id]);
  assertEquals(reads, ["claimed"]);
  assertEquals(saves, ["claimed"]);
});

Deno.test("workflowApprove: a run stored under an upper-case id is decided under the claim of that id", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, stored, saves, claimed } = makeStoredRunDeps(workflow, run);
  stored.data = { ...stored.data, id: run.id.toUpperCase() };

  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: "gated",
      stepName: "gate",
      runId: run.id,
      decidedBy: "approver",
    }),
  );

  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(claimed, [run.id, run.id.toUpperCase()]);
  assertEquals(saves, ["claimed"]);
});

Deno.test("workflowApprove: a given run id that is not suspended is refused as before, under its claim", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const { deps, stored, saves } = makeStoredRunDeps(workflow, run);
  const cancelled = WorkflowRun.fromData(stored.data);
  cancelAndSettle(cancelled, workflow, "Cancelled by user");
  stored.data = cancelled.toData();

  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: "gated",
      stepName: "gate",
      runId: run.id,
      decidedBy: "approver",
    }),
  );

  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.code, "validation_failed");
    assertStringIncludes(
      last.error.message,
      `Run ${run.id} is not suspended (status: cancelled)`,
    );
  }
  assertEquals(saves, []);
});

Deno.test("workflowApprove: reports allGatesDecided false while a step still waits for a signal, open or expired", async () => {
  for (const opened of [new Date(), new Date("2020-01-01T00:00:00.000Z")]) {
    const workflow = makeWorkflow(["gate"]);
    const run = suspendAtGates(workflow, ["gate"]);
    run.getJob("main")!.getStep("deploy")!.waitForSignal(
      SignalWait.open({ type: "object" }, 60, opened),
    );

    const last = await approve(makeDeps(workflow, run), "gate");

    assertEquals(last?.kind, "completed");
    if (last?.kind === "completed") {
      assertEquals(last.data.allGatesDecided, false);
      assertEquals(last.data.pendingGates?.signalWaits, [
        { jobName: "main", stepName: "deploy" },
      ]);
    }
  }
});

Deno.test("workflowApprove: a step waiting for a signal is not a gate to approve", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  run.getJob("main")!.getStep("deploy")!.waitForSignal(
    SignalWait.open({ type: "object" }, 60, new Date()),
  );

  const last = await approve(makeDeps(workflow, run), "deploy");

  assertEquals(last?.kind, "error");
  assertEquals(run.getJob("main")!.getStep("deploy")!.status, "waiting_signal");
});

function expiredForEachGate(
  recorded: boolean,
): { workflow: Workflow; run: WorkflowRun } {
  const template = "approve-${{ self.env }}";
  const workflow = Workflow.create({
    name: "gated",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: template,
            task: StepTask.manualApproval("Deploy?", 3600),
            forEach: { item: "env", in: "${{ inputs.envs }}" },
          }),
        ],
      }),
    ],
  });
  const suspended = WorkflowRun.create(workflow);
  suspended.start();
  suspended.getJob("main")!.start();
  suspended.suspend();
  const data = suspended.toData();
  const run = WorkflowRun.fromData({
    ...data,
    jobs: data.jobs.map((job) => ({
      ...job,
      steps: [{
        stepName: "approve-prod",
        status: "waiting_approval" as const,
        startedAt: new Date(Date.now() - 7_200_000).toISOString(),
        approvalPrompt: "Deploy?",
        forEachTemplate: template,
        ...(recorded ? { approvalTimeout: 3600 } : {}),
      }],
    })),
  });
  return { workflow, run };
}

for (const recorded of [true, false]) {
  const which = recorded
    ? "past its timeout"
    : "past its timeout on a run suspended before the step run held it";

  Deno.test(`workflowApprove: refuses a forEach-expanded gate ${which}`, async () => {
    const { workflow, run } = expiredForEachGate(recorded);

    const last = await approve(makeDeps(workflow, run), "approve-prod");

    assertEquals(last?.kind, "error");
    if (last?.kind === "error") {
      assertStringIncludes(
        last.error.message,
        'Approval timed out: step "approve-prod"',
      );
      assertStringIncludes(last.error.message, "(timeout: 3600s)");
    }
    assertEquals(
      run.getJob("main")!.getStep("approve-prod")!.status,
      "waiting_approval",
    );
  });

  Deno.test(`workflowReject: refuses a forEach-expanded gate ${which}`, async () => {
    const { workflow, run } = expiredForEachGate(recorded);

    const events = await collect<WorkflowRejectEvent>(
      workflowReject(
        createLibSwampContext(),
        rejectDeps(makeDeps(workflow, run)),
        { workflowIdOrName: "gated", stepName: "approve-prod", decidedBy: "x" },
      ),
    );
    const last = events.at(-1);

    assertEquals(last?.kind, "error");
    if (last?.kind === "error") {
      assertStringIncludes(
        last.error.message,
        'Approval timed out: step "approve-prod"',
      );
    }
    assertEquals(
      run.getJob("main")!.getStep("approve-prod")!.status,
      "waiting_approval",
    );
  });
}

Deno.test("workflowApprove: approves a forEach-expanded gate inside its timeout", async () => {
  const { workflow, run } = expiredForEachGate(true);
  const step = run.getJob("main")!.getStep("approve-prod")!;
  step.start();
  step.waitForApproval("Deploy?", 3600);

  const last = await approve(makeDeps(workflow, run), "approve-prod");

  assertEquals(last?.kind, "completed");
  assertEquals(step.status, "succeeded");
});

Deno.test("workflowApprove: authorizeRun decides the run read under the claim, and a refusal writes nothing", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const deps = makeDeps(workflow, run);
  let saved = 0;
  const save = deps.runRepo.save.bind(deps.runRepo);
  deps.runRepo.save = (...args) => {
    saved++;
    return save(...args);
  };
  const seen: string[] = [];
  deps.authorizeRun = (decided) => {
    seen.push(decided.id);
    return false;
  };
  const refused = await approve(deps, "gate");
  assertEquals(refused?.kind, "error");
  assertEquals(seen, [run.id]);
  assertEquals(saved, 0);
  assertEquals(run.getJob("main")!.getStep("gate")!.status, "waiting_approval");
});

Deno.test("workflowApprove: a run replaced after it was first located is decided as stored", async () => {
  const workflow = makeWorkflow(["gate"]);
  const first = suspendAtGates(workflow, ["gate"]);
  const replaced = WorkflowRun.fromData({
    ...first.toData(),
    initiatedBy: "user:alice",
  });
  const deps = makeDeps(workflow, first);
  // the claim is located from the listing; the decision reads the record again
  deps.runRepo.findById = () => Promise.resolve(replaced);
  const seen: (string | undefined)[] = [];
  deps.authorizeRun = (decided) => {
    seen.push(decided.initiatedBy);
    return false;
  };
  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: workflow.name,
      stepName: "gate",
    }),
  );
  assertEquals(events.at(-1)?.kind, "error");
  assertEquals(seen, ["user:alice"]);
});

Deno.test("workflowReject: authorizeRun refuses before anything is written", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const deps = rejectDeps(makeDeps(workflow, run));
  let saved = 0;
  const save = deps.runRepo.save.bind(deps.runRepo);
  deps.runRepo.save = (...args) => {
    saved++;
    return save(...args);
  };
  deps.authorizeRun = () => false;
  const events = await collect<WorkflowRejectEvent>(
    workflowReject(createLibSwampContext(), deps, {
      workflowIdOrName: workflow.name,
      stepName: "gate",
    }),
  );
  assertEquals(events.at(-1)?.kind, "error");
  assertEquals(saved, 0);
  assertEquals(run.getJob("main")!.getStep("gate")!.status, "waiting_approval");
});

async function approveWith(
  deps: WorkflowApproveDeps,
  target: {
    jobName?: string;
    strictGate?: boolean;
    suspendedAt?: string;
  },
): Promise<WorkflowApproveEvent | undefined> {
  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      workflowIdOrName: "gated",
      stepName: "gate",
      decidedBy: "approver",
      ...target,
    }),
  );
  return events.at(-1);
}

Deno.test("workflowApprove: a decision for an earlier attempt of the gate is refused and records nothing", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const step = run.getJob("main")!.getStep("gate")!;

  const stale = await approveWith(makeDeps(workflow, run), {
    suspendedAt: new Date(step.startedAt!.getTime() - 1000).toISOString(),
  });

  assertEquals(stale?.kind, "error");
  if (stale?.kind === "error") assertEquals(stale.error.code, "gate_reopened");
  assertEquals(step.approvalDecision, undefined);
  assertEquals(step.status, "waiting_approval");
});

Deno.test("workflowApprove: a decision naming the current attempt goes through", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const step = run.getJob("main")!.getStep("gate")!;

  const last = await approveWith(makeDeps(workflow, run), {
    suspendedAt: step.startedAt!.toISOString(),
  });

  assertEquals(last?.kind, "completed");
});

function twoJobGates(): { workflow: Workflow; run: WorkflowRun } {
  const workflow = Workflow.create({
    name: "gated",
    jobs: ["a", "b"].map((name) =>
      Job.create({
        name,
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("ok?") }),
        ],
      })
    ),
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  for (const name of ["a", "b"]) {
    const job = run.getJob(name)!;
    job.start();
    job.getStep("gate")!.start();
    job.getStep("gate")!.waitForApproval();
  }
  run.suspend();
  return { workflow, run };
}

Deno.test("workflowApprove: a name in two jobs is refused when the gate must be unique, until the job is named", async () => {
  const { workflow, run } = twoJobGates();
  const deps = makeDeps(workflow, run);

  const ambiguous = await approveWith(deps, { strictGate: true });
  assertEquals(ambiguous?.kind, "error");
  if (ambiguous?.kind === "error") {
    assertEquals(ambiguous.error.code, "ambiguous_gate");
  }

  const named = await approveWith(deps, { strictGate: true, jobName: "b" });
  assertEquals(named?.kind, "completed");
  assertEquals(run.getJob("a")!.getStep("gate")!.approvalDecision, undefined);
  assertEquals(
    run.getJob("b")!.getStep("gate")!.approvalDecision?.decidedBy,
    "approver",
  );
});

Deno.test("workflowApprove: a caller naming no job decides the first waiting gate, as before", async () => {
  const { workflow, run } = twoJobGates();

  const last = await approveWith(makeDeps(workflow, run), {});

  assertEquals(last?.kind, "completed");
  assertEquals(
    run.getJob("a")!.getStep("gate")!.approvalDecision?.decidedBy,
    "approver",
  );
});

Deno.test("workflowApprove: records the decider's username serve gave, next to the id", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), makeDeps(workflow, run), {
      workflowIdOrName: "gated",
      stepName: "gate",
      decidedBy: "user:0f3a-sub",
      decidedByUsername: "approver",
    }),
  );
  const decision = run.getJob("main")!.getStep("gate")!.approvalDecision;
  assertEquals(decision?.decidedBy, "user:0f3a-sub");
  assertEquals(decision?.decidedByUsername, "approver");
});

Deno.test("workflowApprove: a decision without a username records no username key", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  await approve(makeDeps(workflow, run), "gate");
  const decision = run.getJob("main")!.getStep("gate")!.approvalDecision!;
  assertEquals("decidedByUsername" in decision, false);
});

Deno.test("workflowApprove: replays a saved decision after the run advances", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const deps = makeDeps(workflow, run);
  const input = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt: run.getJob("main")!.getStep("gate")!.startedAt!.toISOString(),
    idempotencyKey: "receipt-1",
    decidedBy: "user:alice",
    reason: "reviewed",
  };
  const call = async () =>
    (await collect<WorkflowApproveEvent>(
      workflowApprove(createLibSwampContext(), deps, input),
    )).at(-1);
  const first = await call();
  assertEquals(first?.kind, "completed");
  run.start();
  const replay = await call();
  assertEquals(replay?.kind, "completed");
  if (first?.kind === "completed" && replay?.kind === "completed") {
    assertEquals(replay.data.replayed, true);
    assertEquals(replay.data.decidedAt, first.data.decidedAt);
    assertEquals(replay.data.allGatesDecided, false);
  }
  assertEquals(run.approvalReceipts.length, 1);
  const otherClient = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      ...input,
      client: "new-client",
    }),
  );
  const otherClientResult = otherClient.at(-1);
  assertEquals(otherClientResult?.kind, "completed");
  if (otherClientResult?.kind === "completed") {
    assertEquals(otherClientResult.data.client, undefined);
  }
  const conflict = await collect<WorkflowRejectEvent>(
    workflowReject(createLibSwampContext(), rejectDeps(deps), input),
  );
  assertEquals(conflict.at(-1)?.kind, "error");
  const other = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      ...input,
      decidedBy: "user:bob",
    }),
  );
  assertEquals(other.at(-1)?.kind, "error");
});

Deno.test("workflowReject: returns its receipt after rejection and rejects changed reason", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const deps = rejectDeps(makeDeps(workflow, run));
  const input = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt: run.getJob("main")!.getStep("gate")!.startedAt!.toISOString(),
    idempotencyKey: "receipt-2",
    decidedBy: "user:alice",
    reason: "not ready",
  };
  const call = async (reason: string) =>
    (await collect<WorkflowRejectEvent>(
      workflowReject(createLibSwampContext(), deps, { ...input, reason }),
    )).at(-1);
  const first = await call("not ready");
  const replay = await call("not ready");
  assertEquals(first?.kind, "completed");
  assertEquals(replay?.kind, "completed");
  if (first?.kind === "completed" && replay?.kind === "completed") {
    assertEquals(replay.data.replayed, true);
    assertEquals(replay.data.decidedAt, first.data.decidedAt);
  }
  assertEquals((await call("changed"))?.kind, "error");
  assertEquals(run.approvalReceipts.length, 1);
  run.start();
  const gate = run.getJob("main")!.getStep("gate")!;
  gate.resetToPending();
  gate.start();
  gate.waitForApproval();
  run.suspend();
  const reopened = await call("not ready");
  assertEquals(reopened?.kind, "completed");
  if (reopened?.kind === "completed") {
    assertEquals(reopened.data.replayed, true);
    assertEquals(reopened.data.runStatus, "suspended");
  }
  assertEquals(gate.status, "waiting_approval");
});

Deno.test("workflowApprove: replay checks authorization before reading a receipt", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const deps = makeDeps(workflow, run);
  const input = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt: run.getJob("main")!.getStep("gate")!.startedAt!.toISOString(),
    idempotencyKey: "approval-1",
    decidedBy: "user:alice",
  };
  await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, input),
  );
  deps.authorizeRun = () => false;
  const events = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, input),
  );
  assertEquals(events.at(-1)?.kind, "error");
});

Deno.test("workflowApprove: replay-only misses never decide a waiting gate", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const deps = makeDeps(workflow, run);
  const events = await collect<WorkflowApproveEvent>(workflowApprove(
    createLibSwampContext(),
    deps,
    {
      workflowIdOrName: workflow.name,
      runId: run.id,
      stepName: "gate",
      suspendedAt: run.getJob("main")!.getStep("gate")!.startedAt!
        .toISOString(),
      idempotencyKey: "approval-1",
      replayOnly: true,
    },
  ));
  const result = events.at(-1);
  assertEquals(result?.kind, "error");
  if (result?.kind === "error") {
    assertStringIncludes(result.error.message, "Retry the request");
  }
  assertEquals(run.getJob("main")!.getStep("gate")!.status, "waiting_approval");
});

Deno.test("workflowApprove: replay for an earlier attempt never decides a reopened gate", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const deps = makeDeps(workflow, run);
  const step = run.getJob("main")!.getStep("gate")!;
  const input = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt: step.startedAt!.toISOString(),
    idempotencyKey: "first-attempt",
    decidedBy: "user:alice",
  };
  await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, input),
  );
  step.resetToPending();
  step.start();
  step.waitForApproval();
  const replay = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, input),
  );
  assertEquals(replay.at(-1)?.kind, "completed");
  assertEquals(step.status, "waiting_approval");
  const stale = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      ...input,
      idempotencyKey: "another-key",
      suspendedAt: "2000-01-01T00:00:00.000Z",
    }),
  );
  assertEquals(stale.at(-1)?.kind, "error");
  assertEquals(step.status, "waiting_approval");
});

Deno.test("workflowApprove: a full receipt history refuses a new decision", async () => {
  const workflow = makeWorkflow(["gate"]);
  const run = suspendAtGates(workflow, ["gate"]);
  const gate = run.getJob("main")!.getStep("gate")!;
  const suspendedAt = gate.startedAt!.toISOString();
  for (let index = 0; index < 1024; index++) {
    run.addApprovalReceipt({
      key: `receipt-${index}`,
      principal: "user:alice",
      jobName: "main",
      stepName: "gate",
      suspendedAt,
      decision: {
        approved: true,
        decidedBy: "user:alice",
        decidedAt: suspendedAt,
      },
    });
  }
  const input = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt,
    idempotencyKey: "new-key",
    decidedBy: "user:alice",
  };
  const deps = makeDeps(workflow, run);
  const refused = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, input),
  );
  assertEquals(refused.at(-1)?.kind, "error");
  assertEquals(gate.status, "waiting_approval");
  const replay = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, {
      ...input,
      idempotencyKey: "receipt-0",
    }),
  );
  assertEquals(replay.at(-1)?.kind, "completed");
  assertEquals(gate.status, "waiting_approval");
});

Deno.test("workflowApprove: keyed decisions require the job when gate names repeat", async () => {
  const { workflow, run } = twoJobGates();
  const deps = makeDeps(workflow, run);
  const input = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt: run.getJob("b")!.getStep("gate")!.startedAt!.toISOString(),
    idempotencyKey: "decision-1",
  };
  const ambiguous = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, input),
  );
  assertEquals(ambiguous.at(-1)?.kind, "error");
  const named = await collect<WorkflowApproveEvent>(
    workflowApprove(createLibSwampContext(), deps, { ...input, jobName: "b" }),
  );
  assertEquals(named.at(-1)?.kind, "completed");
  assertEquals(run.getJob("a")!.getStep("gate")!.status, "waiting_approval");
  assertEquals(run.getJob("b")!.getStep("gate")!.status, "succeeded");
});
