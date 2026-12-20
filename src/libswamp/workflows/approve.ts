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

import type {
  ApprovalReceipt,
  WorkflowRun,
} from "../../domain/workflows/workflow_run.ts";
import { isIdempotencyKey } from "../../domain/workflows/signal_wait.ts";
import { isUuid } from "../../domain/models/model_lookup.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import {
  resolveSuspendedRun,
  suspendedRunClaimKey,
  type SuspendedRunInfo,
} from "../../domain/workflows/suspended_run_resolver.ts";
import type { WorkflowRunClaims } from "../../domain/workflows/run_claim.ts";
import {
  evaluateApprovalTimeout,
  gateTimeoutSeconds,
} from "../../domain/workflows/approval_timeout.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { validationFailed } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import {
  ambiguousGateRefusal,
  type GateTarget,
  reopenedGateRefusal,
  waitingGate,
} from "./gate_refusals.ts";
import { NestedRunLink } from "../../domain/workflows/nested_run_link.ts";
import { settleOrphanedNestedRun } from "../../domain/workflows/orphaned_nested_run.ts";
import type { EvaluatedWorkflowLookup } from "../../domain/workflows/abort_settlement.ts";
import type { RunRecordCurrency } from "../../domain/workflows/continuation_claim.ts";
import type { RunTrackerRepository } from "../../domain/models/run_tracker_repository.ts";
import {
  type AwaitingParentData,
  awaitingParentOf,
  nestedWaitGateError,
  orphanedNestedRunError,
} from "./nested_runs.ts";

export interface WorkflowApproveData {
  runId: string;
  workflowName: string;
  stepName: string;
  approved: true;
  decidedBy: string;
  replayed?: boolean;
  decidedAt?: string;
  client?: string;
  reason: string | null;
  allGatesDecided: boolean;
  /**
   * set by serve on a run a member drives: serve does not resume it, the run's
   * owner does
   */
  ownerResumes?: boolean;
  awaitingParent?: AwaitingParentData;
  /** what keeps the run from resuming; set only when allGatesDecided is false */
  pendingGates?: PendingGates;
}

type GateRef = { jobName: string; stepName: string };

interface PendingGates {
  approvals: GateRef[];
  signalWaits: GateRef[];
  nestedRuns: GateRef[];
}

export type WorkflowApproveEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowApproveData }
  | { kind: "error"; error: SwampError };

export interface WorkflowApproveInput extends GateTarget {
  workflowIdOrName: string;
  /**
   * look up by id only, so the decision lands on the workflow the caller
   * authorized
   */
  byId?: boolean;
  /**
   * ids are not guaranteed unique, so only a workflow with this name and the id
   * is accepted
   */
  expectedName?: string;
  reason?: string;
  idempotencyKey?: string;
  replayOnly?: boolean;
  runId?: string;
  decidedBy?: string;
  /** serve-internal: the name serve knows for decidedBy; never set from a client */
  decidedByUsername?: string;
  client?: string;
}

export interface WorkflowApproveDeps {
  workflowRepo: WorkflowRepository;
  runRepo: WorkflowRunRepository;
  /**
   * claims the run so the decision is made on the run as stored and no other
   * writer saves over it
   */
  runClaims: WorkflowRunClaims;
  findEvaluatedWorkflow?: EvaluatedWorkflowLookup;
  runTracker?: RunTrackerRepository;
  runRecordCurrency?: RunRecordCurrency;
  fetchMissing?: (
    run: { workflowId: string; runId: string },
  ) => Promise<void>;
  /** decides the run about to be acted on; set by serve, which replies itself */
  authorizeRun?: (run: WorkflowRun) => boolean;
}

export function createWorkflowApproveDeps(
  workflowRepo: WorkflowRepository,
  runRepo: WorkflowRunRepository,
  runClaims: WorkflowRunClaims,
): WorkflowApproveDeps {
  return { workflowRepo, runRepo, runClaims };
}

type ApproveOutcome =
  | { error: SwampError }
  | { storedAs: string }
  | {
    run: WorkflowRun;
    workflowName: string;
    decidedBy: string;
    replay?: ApprovalReceipt;
  };

