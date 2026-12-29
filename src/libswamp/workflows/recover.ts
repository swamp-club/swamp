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

import {
  claimForOperatorRecover,
  type ContinuationClaims,
  type OperatorRecoverClaim,
  type RunRecordCurrency,
  RunRecordStaleError,
  suspensionKeyOf,
} from "../../domain/workflows/continuation_claim.ts";
import {
  findDeadOwnerRuns,
  type MethodRunOutputs,
  type OwnerLiveness,
  settleDeadOwnerRun,
} from "../../domain/workflows/orphaned_run_reaper.ts";
import {
  assessRecoveryForRun,
  findInterruptedRun,
  type RecoveryAssessment,
} from "../../domain/workflows/recovery_assessment.ts";
import type { RunTrackerRepository } from "../../domain/models/run_tracker_repository.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import { refuseFanOutRecover } from "../../domain/workflows/resume_reset.ts";
import { lookupWorkflow } from "../../domain/workflows/suspended_run_resolver.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import type { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import { UserError } from "../../domain/errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

export interface WorkflowAssessedData {
  outcome: "assessed";
  workflowName: string;
  assessment: RecoveryAssessment;
}

export interface WorkflowRecoveredData {
  outcome: "recovered";
  workflowName: string;
  runId: string;
  /** a fan-out job plans and dispatches only through serve */
  resumesOnServe: boolean;
  /** an approval or signal wait has to be settled before a resume */
  waits?: boolean;
  tookOverFrom?: string;
}

export type WorkflowRecoverData = WorkflowAssessedData | WorkflowRecoveredData;

export type WorkflowRecoverEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowRecoverData };

export interface WorkflowRecoverInput {
  workflowIdOrName: string;
  /** look the workflow up by id only, as the caller authorized it */
  byId?: boolean;
  expectedName?: string;
  runId?: string;
  acknowledgeUnknown?: boolean;
  assessOnly?: boolean;
}

export interface WorkflowRecoverDeps {
  workflowRepo: WorkflowRepository;
  runRepo: WorkflowRunRepository;
  outputRepo: MethodRunOutputs;
  runTracker?: RunTrackerRepository;
  ownerLiveness: OwnerLiveness;
  claims?: ContinuationClaims;
  /** the claim is judged and released outside it, once its commit is known */
  inRootUnit: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * set where other work of this process claims runs as the same holder: the
   * reservation keeps that work off the run until the commit, null when it
   * already has the run
   */
  reserveRun?: (runId: string) => (() => void) | null;
  /** false for a run whose record another checkout writes */
  mayRecover?: (run: WorkflowRun) => boolean;
  recordCurrency?: RunRecordCurrency;
}

interface RecoverHold {
  release?: () => void;
  claim?: OperatorRecoverClaim;
  workflowId?: Workflow["id"];
}

/** resets the run for a resume someone asks for; it never resumes it */
export async function* workflowRecover(
  deps: WorkflowRecoverDeps,
  input: WorkflowRecoverInput,
): AsyncGenerator<WorkflowRecoverEvent> {
  yield* withGeneratorSpan(
    "swamp.workflow.recover",
    { "workflow.name": input.workflowIdOrName },
    (async function* (): AsyncGenerator<WorkflowRecoverEvent> {
      yield { kind: "resolving" };
      const hold: RecoverHold = {};
      let data: WorkflowRecoverData;
      try {
        data = await deps.inRootUnit(() => recoverOrAssess(deps, input, hold));
      } catch (error) {
        await releaseUnlandedClaim(deps, hold);
        throw error;
      } finally {
        hold.release?.();
      }
      yield { kind: "completed", data };
    })(),
  );
}

