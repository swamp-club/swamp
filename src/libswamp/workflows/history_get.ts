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

import type { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import type { StepStart } from "../../domain/workflows/step_start.ts";
import { receiptForRunView } from "../../domain/workflows/signal_wait.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
  type WorkflowId,
} from "../../domain/workflows/workflow_id.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { isPartialId } from "../../domain/models/model_lookup.ts";
import { createRunMatcher } from "./run_lookup.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import {
  createDataRepositoryAttributeReader,
  type ResourceAttributeReader,
  type ResourceReadPolicy,
  StepOutputResolver,
} from "../../domain/workflows/step_output_resolver.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { UnreadableContentLookup } from "../../domain/datastore/datastore_sync_service.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { notFound, validationFailed } from "../errors.ts";
import type {
  FanOutRunView,
  SignalWaitView,
  WorkflowRunView,
} from "./workflow_run_view.ts";
import {
  resolveRunStepOutputs,
  RunAttributeBudget,
  type RunStepOutputs,
  toRunData,
} from "./run.ts";

import {
  resolveRunReference,
  type RunReference,
  type RunReferenceDeps,
} from "./run_reference.ts";
import { withReapedHint } from "../retention/reaped.ts";
import type { RetentionWatermarkRepository } from "../../domain/retention/retention_watermark.ts";
import {
  startDiagnosticPhase,
  withDiagnosticArea,
} from "../../domain/diagnostics/diagnostic_phase.ts";
import {
  setActiveSpanAttributes,
  withGeneratorSpan,
  withSpan,
} from "../../infrastructure/tracing/mod.ts";
import { tracedArgument } from "./run_reference.ts";
import {
  isFinishedRun,
  NestedRunLink,
  type NestedRunLinkDeps,
} from "../../domain/workflows/nested_run_link.ts";
import type { SignalWaitSupport } from "../../domain/workflows/signal_wait_store.ts";
import type { EvaluatedWorkflowLookup } from "../../domain/workflows/abort_settlement.ts";
import { fanOutJobView } from "../../domain/workflows/fan_out_view.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";

/**
 * a missing nested run or broken link does not hold the run back (its resume
 * fails that step); a nested run whose record cannot be read does (its resume
 * is refused)
 */
export async function nestedWaitView(
  deps: NestedRunLinkDeps,
  run: WorkflowRun,
): Promise<Pick<WorkflowRunView, "nestedWaits" | "awaitingResume">> {
  const waits = run.findNestedWaits();
  if (waits.length === 0) {
    return run.isAwaitingResume() ? { awaitingResume: true } : {};
  }
  const link = new NestedRunLink(deps);
  const nestedWaits: NonNullable<WorkflowRunView["nestedWaits"]> = [];
  let allFinished = true;
  for (const wait of waits) {
    if (wait.link.kind !== "valid") continue;
    const resolved = await link.resolveChild(run, wait);
    const status = resolved.kind === "resolved"
      ? resolved.child.status
      : undefined;
    if (
      resolved.kind === "unreadable" ||
      (resolved.kind === "resolved" && !isFinishedRun(resolved.child))
    ) {
      allFinished = false;
    }
    nestedWaits.push({
      workflowId: wait.link.ref.workflowId,
      workflowName: wait.link.ref.workflowName,
      runId: wait.link.ref.runId,
      stepName: wait.stepName,
      ...(status ? { status } : {}),
    });
  }
  const awaitingResume = run.status === "suspended" &&
    run.findWaitingApprovalStep() === undefined &&
    run.findSignalWaits().length === 0 && allFinished;
  return {
    ...(nestedWaits.length > 0 ? { nestedWaits } : {}),
    ...(awaitingResume ? { awaitingResume } : {}),
  };
}

/**
 * the run record is not written, since only a resume writes a suspended run; a
 * wait whose outcome cannot be read is left open
 */