async function approveClaimedRun(
  deps: WorkflowApproveDeps,
  input: WorkflowApproveInput,
  runId: string,
  claimKey: string,
): Promise<ApproveOutcome> {
  let resolved: SuspendedRunInfo;
  try {
    resolved = await resolveSuspendedRun(
      deps.workflowRepo,
      deps.runRepo,
      input.workflowIdOrName,
      runId,
      {
        byId: input.byId,
        expectedName: input.expectedName,
        allowSettled: input.idempotencyKey !== undefined,
      },
    );
  } catch (error) {
    return {
      error: validationFailed(
        error instanceof Error ? error.message : String(error),
      ),
    };
  }

  const { run, workflowName, workflow } = resolved;
  // decided only under the claim of the id as stored
  if (run.id !== claimKey) return { storedAs: run.id };

  // first, on the record this claim holds, before anything here writes
  if (deps.authorizeRun && !deps.authorizeRun(run)) {
    return { error: validationFailed("Not authorized to decide this run") };
  }

  if (input.idempotencyKey !== undefined) {
    const ambiguous = ambiguousGateRefusal(run, { ...input, strictGate: true });
    if (ambiguous) return { error: ambiguous };
  }

  const decidedBy = input.decidedBy ?? Deno.env.get("USER") ??
    Deno.env.get("USERNAME") ?? "unknown";
  if (input.idempotencyKey !== undefined && input.suspendedAt !== undefined) {
    const replay = run.findApprovalReceipt(
      input.idempotencyKey,
      decidedBy,
      input.stepName,
      new Date(input.suspendedAt).toISOString(),
      input.jobName,
    );
    if (replay === "ambiguous") {
      return {
        error: validationFailed(
          "Multiple decision receipts match; name the job",
        ),
      };
    }
    if (replay) {
      if (
        replay.decision.approved !== true ||
        replay.decision.reason !== input.reason
      ) {
        return {
          error: validationFailed(
            "The idempotency key was already used for a different decision or reason",
          ),
        };
      }
      return { run, workflowName, decidedBy, replay };
    }
  }
  if (input.replayOnly) {
    return {
      error: validationFailed("No matching decision receipt is available"),
    };
  }
  if (run.status !== "suspended") {
    return {
      error: validationFailed(
        `Run ${run.id} is not suspended (status: ${run.status})`,
      ),
    };
  }

  if (
    input.idempotencyKey !== undefined && run.approvalReceipts.length >= 1024
  ) {
    return {
      error: validationFailed(
        "This run has reached its limit of 1024 decision receipts",
      ),
    };
  }

  const orphaned = await settleOrphanedNestedRun(deps, run, workflow);
  if (orphaned) return { error: orphanedNestedRunError(orphaned) };

  const ambiguous = ambiguousGateRefusal(run, input);
  if (ambiguous) return { error: ambiguous };

  const gate = waitingGate(run, input);
  const step = gate?.step;
  const jobName = gate?.jobName;
  if (!step || !jobName) {
    return {
      error: nestedWaitGateError(run, input.stepName) ??
        validationFailed(
          `Step "${input.stepName}" is not awaiting approval in the suspended run`,
        ),
    };
  }

  const reopened = reopenedGateRefusal(step, input);
  if (reopened) return { error: reopened };

  const wfJob = workflow.jobs.find((j) => j.name === jobName);
  const timeout = evaluateApprovalTimeout(
    step.startedAt,
    gateTimeoutSeconds(step, wfJob?.steps),
    new Date(),
  );
  if (timeout?.expired) {
    return {
      error: validationFailed(
        `Approval timed out: step "${input.stepName}" has been waiting ${
          Math.round(timeout.elapsedSeconds)
        }s (timeout: ${timeout.timeoutSeconds}s)`,
      ),
    };
  }

  const decision = {
    approved: true,
    reason: input.reason,
    decidedBy,
    ...(input.decidedByUsername !== undefined
      ? { decidedByUsername: input.decidedByUsername }
      : {}),
    ...(input.client !== undefined ? { client: input.client } : {}),
    decidedAt: new Date().toISOString(),
  };
  step.recordApprovalDecision(decision);
  if (input.idempotencyKey !== undefined && input.suspendedAt !== undefined) {
    run.addApprovalReceipt({
      key: input.idempotencyKey,
      principal: decidedBy,
      jobName,
      stepName: input.stepName,
      suspendedAt: new Date(input.suspendedAt).toISOString(),
      decision,
    });
  }
  step.succeed();
  await deps.runRepo.save(createWorkflowId(run.workflowId), run);
  return { run, workflowName, decidedBy };
}

