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

import { fanOutGateRecordOf } from "../../domain/remote/fan_out.ts";
import {
  type FanOutGatePrompt,
  fanOutGatePrompt,
} from "../../domain/workflows/fan_out_gates.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
  type WorkflowId,
} from "../../domain/workflows/workflow_id.ts";
import {
  isServeDrivenRun,
  type WorkflowRun,
} from "../../domain/workflows/workflow_run.ts";
import {
  evaluateApprovalTimeout,
  gateTimeoutSeconds,
} from "../../domain/workflows/approval_timeout.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { getLogger } from "@logtape/logtape";
import {
  setActiveSpanAttributes,
  withGeneratorSpan,
  withSpan,
} from "../../infrastructure/tracing/mod.ts";
import {
  isOrphaned,
  NestedRunLink,
} from "../../domain/workflows/nested_run_link.ts";

export interface PendingApproval {
  workflowId: string;
  workflowName: string;
  runId: string;
  stepName: string;
  suspendedAt: string | undefined;
  prompt: string | undefined;
  inputs: Readonly<Record<string, unknown>>;
  initiatedBy?: string;
  /** set when serve knew the initiator's username; initiatedBy keeps the id */
  initiatedByUsername?: string;
  /** only serve can mark a run this way, so a member's report cannot claim it */
  serveDriven?: boolean;
  /** set by serve for the caller; absent on a local listing */
  canDecide?: boolean;
  canDecideReason?: "grant-condition";
  /** set by serve for the caller; absent on a local listing or an older serve */
  canCancel?: boolean;
  canResume?: boolean;
  parentRun?: {
    workflowId: string;
    workflowName: string;
    runId: string;
    stepName: string;
    canCancel?: boolean;
    canResume?: boolean;
  };
  /**
   * With `parentRun`: whether the parent still waits on this run. False once
   * the parent ended and left this run suspended on its own.
   */
  parentWaiting?: boolean;
  /**
   * with parentRun: true once a run above this one ended or moved on, so the
   * gate cannot be decided and the run is cancelled when next touched
   */
  parentEnded?: boolean;
  /**
   * with parentRun: true when a run above this one has no record on the listing
   * host; approve, reject and resume are refused (serve fetches the record from
   * the datastore first), cancel still works
   */
  parentMissing?: boolean;
  serveStarted?: boolean;
  fanOutGate?: FanOutGatePrompt;
}

export interface ExpiredApproval {
  workflowId: string;
  workflowName: string;
  runId: string;
  stepName: string;
  suspendedAt: string;
  timeoutSeconds: number;
  expiredAt: string;
  serveStarted: boolean;
  canCancel?: boolean;
  canResume?: boolean;
  parentRun?: {
    workflowId: string;
    workflowName: string;
    runId: string;
    stepName: string;
    serveStarted: boolean;
    canCancel?: boolean;
    canResume?: boolean;
  };
  parentWaiting?: boolean;
}

export interface WorkflowApprovalsData {
  approvals: PendingApproval[];
  expired: ExpiredApproval[];
}

export type WorkflowApprovalsEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowApprovalsData }
  | { kind: "error"; error: SwampError };

export interface WorkflowApprovalsDeps {
  workflowRepo: WorkflowRepository;
  runRepo: WorkflowRunRepository;
  findEvaluatedWorkflow?: (
    workflowId: WorkflowId,
  ) => Promise<Workflow | null>;
}

export function createWorkflowApprovalsDeps(
  workflowRepo: WorkflowRepository,
  runRepo: WorkflowRunRepository,
  findEvaluatedWorkflow?: (
    workflowId: WorkflowId,
  ) => Promise<Workflow | null>,
): WorkflowApprovalsDeps {
  return { workflowRepo, runRepo, findEvaluatedWorkflow };
}

interface SuspendedWorkflow {
  workflow: Workflow;
  runs: WorkflowRun[];
}