export async function showAcceptedSignals(
  signalWaits: SignalWaitSupport,
  view: WorkflowRunView,
): Promise<void> {
  if (!signalWaits.supported || view.status !== "suspended") return;
  for (const job of view.jobs) {
    for (const step of job.steps) {
      if (step.status !== "waiting" || !step.wait || step.wait.receipt) {
        continue;
      }
      try {
        const stored = await signalWaits.store.findOutcome(step.wait.id);
        if (stored.kind === "found" && stored.record.kind === "accepted") {
          step.wait.receipt = receiptForRunView(stored.record.receipt);
        }
      } catch {
        // Shown as the run record has it.
      }
    }
  }
}

export type AcceptedReceipts = ReadonlyMap<
  string,
  NonNullable<SignalWaitView["receipt"]>
>;

/**
 * receipts another copy of the run shows, keyed by wait id, go only onto a
 * step still waiting on that wait here; a failed read leaves the view as is
 */
export async function showReceiptsFrom(
  receiptsOf: (runId: string) => Promise<AcceptedReceipts>,
  view: WorkflowRunView,
): Promise<void> {
  if (view.status !== "suspended") return;
  const waiting = view.jobs.flatMap((job) => job.steps).filter((step) =>
    step.status === "waiting" && step.wait !== undefined && !step.wait.receipt
  );
  if (waiting.length === 0) return;
  let receipts: AcceptedReceipts;
  try {
    receipts = await receiptsOf(view.id);
  } catch {
    return;
  }
  for (const step of waiting) {
    const receipt = receipts.get(step.wait!.id);
    if (receipt !== undefined && receipt.waitId === step.wait!.id) {
      step.wait!.receipt = { ...receipt };
    }
  }
}

/**
 * the receipts on steps still waiting in another copy's view of the run,
 * keyed by wait id; that view is another process's answer, so anything not in
 * the shape of one is left out
 */
export function receiptsOfRunView(
  view: unknown,
  runId: string,
): AcceptedReceipts {
  const receipts = new Map<string, NonNullable<SignalWaitView["receipt"]>>();
  const data = view as Partial<WorkflowRunView> | null;
  if (data?.id !== runId || !Array.isArray(data.jobs)) return receipts;
  for (const job of data.jobs) {
    for (const step of Array.isArray(job?.steps) ? job.steps : []) {
      const receipt = step?.status === "waiting"
        ? step.wait?.receipt
        : undefined;
      if (
        receipt !== undefined && typeof receipt.id === "string" &&
        receipt.waitId === step.wait?.id
      ) {
        receipts.set(receipt.waitId, receipt);
      }
    }
  }
  return receipts;
}

/**
 * the policy comes from the run's own evaluated workflow, never the current
 * definition, which an edit may have changed; without it the policy is left out
 */
export async function showFanOutJobs(
  run: WorkflowRun,
  view: WorkflowRunView,
  findEvaluatedWorkflow?: EvaluatedWorkflowLookup,
): Promise<void> {
  const planned = run.jobs.filter((job) => job.fanOutPlan !== undefined);
  if (planned.length === 0) return;
  let evaluated: Workflow | null = null;
  const evaluatedId = run.runPlan?.evaluatedWorkflowId;
  if (findEvaluatedWorkflow && evaluatedId) {
    try {
      evaluated = await findEvaluatedWorkflow(evaluatedId);
    } catch {
      // Shown without the policy.
    }
  }
  const resumedAt = run.resumedAt?.toISOString();
  for (const job of planned) {
    const jobView = view.jobs.find((candidate) =>
      candidate.name === job.jobName
    );
    if (jobView === undefined) continue;
    const policy = evaluated?.getJob(job.jobName)?.fanOutPolicy;
    const built = fanOutJobView(job.toData(), {
      resumedAt,
      policy,
      mask: (text) => run.mask(text),
    });
    if (built === undefined) continue;
    const fanOut: FanOutRunView = {
      ...built,
      gates: built.gates.map((gate) => {
        const approval = jobView.steps.find((step) => step.name === gate.step)
          ?.approval;
        return approval !== undefined ? { ...gate, approval } : gate;
      }),
    };
    jobView.fanOut = fanOut;
  }
}