async function recoverOrAssess(
  deps: WorkflowRecoverDeps,
  input: WorkflowRecoverInput,
  hold: RecoverHold,
): Promise<WorkflowRecoverData> {
  const workflow = await lookupWorkflow(
    deps.workflowRepo,
    input.workflowIdOrName,
    { byId: input.byId, expectedName: input.expectedName },
  );
  if (!workflow) {
    throw new UserError(`Workflow not found: ${input.workflowIdOrName}`);
  }

  const settled = new Set<string>();
  let run = input.assessOnly
    ? await previewInterruptedRun(deps, workflow, input.runId)
    : await settleAndFindRun(deps, workflow, input.runId, settled);
  if (!run) {
    throw new UserError(
      input.runId
        ? `Interrupted run ${input.runId} not found`
        : `No interrupted runs found for workflow "${workflow.name}"`,
    );
  }
  if (input.assessOnly) {
    return {
      outcome: "assessed",
      workflowName: workflow.name,
      assessment: await assessRecoveryForRun(workflow, run),
    };
  }

  if (deps.mayRecover?.(run) === false) {
    throw new UserError(
      `Serve did not start run ${run.id}, so it cannot recover it: run 'swamp workflow recover ${workflow.name} --run ${run.id}' without --server in the checkout that started it.`,
    );
  }
  if (deps.reserveRun !== undefined) {
    const release = deps.reserveRun(run.id);
    if (release === null) {
      throw new UserError(
        `Serve is already working on run ${run.id}; see 'swamp workflow history get ${run.id}' before trying again.`,
      );
    }
    hold.release = release;
    const reserved = await deps.runRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    if (reserved?.status !== "interrupted") {
      throw new UserError(`Run ${run.id} is no longer interrupted`);
    }
    run = reserved;
  }

  const assessment = await assessRecoveryForRun(workflow, run);
  if (assessment.fingerprintMismatch) {
    throw new UserError(assessment.reason!);
  }
  // before the record is touched, so a refused recover leaves it as it was
  refuseFanOutRecover(workflow, run);
  if (!assessment.canAutoRecover && !input.acknowledgeUnknown) {
    throw new UserError(
      `Cannot auto-recover: ${assessment.reason}\n` +
        `Unguarded steps: ${assessment.unguardedSteps.join(", ")}\n` +
        `Use --acknowledge-unknown to accept re-execution risk.`,
    );
  }

  // the claim serve's own continuation takes, so the two never both reset
  // this interruption
  hold.claim = await claimForOperatorRecover(deps.claims, run, new Date(), {
    sharedHolder: deps.reserveRun !== undefined,
  });
  hold.workflowId = workflow.id;
  // a run settled just above differs from the datastore by that settlement
  if (
    deps.recordCurrency !== undefined && !settled.has(run.id) &&
    !(await deps.recordCurrency({ workflowId: workflow.id, runId: run.id }))
  ) {
    throw new RunRecordStaleError(run.id, "recovered");
  }
  await deps.runRepo.withdrawSettledStepStarts?.(
    workflow.id,
    run.id,
    run.unknownSteps(),
  );
  run.resetUnknownStepsForRecovery();
  await deps.runRepo.save(workflow.id, run);
  return {
    outcome: "recovered",
    workflowName: workflow.name,
    runId: run.id,
    resumesOnServe: workflow.jobs.some((job) => job.fanOut !== undefined),
    ...(run.holdsOwnWait ? { waits: true } : {}),
    ...(hold.claim?.replaced !== undefined
      ? { tookOverFrom: hold.claim.replaced }
      : {}),
  };
}

async function settleAndFindRun(
  deps: WorkflowRecoverDeps,
  workflow: Workflow,
  runId: string | undefined,
  settled: Set<string>,
): Promise<WorkflowRun | null> {
  for (const run of await deadOwnerRuns(deps, workflow, runId)) {
    if (deps.mayRecover?.(run) === false) continue;
    const done = await settleDeadOwnerRun(
      deps.runRepo,
      deps.runTracker!,
      workflow.id,
      run.id,
      deps.ownerLiveness,
      deps.outputRepo,
    );
    if (done) settled.add(run.id);
  }
  return await findInterruptedRun(workflow, deps.runRepo, runId);
}

/** as a recover would find it, with nothing written */
async function previewInterruptedRun(
  deps: WorkflowRecoverDeps,
  workflow: Workflow,
  runId: string | undefined,
): Promise<WorkflowRun | null> {
  const candidates = await deadOwnerRuns(deps, workflow, runId);
  for (const run of candidates) {
    run.interruptOrphaned(
      "owner_process_dead",
      await deps.runRepo.findStepStarts(workflow.id, run.id),
    );
  }
  const interrupted = await findInterruptedRun(workflow, deps.runRepo, runId);
  if (interrupted) candidates.push(interrupted);
  return candidates.sort((a, b) =>
    (b.startedAt?.getTime() ?? 0) - (a.startedAt?.getTime() ?? 0)
  )[0] ?? null;
}

async function deadOwnerRuns(
  deps: WorkflowRecoverDeps,
  workflow: Workflow,
  runId: string | undefined,
): Promise<WorkflowRun[]> {
  return deps.runTracker === undefined ? [] : await findDeadOwnerRuns(
    deps.runRepo,
    deps.runTracker,
    workflow.id,
    deps.ownerLiveness,
    runId,
  );
}

/**
 * kept once the reset reached this copy, which may not be published yet; a
 * failed release must not hide the error itself
 */
async function releaseUnlandedClaim(
  deps: WorkflowRecoverDeps,
  { claim: held, workflowId }: RecoverHold,
): Promise<void> {
  if (held === undefined || workflowId === undefined) return;
  try {
    const current = await deps.runRepo.findById(
      createWorkflowId(workflowId),
      createWorkflowRunId(held.claim.runId),
    );
    if (
      current?.status === "interrupted" &&
      await suspensionKeyOf(current) === held.claim.suspensionKey
    ) {
      await deps.claims!.store.release(held.claim);
    }
  } catch {
    // unreadable, so the claim is kept: the safe side of not knowing
  }
}