/** rows go by workflow name, then oldest run first */
function byStartThenId(a: WorkflowRun, b: WorkflowRun): number {
  const at = a.startedAt?.getTime() ?? 0;
  const bt = b.startedAt?.getTime() ?? 0;
  return at !== bt ? at - bt : compareText(a.id, b.id);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function* workflowApprovals(
  ctx: LibSwampContext,
  deps: WorkflowApprovalsDeps,
): AsyncIterable<WorkflowApprovalsEvent> {
  yield* withGeneratorSpan(
    "swamp.workflow.approvals",
    {},
    (async function* () {
      yield { kind: "resolving" };

      const logger = getLogger(["swamp", "workflow", "approvals"]);
      // runs first, so a definition is read only when one of its runs is
      // suspended: with nothing suspended this costs one pass of the run indexes
      const runsByWorkflow = await withSpan(
        "swamp.workflow.suspended_runs.find",
        {},
        async (span) => {
          const found = await deps.runRepo.findGlobalByStatus(
            "suspended",
            undefined,
            ctx.signal,
          );
          span.setAttribute("runs.count", found.length);
          const grouped = new Map<WorkflowId, WorkflowRun[]>();
          for (const { run, workflowId } of found) {
            const runs = grouped.get(workflowId);
            if (runs) runs.push(run);
            else grouped.set(workflowId, [run]);
          }
          return grouped;
        },
      );
      const workflows = await withSpan(
        "swamp.workflow.definitions.load",
        {},
        async (span) => {
          const loaded: SuspendedWorkflow[] = [];
          for (const [workflowId, runs] of runsByWorkflow) {
            ctx.signal.throwIfAborted();
            let workflow: Workflow | null;
            try {
              workflow = await deps.workflowRepo.findById(workflowId);
            } catch (error) {
              // findAll skipped a broken definition: one must not fail the listing
              logger
                .warn`Skipping suspended runs of workflow ${workflowId}: its definition cannot be read: ${error}`;
              continue;
            }
            // a run whose definition is gone has no gate to list
            if (!workflow) continue;
            loaded.push({ workflow, runs: runs.sort(byStartThenId) });
          }
          span.setAttribute("workflows.count", loaded.length);
          return loaded.sort((a, b) =>
            compareText(a.workflow.name, b.workflow.name)
          );
        },
      );
      let suspendedRuns = 0;
      const pending: PendingApproval[] = [];
      const expired: ExpiredApproval[] = [];
      // Many nested runs can share one parent: load each parent once.
      const parents = new Map<string, Promise<WorkflowRun | null>>();
      const findParent: WorkflowRunRepository["findById"] = (
        workflowId,
        runId,
      ) => {
        const key = `${workflowId}/${runId}`.toLowerCase();
        let found = parents.get(key);
        if (!found) {
          found = deps.runRepo.findById(workflowId, runId);
          parents.set(key, found);
        }
        return found;
      };
      const nestedLink = new NestedRunLink({
        workflowRepo: deps.workflowRepo,
        runRepo: {
          findById: findParent,
          recordsAreForwarded: deps.runRepo.recordsAreForwarded,
        },
      });

      for (const { workflow, runs } of workflows) {
        let evaluatedWorkflow: Workflow | null | undefined;

        for (const run of runs) {
          if (run.status !== "suspended") continue;
          suspendedRuns++;
          const waiting = run.findWaitingApprovalStep();
          if (!waiting) continue;

          const job = run.getJob(waiting.jobName);
          const step = job?.getStep(waiting.stepName);
          const definitionSteps = workflow.jobs
            .find((j) => j.name === waiting.jobName)?.steps;
          const taskData = definitionSteps
            ?.find((s) => s.name === waiting.stepName)?.task.data;

          const timeout = evaluateApprovalTimeout(
            step?.startedAt,
            gateTimeoutSeconds(step, definitionSteps),
            new Date(),
          );
          const parentRun = run.parentRun?.kind === "valid"
            ? {
              workflowId: run.parentRun.ref.workflowId,
              workflowName: run.parentRun.ref.workflowName,
              runId: run.parentRun.ref.runId,
              stepName: run.parentRun.ref.stepName,
            }
            : undefined;
          // One unreadable parent must not fail the whole listing.
          const parentWaiting = parentRun
            ? await nestedLink.isAwaitedByParent(run).catch(() => false)
            : undefined;

          if (timeout?.expired && step?.startedAt) {
            const parent = run.parentRun?.kind === "valid"
              ? await findParent(
                createWorkflowId(run.parentRun.ref.workflowId),
                createWorkflowRunId(run.parentRun.ref.runId),
              ).catch(() => null)
              : null;
            expired.push({
              workflowId: workflow.id,
              workflowName: workflow.name,
              runId: run.id,
              stepName: waiting.stepName,
              suspendedAt: step.startedAt.toISOString(),
              timeoutSeconds: timeout.timeoutSeconds,
              expiredAt: new Date(
                step.startedAt.getTime() + timeout.timeoutSeconds * 1000,
              ).toISOString(),
              serveStarted: run.instanceId !== undefined,
              ...(parentRun
                ? {
                  parentRun: {
                    ...parentRun,
                    serveStarted: parent?.instanceId !== undefined,
                  },
                  parentWaiting,
                }
                : {}),
            });
            continue;
          }

          if (evaluatedWorkflow === undefined && deps.findEvaluatedWorkflow) {
            try {
              evaluatedWorkflow = await deps.findEvaluatedWorkflow(
                workflow.id,
              );
            } catch {
              logger
                .warn`Failed to load evaluated workflow for ${workflow.name}, using raw definition`;
              evaluatedWorkflow = null;
            }
          }

          let prompt: string | undefined = step?.approvalPrompt;
          if (!prompt && evaluatedWorkflow) {
            const evalTaskData = evaluatedWorkflow.jobs
              .find((j) => j.name === waiting.jobName)?.steps
              .find((s) => s.name === waiting.stepName)?.task.data;
            prompt = evalTaskData?.type === "manual_approval"
              ? evalTaskData.prompt
              : undefined;
          }
          if (!prompt) {
            prompt = taskData?.type === "manual_approval"
              ? taskData.prompt
              : undefined;
          }

          const lanes = job?.fanOutPlan?.lanes;
          const gate = lanes !== undefined
            ? fanOutGateRecordOf(waiting.jobName, waiting.stepName, lanes)
            : undefined;
          const fanOutGate = gate !== undefined && job !== undefined
            ? fanOutGatePrompt(job.toData(), gate, (text) => run.mask(text))
            : undefined;
          // One unreadable parent must not fail the whole listing.
          const verdict = parentRun && parentWaiting === false
            ? await nestedLink.parentVerdict(run).catch(() => undefined)
            : undefined;
          pending.push({
            workflowId: workflow.id,
            workflowName: workflow.name,
            runId: run.id,
            stepName: waiting.stepName,
            suspendedAt: step?.startedAt?.toISOString(),
            prompt,
            inputs: run.inputs,
            ...(fanOutGate !== undefined ? { fanOutGate } : {}),
            ...(run.initiatedBy !== undefined
              ? { initiatedBy: run.initiatedBy }
              : {}),
            ...(run.initiatedByUsername !== undefined
              ? { initiatedByUsername: run.initiatedByUsername }
              : {}),
            ...(isServeDrivenRun(run) ? { serveDriven: true } : {}),
            ...(parentRun ? { parentRun, parentWaiting } : {}),
            ...(verdict && isOrphaned(verdict)
              ? {
                parentEnded: true,
                serveStarted: run.instanceId !== undefined,
              }
              : {}),
            ...(verdict?.kind === "unreadable" && verdict.missing
              ? {
                parentMissing: true,
                serveStarted: run.instanceId !== undefined,
              }
              : {}),
          });
        }
      }

      setActiveSpanAttributes({
        "approvals.suspended_runs": suspendedRuns,
        "approvals.pending": pending.length,
        "approvals.expired": expired.length,
      });
      yield { kind: "completed", data: { approvals: pending, expired } };
    })(),
  );
}