export type WorkflowHistoryGetEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowRunView }
  | { kind: "error"; error: SwampError };

export interface WorkflowHistoryGetDeps extends RunReferenceDeps {
  getRunPath: (workflowId: WorkflowId, runId: string) => string | undefined;
  /**
   * reads the nested runs a run's steps wait on, to derive whether it can
   * resume; without it nested waits are not resolved
   */
  nestedLink?: NestedRunLinkDeps;
  signalWaits?: SignalWaitSupport;
  /**
   * where accepted receipts are read when this checkout cannot read wait
   * outcomes itself: in team mode, serve's copy of the run
   */
  acceptedReceipts?: (runId: string) => Promise<AcceptedReceipts>;
  resolveStepOutputs: (
    run: WorkflowRun,
    signal?: AbortSignal,
    allAttributes?: boolean,
  ) => Promise<RunStepOutputs>;
  retentionWatermarks?: RetentionWatermarkRepository;
  /** the run's evaluated workflow, for a fan-out job's policy */
  findEvaluatedWorkflow?: EvaluatedWorkflowLookup;
  /** a running run's start journal, so a step it shows started reads running */
  findStepStarts?: (
    workflowId: WorkflowId,
    runId: WorkflowRun["id"],
  ) => Promise<StepStart[]>;
}

export interface WorkflowHistoryGetOptions {
  /**
   * Resolve step outputs and data attributes from the datastore. Leave unset
   * when the caller does not render them, so no data is read.
   */
  includeOutputs?: boolean;
  /**
   * reads every resource past the run's attribute budget, for a caller that
   * keeps only the merged step outputs and never the per-artifact attributes
   */
  allAttributes?: boolean;
  /**
   * The argument, already resolved with resolveRunReference. The read acts
   * on exactly this and does not look the argument up again.
   */
  reference?: RunReference;
  /**
   * stops resolving step outputs once it aborts; the read then fails with its
   * reason
   */
  signal?: AbortSignal;
}

/**
 * canRead limits which resources' attributes may appear in step outputs (serve
 * passes the principal's data-read decision); sensitive fields are shown as
 * stored, never resolved from their vault
 */
export function createWorkflowHistoryGetDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  injectedWorkflowRepo?: WorkflowRepository,
  canRead?: ResourceReadPolicy,
  signalWaits?: SignalWaitSupport,
  /**
   * the repository context's lookup, so a run record or step output the v3 read
   * model could not materialise fails loudly
   */
  unreadableContent?: UnreadableContentLookup,
  /** a forwarded record's link is shown only if its child links back */
  recordsAreForwarded?: boolean,
): WorkflowHistoryGetDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const workflowRepo: WorkflowRepository = injectedWorkflowRepo ??
    new YamlWorkflowRepository(repoDir);
  const runRepo = new YamlWorkflowRunRepository(
    repoDir,
    undefined,
    dsPath(SWAMP_SUBDIRS.workflowRuns),
    undefined,
    undefined,
    unreadableContent,
  );
  runRepo.recordsAreForwarded = recordsAreForwarded === true;
  const evaluatedRepo = new YamlEvaluatedWorkflowRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.workflowsEvaluated),
    undefined,
    unreadableContent,
  );
  return {
    findEvaluatedWorkflow: (runId) => evaluatedRepo.findByRunId(runId),
    isPartialId,
    nestedLink: { runRepo, workflowRepo },
    signalWaits,
    matchRunByPartialId: createRunMatcher(runRepo),
    findWorkflow: async (idOrName) =>
      await workflowRepo.findByName(idOrName) ??
        await workflowRepo.findById(createWorkflowId(idOrName)),
    findLatestRun: (workflowId) => runRepo.findLatestByWorkflowId(workflowId),
    findStepStarts: (workflowId, runId) =>
      runRepo.findStepStarts(workflowId, runId),
    getRunPath: (workflowId, runId) =>
      runRepo.getPath(workflowId, createWorkflowRunId(runId)),
    resolveStepOutputs: (run, signal, allAttributes) =>
      withDiagnosticArea("step_outputs", async () => {
        // Opened per call: only callers that render outputs pay for it.
        const opening = startDiagnosticPhase("catalog_open");
        let catalogStore: ReturnType<typeof createCatalogStore> | undefined;
        let dataRepo: FileSystemUnifiedDataRepository;
        try {
          catalogStore = createCatalogStore(repoDir, datastoreResolver);
          dataRepo = new FileSystemUnifiedDataRepository(
            repoDir,
            dsPath(SWAMP_SUBDIRS.data),
            catalogStore,
            undefined,
            undefined,
            namespaceFromResolver(datastoreResolver),
            undefined,
            undefined,
            undefined,
            unreadableContent,
          );
          opening.end();
        } catch (error) {
          opening.fail(error);
          catalogStore?.close();
          throw error;
        }
        try {
          let resourcesRead = 0;
          let resourcesDenied = 0;
          let childRunsRead = 0;
          const walk = startDiagnosticPhase("output_walk");
          const tally = walk.tally;
          const childRuns = new Set<string>();
          const readAttributes = createDataRepositoryAttributeReader(dataRepo);
          const budget = allAttributes ? undefined : new RunAttributeBudget();
          const countedRead: ResourceAttributeReader = (ref) => {
            resourcesRead++;
            return readAttributes(ref);
          };
          const resolver = new StepOutputResolver({
            readAttributes: budget ? budget.wrap(countedRead) : countedRead,
            findChildRun: async (workflowId, runId) => {
              childRunsRead++;
              if (walk.recording) {
                childRuns.add(JSON.stringify([workflowId, runId]));
              }
              const found = await tally.measure(
                "child_run_lookup",
                () =>
                  runRepo.findById(
                    createWorkflowId(workflowId),
                    createWorkflowRunId(runId),
                  ),
              );
              if (!found) tally.add("child_runs_missing");
              return found;
            },
            canRead: canRead && (async (ref) => {
              let allowed: boolean;
              try {
                // The owner lookup inside measures itself into this tally,
                // so it is not counted as authorization too.
                allowed = await tally.measure("authorize", () => canRead(ref));
              } catch (error) {
                // A cancel is the walk's outcome, not a failed decision.
                if (!signal?.aborted) tally.add("authorize_errors");
                throw error;
              }
              tally.add(allowed ? "authorize_allowed" : "authorize_denied");
              if (!allowed) resourcesDenied++;
              return allowed;
            }),
            signal,
          });
          // Counted on every exit, zeros included, so a failed or cancelled
          // walk reports what it reached and a branch it skipped reads 0.
          const countWalk = (result: "completed" | "partial") => {
            tally.add("resources_attempted", resourcesRead);
            tally.add("child_run_lookups", childRunsRead);
            tally.add("child_runs_unique", childRuns.size);
            for (
              const key of [
                "reads_succeeded",
                "reads_missing",
                "reads_failed",
                "parse_failed",
                "parse_not_object",
                "content_bytes",
                "child_runs_missing",
                ...(canRead
                  ? [
                    "authorize_allowed",
                    "authorize_denied",
                    "authorize_errors",
                    "owner_lookups",
                    "owner_lookups_reused",
                  ]
                  : []),
              ]
            ) tally.add(key, 0);
            walk.attributes({ "swamp.diagnostic.result": result });
          };
          try {
            const outputs = await walk.run(() =>
              resolveRunStepOutputs(run, resolver, budget)
            );
            countWalk("completed");
            walk.end();
            return outputs;
          } catch (error) {
            countWalk("partial");
            walk.fail(error);
            throw error;
          } finally {
            setActiveSpanAttributes({
              "step_outputs.resources_read": resourcesRead,
              "step_outputs.resources_denied": resourcesDenied,
              "step_outputs.child_runs_read": childRunsRead,
            });
          }
        } finally {
          catalogStore.close();
        }
      }, signal),
  };
}