function gateRef(ref: GateRef): GateRef {
  return { jobName: ref.jobName, stepName: ref.stepName };
}

// whether a nested wait's child finished is derived from the child, never
// stored; the decision is already saved, so an unreadable linked run counts
// every nested wait as pending rather than turning it into an error
async function pendingGatesOf(
  deps: WorkflowApproveDeps,
  run: WorkflowRun,
): Promise<PendingGates> {
  const nestedRuns = await new NestedRunLink(deps).pendingWaits(run).then(
    (pending) => pending.map(({ wait }) => gateRef(wait)),
    () => run.findNestedWaits().map(gateRef),
  );
  return {
    approvals: run.findWaitingApprovalSteps(),
    signalWaits: run.findSignalWaits().map(gateRef),
    nestedRuns,
  };
}

export async function* workflowApprove(
  ctx: LibSwampContext,
  deps: WorkflowApproveDeps,
  input: WorkflowApproveInput,
): AsyncIterable<WorkflowApproveEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.workflow.approve",
      {
        "workflow.id_or_name": input.workflowIdOrName,
        "step.name": input.stepName,
      },
      (async function* () {
        yield { kind: "resolving" };
        if (
          input.idempotencyKey !== undefined &&
          (!isIdempotencyKey(input.idempotencyKey) || !input.runId ||
            !isUuid(input.runId) || !input.suspendedAt ||
            Number.isNaN(Date.parse(input.suspendedAt)))
        ) {
          yield {
            kind: "error",
            error: validationFailed(
              "A valid idempotency key requires --run and --suspended-at",
            ),
          };
          return;
        }

        // Only the read under the run's claim is decided on.
        let claimKey: string;
        try {
          claimKey = await suspendedRunClaimKey(
            deps.workflowRepo,
            deps.runRepo,
            input.workflowIdOrName,
            input.runId,
            { byId: input.byId, expectedName: input.expectedName },
          );
        } catch (error) {
          yield {
            kind: "error",
            error: validationFailed(
              error instanceof Error ? error.message : String(error),
            ),
          };
          return;
        }

        const readId = input.runId ?? claimKey;
        let outcome = await deps.runClaims.withClaim(
          claimKey,
          () => approveClaimedRun(deps, input, readId, claimKey),
        );
        if ("storedAs" in outcome) {
          const storedAs = outcome.storedAs;
          outcome = await deps.runClaims.withClaim(
            storedAs,
            () => approveClaimedRun(deps, input, storedAs, storedAs),
          );
        }
        if ("storedAs" in outcome) {
          yield {
            kind: "error",
            error: validationFailed(
              `Workflow run ${readId} changed while it was claimed. Approve it again.`,
            ),
          };
          return;
        }
        if ("error" in outcome) {
          yield { kind: "error", error: outcome.error };
          return;
        }
        const { run, workflowName, decidedBy, replay } = outcome;
        const pendingGates = await pendingGatesOf(deps, run);
        const allGatesDecided = !replay && run.status === "suspended" &&
          pendingGates.approvals.length === 0 &&
          pendingGates.signalWaits.length === 0 &&
          pendingGates.nestedRuns.length === 0;
        const awaitingParent = await awaitingParentOf(deps, run).catch(() =>
          undefined
        );

        yield {
          kind: "completed",
          data: {
            runId: run.id,
            workflowName,
            stepName: input.stepName,
            approved: true,
            decidedBy,
            ...(replay
              ? { replayed: true, decidedAt: replay.decision.decidedAt }
              : input.idempotencyKey
              ? { decidedAt: run.approvalReceipts.at(-1)?.decision.decidedAt }
              : {}),
            ...((replay ? replay.decision.client : input.client) !== undefined
              ? { client: replay ? replay.decision.client : input.client }
              : {}),
            reason: input.reason ?? null,
            allGatesDecided,
            ...(allGatesDecided ? {} : { pendingGates }),
            ...(awaitingParent ? { awaitingParent } : {}),
          },
        };
      })(),
    ));
}