export async function* workflowHistoryGet(
  _ctx: LibSwampContext,
  deps: WorkflowHistoryGetDeps,
  runIdOrWorkflow: string,
  options: WorkflowHistoryGetOptions = {},
): AsyncIterable<WorkflowHistoryGetEvent> {
  yield* withGeneratorSpan(
    "swamp.workflow.history.get",
    {
      "workflow.id_or_name": tracedArgument(runIdOrWorkflow),
      "history.include_outputs": options.includeOutputs === true,
    },
    (async function* () {
      yield { kind: "resolving" };

      const reference = options.reference ??
        await resolveRunReference(deps, runIdOrWorkflow);
      let run: WorkflowRun;
      switch (reference.kind) {
        case "run":
          run = reference.run;
          break;
        case "ambiguous":
          yield {
            kind: "error",
            error: validationFailed(
              `Ambiguous ID prefix "${runIdOrWorkflow}" matches:\n` +
                reference.ids.map((id) => `  ${id}`).join("\n"),
            ),
          };
          return;
        case "not_found":
          yield {
            kind: "error",
            error: await withReapedHint(
              {
                code: "not_found",
                message:
                  `No workflow run or workflow found: ${runIdOrWorkflow}`,
                details: {
                  entityType: "Workflow run or workflow",
                  idOrName: runIdOrWorkflow,
                },
              },
              "workflowRuns",
              deps.retentionWatermarks,
            ),
          };
          return;
        case "workflow":
          if (!reference.latest) {
            yield {
              kind: "error",
              error: await withReapedHint(
                notFound(
                  "Workflow run",
                  `no runs for workflow: ${reference.workflow.name}`,
                ),
                "workflowRuns",
                deps.retentionWatermarks,
                reference.workflow.id,
              ),
            };
            return;
          }
          run = reference.latest;
      }
      if (run.status === "running" && deps.findStepStarts) {
        run.applyStepStarts(
          await deps.findStepStarts(run.workflowId as WorkflowId, run.id),
        );
      }

      setActiveSpanAttributes({
        "workflow.name": run.workflowName,
        "workflow.id": run.workflowId,
        "workflow.run_id": run.id,
        "workflow.run.status": run.status,
      });
      const path = deps.getRunPath(
        run.workflowId as WorkflowId,
        run.id,
      );
      const stepOutputs = options.includeOutputs
        ? await withSpan(
          "swamp.workflow.step_outputs.resolve",
          {},
          () =>
            deps.resolveStepOutputs(
              run,
              options.signal,
              options.allAttributes,
            ),
        )
        : undefined;
      const data = toRunData(run, path, undefined, stepOutputs);
      const nestedLink = deps.nestedLink;
      if (nestedLink) {
        const view = () => nestedWaitView(nestedLink, run);
        Object.assign(
          data,
          run.findNestedWaits().length > 0
            ? await withSpan("swamp.workflow.nested_waits.resolve", {}, view)
            : await view(),
        );
      }
      await showFanOutJobs(run, data, deps.findEvaluatedWorkflow);
      const signalWaits = deps.signalWaits;
      if (signalWaits?.supported && data.status === "suspended") {
        await withSpan(
          "swamp.workflow.signal_waits.resolve",
          {},
          () => showAcceptedSignals(signalWaits, data),
        );
      } else if (deps.acceptedReceipts && data.status === "suspended") {
        await withSpan(
          "swamp.workflow.signal_waits.resolve",
          {},
          () => showReceiptsFrom(deps.acceptedReceipts!, data),
        );
      }

      yield { kind: "completed", data };
    })(),
  );
}
