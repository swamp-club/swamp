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

import type { InitiatorCheck } from "../../domain/models/initiator_check.ts";
import type { LinkedInitiator } from "../../domain/models/linked_initiator.ts";
import { RunWarnings } from "../models/run_warnings.ts";
import { receiptForRunView } from "../../domain/workflows/signal_wait.ts";
import type { RunHandover } from "../../domain/workflows/run_handover.ts";
import type { FanOutGatePrompt } from "../../domain/workflows/fan_out_gates.ts";
import { getLogger } from "@logtape/logtape";
import { cancelled, datastoreOutageOf, type SwampError } from "../errors.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type {
  WorkflowExecutionEvent,
  WorkflowExecutionService,
} from "../../domain/workflows/execution_service.ts";
import { markErrorPaths } from "../../domain/errors.ts";
import type { MethodExecutionEvent } from "../../domain/models/method_events.ts";
import type { EnvVarUsageDetail } from "../../domain/models/validation_service.ts";
import {
  jsonByteLengthWithin,
  RESOURCE_ATTRIBUTE_CAP_BYTES,
  ResourceAttributeBudget,
} from "../../domain/models/resource_attribute_budget.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import { findWorkflowById } from "../../domain/workflows/workflow_lookup.ts";
import type {
  ApprovalDecisionData,
  SignalItem,
  WorkflowRun,
} from "../../domain/workflows/workflow_run.ts";
import type { StepRun } from "../../domain/workflows/workflow_run.ts";
import {
  createDataRepositoryAttributeReader,
  type ResolvedStepOutputs,
  type ResourceAttributeReader,
  type ResourceReadPolicy,
  StepOutputResolver,
  type StepResourceRef,
} from "../../domain/workflows/step_output_resolver.ts";
import type { WebhookPayload } from "../../domain/expressions/model_resolver.ts";
import { checkRunInputs } from "../../domain/workflows/run_input_check.ts";
import type {
  ApprovalView,
  StepArtifactsData,
  StepRunView,
  WorkflowRunView,
} from "./workflow_run_view.ts";
import type { AssertSeverity } from "../../domain/workflows/step_task.ts";
import type { ReportResultView } from "../models/model_method_run_view.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import {
  coerceInputTypes,
  type InputValidationError,
} from "../../domain/inputs/mod.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import { createEphemeralStore } from "../../infrastructure/persistence/ephemeral_store.ts";
import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import {
  withGeneratorSpan,
  withGeneratorTraceContext,
} from "../../infrastructure/tracing/mod.ts";
import { WorkflowTelemetryBridge } from "./telemetry_bridge.ts";
import {
  findBrokenWorkflow,
  findMisnamedWorkflow,
  type MisnamedWorkflow,
  workflowsDirFor,
} from "./broken_workflow.ts";
import {
  type SkippedSupersedeData,
  type SupersedeDeps,
  supersedeMatchInputs,
  supersedeSuspendedRuns,
} from "./supersede.ts";
import type { RunStartKeyData } from "../../domain/workflows/run_start_key.ts";
import type { EvaluatedWorkflowCache } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import type { DetachedNestedRunData } from "./nested_runs.ts";
import {
  type CascadedNestedRunData,
  nestedCascadeFields,
} from "./nested_cascade.ts";

export interface WorkflowRunJobInfo {
  id: string;
  stepCount: number;
  dependsOn: string[];
}

export type WorkflowRunEvent =
  | { kind: "validating_inputs" }
  | {
    kind: "superseded_runs";
    cancelledRunIds: string[];
    detachedNestedRuns?: DetachedNestedRunData[];
    cancelledNestedRuns?: CascadedNestedRunData[];
    stopRequestedNestedRuns?: CascadedNestedRunData[];
    skippedRuns?: SkippedSupersedeData[];
  }
  | { kind: "evaluating_workflow" }
  | {
    kind: "started";
    runId: string;
    /**
     * Set on the started event of a nested workflow's run: the id of the run
     * whose step called it. Consumers that track a run by id act only on a
     * started event without it.
     */
    parentRunId?: string;
    workflowName: string;
    /** the run record's start; absent from an older serve */
    startedAt?: string;
    jobs: WorkflowRunJobInfo[];
  }
  | { kind: "job_started"; jobId: string; startedAt?: string }
  | { kind: "job_completed"; jobId: string; status: string }
  | { kind: "job_skipped"; jobId: string }
  | Extract<
    WorkflowExecutionEvent,
    {
      kind:
        | "job_fanout_planned"
        | "job_fanout_waiting"
        | "job_fanout_summary"
        | "job_fanout_batch_started"
        | "job_fanout_lane_delayed"
        | "job_fanout_halted";
    }
  >
  | {
    kind: "step_started";
    jobId: string;
    stepId: string;
    startedAt?: string;
    forEachTemplate?: string;
    forEachIndex?: number;
  }
  | {
    kind: "step_completed";
    jobId: string;
    stepId: string;
    executor?: string;
    forEachTemplate?: string;
    forEachIndex?: number;
  }
  | {
    kind: "step_skipped";
    jobId: string;
    stepId: string;
    reason?: "guarded" | "dependency" | "empty_collection";
    guardExpression?: string;
    /** the authored forEach.in text of a step whose collection was empty */
    collectionExpression?: string;
    guardResult?: unknown;
    forEachTemplate?: string;
    forEachIndex?: number;
  }
  | {
    kind: "approval_requested";
    runId: string;
    workflowName?: string;
    jobId: string;
    stepId: string;
    prompt: string;
    timeout?: number;
    fanOutGate?: FanOutGatePrompt;
  }
  | {
    kind: "signal_wait_requested";
    runId: string;
    workflowName?: string;
    jobId: string;
    stepId: string;
    waitId: string;
    deadline: string;
    key?: string;
    scope?: string;
  }
  | {
    kind: "step_failed";
    jobId: string;
    stepId: string;
    error: string;
    errorCode?: string;
    allowedFailure?: boolean;
    nestedRun?: { workflowId: string; workflowName: string };
    modelName?: string;
    methodName?: string;
    /**
     * on a wait_key_held failure: the open wait that holds the key, as its own
     * registration names it; the error stays bare
     */
    waitKeyHolder?: WaitKeyHolder;
    forEachTemplate?: string;
    forEachIndex?: number;
  }
  | {
    kind: "model_resolved";
    jobId: string;
    stepId: string;
    modelName: string;
    modelType: string;
    modelId: string;
    methodName: string;
  }
  | {
    kind: "env_var_warning";
    jobId: string;
    stepId: string;
    modelName: string;
    envVars: EnvVarUsageDetail[];
    message: string;
  }
  | {
    /** the behavior existed, so the step's definitionTags were not set on it */
    kind: "definition_tags_not_applied";
    jobId: string;
    stepId: string;
    definitionName: string;
    tagKeys: string[];
    message: string;
  }
  | {
    kind: "method_executing";
    jobId: string;
    stepId: string;
    modelName: string;
    methodName: string;
  }
  | {
    kind: "method_output";
    jobId: string;
    stepId: string;
    modelName: string;
    methodName: string;
    stream: "stdout" | "stderr";
    line: string;
  }
  | {
    kind: "step_queued";
    jobId: string;
    stepId: string;
    requirement: string;
  }
  | {
    kind: "step_target_disconnected";
    jobId: string;
    stepId: string;
    target: string;
  }
  | {
    kind: "method_event";
    jobId: string;
    stepId: string;
    modelName: string;
    methodName: string;
    event: MethodExecutionEvent;
  }
  | {
    kind: "assert_result";
    jobId: string;
    stepId: string;
    passed: boolean;
    message: string;
    severity: AssertSeverity;
    expr: string;
    error?: string;
  }
  | {
    kind: "report_started";
    reportName: string;
    scope: string;
    jobId?: string;
    stepId?: string;
  }
  | {
    kind: "report_completed";
    reportName: string;
    scope: string;
    markdown: string;
    json: Record<string, unknown>;
    jobId?: string;
    stepId?: string;
  }
  | {
    kind: "report_failed";
    reportName: string;
    scope: string;
    error: string;
    jobId?: string;
    stepId?: string;
  }
  | { kind: "completed"; run: WorkflowRunView }
  | { kind: "cancelled"; run: WorkflowRunView; reason?: string }
  | { kind: "parked"; run: WorkflowRunView }
  | {
    kind: "suspended";
    run: WorkflowRunView;
    jobId: string;
    stepId: string;
    prompt: string;
    timeout?: number;
    fanOutGate?: FanOutGatePrompt;
    /**
     * set when the run suspended on a nested workflow step waiting on a
     * suspended child run; jobId and stepId are then the nested step
     */
    nested?: { workflowName: string; runId: string };
    /**
     * set when the run suspended on a step waiting for a signal; jobId and
     * stepId are then that step
     */
    wait?: { id: string; deadline: string; key?: string; scope?: string };
    /**
     * open signal waits held by nested runs, each at the innermost run that has
     * to act; a run on a server learns of them only here, as
     * signal_wait_requested is not sent to a client
     */
    nestedSignalWaits?: NestedSignalWaitData[];
  }
  | { kind: "error"; error: SwampError };

export interface NestedSignalWaitData {
  workflowId: string;
  workflowName: string;
  runId: string;
  jobId: string;
  stepId: string;
  waitId: string;
  deadline: string;
  key?: string;
  scope?: string;
}

export interface WaitKeyHolder {
  workflowId: string;
  workflowName: string;
  key: string;
  scope?: string;
  runId: string;
  stepName: string;
  waitId: string;
}

/**
 * lives in libswamp so it stays free of domain.telemetry imports beyond DTO
 * shapes; non-CLI consumers pass undefined to no-op
 */
export interface WorkflowTelemetrySink {
  recordChildInvocation(
    invocation:
      import("../../domain/telemetry/command_invocation.ts").CommandInvocationData,
    startedAt: Date,
    completedAt: Date,
    error: Error | null,
    parentInvocationId: string,
    workflowContext:
      import("../../domain/telemetry/workflow_context.ts").WorkflowContextData,
  ): Promise<void>;
  readonly parentInvocationId: string;
}

export interface WorkflowRunDeps {
  workflowRepo: WorkflowRepository;
  runRepo: WorkflowRunRepository;
  repoDir: string;
  lookupWorkflow: (
    repo: WorkflowRepository,
    idOrName: string,
  ) => Promise<Workflow | null>;
  createExecutionService: (
    workflowRepo: WorkflowRepository,
    runRepo: WorkflowRunRepository,
    repoDir: string,
    catalogStore: CatalogStore,
    ephemeralRepo?: UnifiedDataRepository,
    ephemeralCatalog?: CatalogStore,
  ) => WorkflowExecutionService;
  catalogStore: CatalogStore;
  dataRepo?: UnifiedDataRepository;
  definitionRepo?: DefinitionRepository;
  telemetrySink?: WorkflowTelemetrySink;
  /**
   * supersedes matching-input suspended runs and loads the evaluated cache a
   * --last-evaluated run replays; without it nothing is superseded and the
   * execution service loads the cache itself
   */
  supersede?: SupersedeDeps;
  /**
   * reads the attributes of the run's data back from the datastore for the
   * completed event; a dep, never an input, as serve must not grant it
   */
  resolveCompletedOutputs?: boolean;
  /** lowers the run's attribute budget; production runs leave it at the default */
  resourceAttributeCapBytes?: number;
  /**
   * handed the live completed run, whose never-persisted sensitive values are
   * the only mask for its data, before the completed event is yielded; a dep,
   * never an input
   */
  onCompletedRun?: (run: WorkflowRun) => void;
}

export interface WorkflowRunInput {
  workflowIdOrName: string;
  handover?: RunHandover;
  /**
   * Treat `workflowIdOrName` as a workflow id the caller already resolved,
   * and look it up by id only — here and in the execution service — so the
   * run executes the workflow the caller authorized.
   */
  byId?: boolean;
  /**
   * With `byId`, the name the caller authorized: ids are not guaranteed
   * unique, so only a workflow with this name and the id is accepted.
   */
  expectedName?: string;
  lastEvaluated?: boolean;
  inputs?: Record<string, unknown>;
  /**
   * Verified webhook request payload, set only for webhook-triggered runs.
   * `executeWorkflowWithLocks` CEL-evaluates the workflow's `trigger.inputs`
   * against this payload to produce baseline inputs before validation.
   */
  webhook?: WebhookPayload;
  runtimeTags?: Record<string, string>;
  verbose?: boolean;
  skipAllReports?: boolean;
  skipReportNames?: string[];
  skipReportLabels?: string[];
  reportNames?: string[];
  reportLabels?: string[];
  swampSha?: string;
  skipCheckNames?: string[];
  skipCheckLabels?: string[];
  skipAllChecks?: boolean;
  traceparent?: string;
  tracestate?: string;
  assertFailOnSeverity?: AssertSeverity;
  initiatedBy?: string;
  client?: string;
  /** serve-internal: the name serve knows for initiatedBy; never set from a client */
  initiatedByUsername?: string;
  /** serve-internal: serve checked who started this run; never set from a client */
  initiatorChecked?: InitiatorCheck;
  /** serve-internal: serve found the link the starting app acts under; never set from a client */
  initiatorLinked?: LinkedInitiator;
  startKey?: RunStartKeyData;
  /** serve-internal: the item a signal started the run for; never set from a client */
  signalItem?: SignalItem;
  /** serve-internal: the id a webhook delivery was told; never set from a client */
  runId?: string;
  /** serve-internal: refuses the run rather than starting it under another id */
  runIdRequired?: boolean;
  instanceId?: string;
  triggerSource?: string;
  noSupersede?: boolean;
}

function viewStatus(
  status: WorkflowRun["jobs"][number]["status"],
): StepRunView["status"] {
  return status === "waiting_signal" ? "waiting" : status;
}

export function extractStepArtifacts(
  step: StepRun,
  resolved?: ResolvedStepOutputs,
): StepArtifactsData | undefined {
  if (step.output === undefined || step.output === null) {
    return undefined;
  }

  const output = step.output as Record<string, unknown>;

  if (
    typeof output.stdout === "string" || typeof output.exitCode === "number"
  ) {
    const artifacts: StepArtifactsData = {};
    if (output.stdout) artifacts.stdout = output.stdout as string;
    if (output.stderr) artifacts.stderr = output.stderr as string;
    if (typeof output.exitCode === "number") {
      artifacts.exitCode = output.exitCode;
    }
    return Object.keys(artifacts).length > 0 ? artifacts : undefined;
  }

  // A model method output keeps no attributes on the run record; they come
  // from the step's resolved outputs when the caller resolved them.
  if (output.type === "model_method") {
    return resolved?.outputs ? { dataAttributes: resolved.outputs } : undefined;
  }

  return undefined;
}

function mapApprovalDecision(
  decision: ApprovalDecisionData,
  stepStartedAt: Date | undefined,
): ApprovalView {
  if (decision.approved) {
    const view: ApprovalView = {
      status: "approved",
      approvedBy: decision.decidedBy,
      ...(decision.decidedByUsername !== undefined
        ? { approvedByUsername: decision.decidedByUsername }
        : {}),
      approvedAt: decision.decidedAt,
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      ...(decision.client !== undefined ? { client: decision.client } : {}),
    };
    if (stepStartedAt) {
      const decidedMs = new Date(decision.decidedAt).getTime();
      view.approvalDuration = decidedMs - stepStartedAt.getTime();
    }
    return view;
  }
  return {
    status: "rejected",
    rejectedBy: decision.decidedBy,
    ...(decision.decidedByUsername !== undefined
      ? { rejectedByUsername: decision.decidedByUsername }
      : {}),
    rejectedAt: decision.decidedAt,
    reason: decision.reason,
    ...(decision.client !== undefined ? { client: decision.client } : {}),
  };
}

export type RunStepOutputs = Record<
  string,
  Record<string, ResolvedStepOutputs>
>;

/**
 * one run's budget over its post-run attribute reads; resolution is sequential,
 * so the omissions drawn after a step's resolve, its child runs' included,
 * belong to that step
 */
export class RunAttributeBudget {
  readonly #budget: ResourceAttributeBudget;
  #stepOmitted: string[] = [];
  #childReads = false;

  constructor(capBytes: number = RESOURCE_ATTRIBUTE_CAP_BYTES) {
    this.#budget = new ResourceAttributeBudget(capBytes);
  }

  // a recorded size is decided before the read, so content past the budget is
  // never loaded; JSON is never zero bytes, so a size of 0 counts as unrecorded
  // and is measured after the read
  wrap(read: ResourceAttributeReader): ResourceAttributeReader {
    const omit = (ref: StepResourceRef) => {
      this.#stepOmitted.push(ref.dataId);
      return undefined;
    };
    return async (ref) => {
      if (this.#budget.exhausted) return omit(ref);
      if (this.#childReads) return await read(ref);
      if (ref.size !== undefined && ref.size > 0) {
        return this.#budget.admit(ref.size) ? await read(ref) : omit(ref);
      }
      const attributes = await read(ref);
      if (attributes === undefined) return undefined;
      const bytes = new TextEncoder().encode(JSON.stringify(attributes)).length;
      return this.#budget.admit(bytes) ? attributes : omit(ref);
    };
  }

  /**
   * a parent renders a child run's merged outputs, never its artifacts, so the
   * child's reads go uncharged and each child step's merged outputs are charged
   * instead; a child step refused here is left out with its records omitted
   */
  async resolveChild(
    resolve: () => Promise<ResolvedStepOutputs>,
  ): Promise<ResolvedStepOutputs> {
    this.#childReads = true;
    let resolved: ResolvedStepOutputs;
    try {
      resolved = await resolve();
    } finally {
      this.#childReads = false;
    }
    if (!resolved.outputs) return resolved;
    const kept: Record<string, unknown> = {};
    const refused = new Set<string>();
    for (const [stepName, value] of Object.entries(resolved.outputs)) {
      const remaining = this.#budget.capBytes - this.#budget.admittedBytes;
      const bytes = this.#budget.exhausted
        ? undefined
        : measuredWithin(value, remaining);
      if (this.#budget.admit(bytes ?? remaining + 1)) {
        // An own key: a step may be named __proto__.
        Object.defineProperty(kept, stepName, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        continue;
      }
      refused.add(stepName);
      for (const group of resolved.sources ?? []) {
        if (group.path[0] !== stepName) continue;
        for (const record of group.records) this.#stepOmitted.push(record.id);
      }
    }
    // a refused step's records hold its attributes; dropped so they are freed
    const sources = resolved.sources?.filter((group) =>
      !refused.has(group.path[0])
    );
    return {
      ...resolved,
      outputs: Object.keys(kept).length > 0 ? kept : undefined,
      sources: sources && sources.length > 0 ? sources : undefined,
    };
  }

  takeStepOmitted(): string[] | undefined {
    const omitted = this.#stepOmitted;
    this.#stepOmitted = [];
    return omitted.length > 0 ? omitted : undefined;
  }
}

// a value that cannot be measured is refused like one past the budget, so it
// never reaches the catch that drops the whole run's attributes
function measuredWithin(value: unknown, limit: number): number | undefined {
  try {
    return jsonByteLengthWithin(value, limit);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function isWorkflowStepOutput(output: unknown): boolean {
  return typeof output === "object" && output !== null &&
    (output as { type?: unknown }).type === "workflow";
}

/** with a budget, its resolver must read through budget.wrap */
export async function resolveRunStepOutputs(
  run: WorkflowRun,
  resolver: StepOutputResolver,
  budget?: RunAttributeBudget,
): Promise<RunStepOutputs> {
  const resolved: RunStepOutputs = {};
  for (const job of run.jobs) {
    const steps: Record<string, ResolvedStepOutputs> = {};
    for (const step of job.steps) {
      budget?.takeStepOmitted();
      const outputs = budget && isWorkflowStepOutput(step.output)
        ? await budget.resolveChild(() => resolver.resolve(step))
        : await resolver.resolve(step);
      const omitted = budget?.takeStepOmitted();
      if (omitted) outputs.attributesOmitted = omitted;
      steps[step.stepName] = outputs;
    }
    resolved[job.jobName] = steps;
  }
  return resolved;
}

const runLogger = getLogger(["swamp", "workflow", "run"]);

/**
 * the attributes of a finished run's data, read from the datastore as local
 * history get reads them; a missing resource is left out, and a walk that
 * fails or is aborted gives undefined
 */
export async function resolveCompletedRunOutputs(
  run: WorkflowRun,
  dataRepo: UnifiedDataRepository,
  runRepo: WorkflowRunRepository,
  signal?: AbortSignal,
  canRead?: ResourceReadPolicy,
  readAttributes: ResourceAttributeReader = createDataRepositoryAttributeReader(
    dataRepo,
  ),
  attributeCapBytes: number = RESOURCE_ATTRIBUTE_CAP_BYTES,
): Promise<RunStepOutputs | undefined> {
  const budget = new RunAttributeBudget(attributeCapBytes);
  const resolver = new StepOutputResolver({
    readAttributes: budget.wrap(readAttributes),
    findChildRun: (workflowId, runId) =>
      runRepo.findById(
        createWorkflowId(workflowId),
        createWorkflowRunId(runId),
      ),
    canRead,
    namespace: dataRepo.namespace,
    signal,
  });
  try {
    return await resolveRunStepOutputs(run, resolver, budget);
  } catch (error) {
    // The run is already saved; only its summary goes without attributes.
    runLogger.debug`Data attributes of run ${run.id} not read: ${error}`;
    return undefined;
  }
}

export interface ExecutionEventWithOutputs {
  event: WorkflowExecutionEvent;
  stepOutputs?: RunStepOutputs;
}

/**
 * holds the completed event until the source ends: the execution service saves
 * the run after yielding it, and a read before then would delay that save
 */
export async function* deferCompletedForOutputs(
  source: AsyncIterable<WorkflowExecutionEvent>,
  resolve?: (run: WorkflowRun) => Promise<RunStepOutputs | undefined>,
): AsyncGenerator<ExecutionEventWithOutputs> {
  if (!resolve) {
    for await (const event of source) yield { event };
    return;
  }
  let held: WorkflowExecutionEvent | undefined;
  try {
    for await (const event of source) {
      if (event.kind === "completed") {
        held = event;
        continue;
      }
      yield { event };
    }
  } catch (error) {
    // a run that stops with an error yields completed first, then throws
    if (held?.kind === "completed") {
      const completed = held;
      held = undefined;
      yield { event: completed, stepOutputs: await resolve(completed.run) };
    }
    throw error;
  }
  if (held?.kind === "completed") {
    yield { event: held, stepOutputs: await resolve(held.run) };
  }
}

/** placed and masked through toRunData, so the live run's sensitive values apply */
export function withRunStepOutputs(
  view: WorkflowRunView,
  run: WorkflowRun,
  stepOutputs: RunStepOutputs,
  verbose?: boolean,
): WorkflowRunView {
  const resolved = toRunData(run, view.path, verbose, stepOutputs);
  return {
    ...view,
    jobs: view.jobs.map((job) => {
      const resolvedJob = resolved.jobs.find((j) => j.name === job.name);
      if (!resolvedJob) return job;
      return {
        ...job,
        steps: job.steps.map((step) => {
          const from = resolvedJob.steps.find((s) => s.name === step.name);
          if (!from) return step;
          return {
            ...step,
            ...(from.dataArtifacts !== undefined
              ? { dataArtifacts: from.dataArtifacts }
              : {}),
            ...(from.outputs !== undefined ? { outputs: from.outputs } : {}),
            ...(from.outputsPartial ? { outputsPartial: true as const } : {}),
            ...(from.artifacts !== undefined
              ? { artifacts: from.artifacts }
              : {}),
          };
        }),
      };
    }),
  };
}

function autoContinuationView(
  run: WorkflowRun,
): Pick<WorkflowRunView, "autoContinuation"> {
  const record = run.autoContinuation;
  if (record === undefined) return {};
  const { holder: _holder, refused, ...shown } = record;
  return {
    autoContinuation: {
      ...shown,
      ...(refused !== undefined
        ? {
          refused: {
            at: refused.at,
            reason: refused.reason,
            steps: refused.steps,
            message: refused.message,
          },
        }
        : {}),
    },
  };
}

export function toRunData(
  run: WorkflowRun,
  path?: string,
  verbose?: boolean,
  stepOutputs?: RunStepOutputs,
): WorkflowRunView {
  const startTime = run.startedAt?.getTime();
  const endTime = run.completedAt?.getTime();

  // value fields are shown through the run's one display view: recorded values
  // masked and, in a typed run, its sentinels
  const inputs = run.inputs && Object.keys(run.inputs).length > 0
    ? run.mask(run.inputs)
    : undefined;

  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    inputs,
    status: run.status,
    jobs: run.jobs.map((job) => {
      const jobStart = job.startedAt?.getTime();
      const jobEnd = job.completedAt?.getTime();

      return {
        name: job.jobName,
        status: viewStatus(job.status),
        steps: job.steps.map((step) => {
          const stepStart = step.startedAt?.getTime();
          const stepEnd = step.completedAt?.getTime();

          const stepData: StepRunView = {
            name: step.stepName,
            status: viewStatus(step.status),
            error: run.mask(step.error),
            ...(step.errorCode !== undefined
              ? { errorCode: step.errorCode }
              : {}),
            startedAt: step.startedAt?.toISOString(),
            completedAt: step.completedAt?.toISOString(),
            duration: stepStart && stepEnd ? stepEnd - stepStart : undefined,
          };

          const resolved = stepOutputs?.[job.jobName]?.[step.stepName];

          if (verbose) {
            const artifacts = extractStepArtifacts(step, resolved);
            if (artifacts) {
              const { exitCode, ...content } = artifacts;
              stepData.artifacts = {
                ...run.maskOutput(content),
                ...(exitCode !== undefined ? { exitCode } : {}),
              };
            }
          }

          if (step.dataArtifacts && step.dataArtifacts.length > 0) {
            const omitted = new Set(resolved?.attributesOmitted);
            stepData.dataArtifacts = step.dataArtifacts.map((a) => ({
              dataId: a.dataId,
              name: a.name,
              version: a.version,
              tags: a.tags,
              attributes: run.maskOutput(
                resolved?.attributesByDataId[a.dataId],
              ),
              ...(omitted.has(a.dataId)
                ? { attributesOmitted: true as const }
                : {}),
            }));
          }

          if (step.allowedFailure) {
            stepData.allowedFailure = true;
          }

          if (step.assertResult) {
            // Only the expression-derived text is masked: passed, expr and
            // severity are typed fields the mask would coerce.
            const assertResult = { ...step.assertResult };
            stepData.assertResult = {
              ...assertResult,
              message: run.mask(assertResult.message),
              ...(assertResult.error !== undefined
                ? { error: run.mask(assertResult.error) }
                : {}),
            };
          }

          if (step.skipReason) {
            stepData.skipReason = { ...step.skipReason };
          }

          if (step.failureKind) {
            stepData.failureKind = step.failureKind;
          }

          if (step.nestedRun?.kind === "valid") {
            stepData.nestedRun = {
              workflowId: step.nestedRun.ref.workflowId,
              workflowName: step.nestedRun.ref.workflowName,
              runId: step.nestedRun.ref.runId,
              ...(step.detachedNestedRun ? { detached: true as const } : {}),
            };
          }

          if (step.signalWait) {
            stepData.wait = {
              id: step.signalWait.id,
              deadline: step.signalWait.deadline.toISOString(),
              ...(step.signalWait.key !== undefined
                ? { key: step.signalWait.key }
                : {}),
              ...(step.signalWait.scope !== undefined
                ? { scope: step.signalWait.scope }
                : {}),
              ...(step.signalWait.receipt
                ? { receipt: receiptForRunView(step.signalWait.receipt) }
                : {}),
            };
          }

          if (step.approvalDecision) {
            stepData.approval = mapApprovalDecision(
              step.approvalDecision,
              step.startedAt,
            );
          }

          if (resolved?.outputs) {
            stepData.outputs = run.maskOutput(resolved.outputs);
          }
          if (resolved?.attributesOmitted !== undefined) {
            stepData.outputsPartial = true;
          }

          return stepData;
        }),
        startedAt: job.startedAt?.toISOString(),
        completedAt: job.completedAt?.toISOString(),
        duration: jobStart && jobEnd ? jobEnd - jobStart : undefined,
      };
    }),
    startedAt: run.startedAt?.toISOString(),
    completedAt: run.completedAt?.toISOString(),
    duration: startTime && endTime ? endTime - startTime : undefined,
    path,
    workflowDataArtifacts: run.workflowDataArtifacts &&
        run.workflowDataArtifacts.length > 0
      ? run.workflowDataArtifacts.map((a) => ({
        dataId: a.dataId,
        name: a.name,
        version: a.version,
        tags: a.tags,
      }))
      : undefined,
    initiatedBy: run.initiatedBy,
    ...(run.initiatedByUsername !== undefined
      ? { initiatedByUsername: run.initiatedByUsername }
      : {}),
    ...(run.client !== undefined ? { client: run.client } : {}),
    references: run.references,
    ...(run.status === "interrupted" &&
        run.tags["interrupt_reason"] !== undefined
      ? { interruptReason: run.tags["interrupt_reason"] }
      : {}),
    ...(run.isParked ? { parked: true } : {}),
    ...autoContinuationView(run),
    ...(run.parentRun?.kind === "valid"
      ? {
        parentRun: {
          workflowId: run.parentRun.ref.workflowId,
          workflowName: run.parentRun.ref.workflowName,
          runId: run.parentRun.ref.runId,
          stepName: run.parentRun.ref.stepName,
        },
      }
      : {}),
    ...(run.inheritedPlacement !== undefined
      ? {
        inheritedPlacement: {
          ...(run.inheritedPlacement.fields.target !== undefined
            ? { target: run.inheritedPlacement.fields.target }
            : {}),
          ...(run.inheritedPlacement.fields.labels !== undefined
            ? { labels: { ...run.inheritedPlacement.fields.labels } }
            : {}),
          ...(run.inheritedPlacement.fields.platform !== undefined
            ? { platform: run.inheritedPlacement.fields.platform }
            : {}),
          source: { ...run.inheritedPlacement.source },
        },
      }
      : {}),
  };
}

/** the event, its result naming the warnings this process has seen */
export function withRunWarnings(
  event: WorkflowRunEvent,
  warnings: RunWarnings,
): WorkflowRunEvent {
  switch (event.kind) {
    case "completed":
    case "cancelled":
    case "suspended":
    case "parked":
      return { ...event, run: warnings.on(event.run) };
    default:
      return event;
  }
}

/**
 * shared by run and resume so both emit the same WorkflowRunView envelope, not
 * the WorkflowRun class's private _status fields
 */
export function mapWorkflowExecutionEvent(
  event: WorkflowExecutionEvent,
  runRepo: WorkflowRunRepository,
  verbose?: boolean,
  stepOutputs?: RunStepOutputs,
): WorkflowRunEvent {
  switch (event.kind) {
    case "started":
      return {
        kind: "started",
        runId: event.runId,
        ...(event.parentRunId !== undefined
          ? { parentRunId: event.parentRunId }
          : {}),
        workflowName: event.workflowName,
        startedAt: event.startedAt,
        jobs: event.jobs.map((j) => ({
          id: j.id,
          stepCount: j.stepCount,
          dependsOn: j.dependsOn,
        })),
      };
    case "completed": {
      const path = runRepo.getPath(
        createWorkflowId(event.run.workflowId),
        createWorkflowRunId(event.run.id),
      );
      const data = toRunData(event.run, path, verbose, stepOutputs);
      return { kind: "completed", run: data };
    }
    case "cancelled": {
      const path = runRepo.getPath(
        createWorkflowId(event.run.workflowId),
        createWorkflowRunId(event.run.id),
      );
      const data = toRunData(event.run, path, verbose);
      return { kind: "cancelled", run: data, reason: event.reason };
    }
    case "parked": {
      const path = runRepo.getPath(
        createWorkflowId(event.run.workflowId),
        createWorkflowRunId(event.run.id),
      );
      return { kind: "parked", run: toRunData(event.run, path, verbose) };
    }
    case "suspended": {
      const path = runRepo.getPath(
        createWorkflowId(event.run.workflowId),
        createWorkflowRunId(event.run.id),
      );
      const data = toRunData(event.run, path, verbose);
      return {
        kind: "suspended",
        run: data,
        jobId: event.jobId,
        stepId: event.stepId,
        prompt: event.prompt,
        timeout: event.timeout,
        ...(event.fanOutGate ? { fanOutGate: event.fanOutGate } : {}),
        ...(event.nested ? { nested: { ...event.nested } } : {}),
        ...(event.wait ? { wait: { ...event.wait } } : {}),
        ...(event.nestedSignalWaits
          ? {
            nestedSignalWaits: event.nestedSignalWaits.map((w) => ({ ...w })),
          }
          : {}),
      };
    }
    case "step_failed": {
      // dataHandles and runId are domain-internal and errorPaths feeds only the
      // telemetry bridge; keep them off the published event
      const {
        dataHandles: _dataHandles,
        errorPaths: _errorPaths,
        runId: _runId,
        ...published
      } = event;
      return published;
    }
    case "step_completed": {
      // as in step_failed: the completed event is what shows stored data
      const { dataHandles: _dataHandles, runId: _runId, ...published } = event;
      return published;
    }
    case "model_resolved":
    case "method_executing": {
      // runId names the run that owns the step, for the telemetry bridge.
      // Keep it off the published event: a remote client takes the runId of
      // any event without parentRunId as the run to reattach to.
      const { runId: _runId, ...published } = event;
      return published;
    }
    case "job_started":
    case "job_completed":
    case "job_skipped":
    case "job_fanout_planned":
    case "job_fanout_waiting":
    case "job_fanout_summary":
    case "job_fanout_batch_started":
    case "job_fanout_lane_delayed":
    case "job_fanout_halted":
    case "step_started":
    case "step_skipped":
    case "approval_requested":
    case "signal_wait_requested":
    case "step_queued":
    case "step_target_disconnected":
    case "env_var_warning":
    case "definition_tags_not_applied":
    case "method_output":
    case "method_event":
    case "assert_result":
    case "report_started":
    case "report_completed":
    case "report_failed":
      return event;
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export async function* workflowRun(
  ctx: LibSwampContext,
  deps: WorkflowRunDeps,
  input: WorkflowRunInput,
): AsyncGenerator<WorkflowRunEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorTraceContext(
      input.traceparent,
      input.tracestate,
      withGeneratorSpan(
        "swamp.workflow.run.command",
        { "workflow.id_or_name": input.workflowIdOrName },
        (async function* () {
          let resolvedInput = input;

          yield { kind: "validating_inputs" };

          const workflow = input.byId
            ? await findWorkflowById(
              deps.workflowRepo,
              input.workflowIdOrName,
              input.expectedName,
            )
            : await deps.lookupWorkflow(
              deps.workflowRepo,
              input.workflowIdOrName,
            );
          if (!workflow) {
            // A file carrying the requested name/id may exist but fail
            // schema parsing, making it invisible to the repository lookup.
            // Surface the parse error instead of a misleading "not found".
            const workflowsDir = workflowsDirFor(deps.repoDir);
            const matches = (
              file: { id: string | null; name: string | null },
            ) =>
              !input.byId ||
              (file.id === input.workflowIdOrName &&
                (input.expectedName === undefined ||
                  file.name === input.expectedName));
            const broken = await findBrokenWorkflow(
              workflowsDir,
              input.workflowIdOrName,
            );
            if (broken && matches(broken)) {
              yield {
                kind: "error",
                error: workflowLoadFailed(input.workflowIdOrName, broken),
              };
              return;
            }
            // a file declaring it under a name the loader skips explains the
            // miss
            const misnamed = await findMisnamedWorkflow(
              workflowsDir,
              input.workflowIdOrName,
            );
            yield {
              kind: "error",
              error: misnamed && matches(misnamed)
                ? workflowNotLoaded(input.workflowIdOrName, misnamed)
                : workflowNotFound(input.workflowIdOrName),
            };
            return;
          }

          if (workflow.inputs && !input.lastEvaluated) {
            const result = checkRunInputs(input.inputs ?? {}, workflow.inputs);
            if (!result.valid) {
              yield {
                kind: "error",
                error: inputValidationFailed(result.errors),
              };
              return;
            }
            resolvedInput = { ...input, inputs: result.inputs };
          } else if (workflow.inputs) {
            resolvedInput = {
              ...input,
              inputs: coerceInputTypes(input.inputs ?? {}, workflow.inputs),
            };
          }

          // one copy of the evaluated cache for the whole start, shared by
          // superseding and the execution service; an unreadable cache is
          // reported like any failure to start, not thrown out of the stream
          let evaluatedCache: EvaluatedWorkflowCache | null | undefined;
          if (resolvedInput.lastEvaluated && deps.supersede) {
            try {
              evaluatedCache = await deps.supersede.evaluatedCache(
                workflow.name,
              );
            } catch (error) {
              yield { kind: "error", error: workflowExecutionFailed(error) };
              return;
            }
          }
          // Undefined when the run will be refused before it starts.
          const supersedeInputs = !resolvedInput.noSupersede && deps.supersede
            ? supersedeMatchInputs(
              resolvedInput.inputs ?? {},
              resolvedInput.lastEvaluated === true,
              evaluatedCache,
            )
            : undefined;
          if (supersedeInputs && deps.supersede) {
            // a run cancelled while its suspended runs are read supersedes none
            // of them, and is recorded as cancelled by the run below
            const { cancelledRunIds, skippedRuns, ...nested } =
              await supersedeSuspendedRuns(
                workflow,
                supersedeInputs,
                deps.supersede,
                deps.runRepo,
                ctx.signal,
              );
            if (cancelledRunIds.length > 0 || skippedRuns.length > 0) {
              yield {
                kind: "superseded_runs",
                cancelledRunIds,
                ...nestedCascadeFields(nested),
                ...(skippedRuns.length > 0 ? { skippedRuns } : {}),
              };
            }
          }

          yield { kind: "evaluating_workflow" };

          // created after the input-validation early returns so the scratch
          // store is allocated only for a run that executes; disposed in the
          // finally below on every exit
          const ephemeral = createEphemeralStore(deps.dataRepo?.namespace);
          const service = deps.createExecutionService(
            deps.workflowRepo,
            deps.runRepo,
            deps.repoDir,
            deps.catalogStore,
            ephemeral.repo,
            ephemeral.catalog,
          );

          // gate service intentionally not wired: approving or rejecting
          // workflow gates from model code bypasses authorization

          // constructed once per stream consumption and finalized in the outer
          // finally, so in-flight invocations on cancellation or throw are
          // recorded as error child entries
          const telemetryBridge = deps.telemetrySink
            ? new WorkflowTelemetryBridge(deps.telemetrySink)
            : undefined;

          try {
            // all report_completed and report_failed events, method- and
            // workflow-scope, arrive before the completed event, so the
            // accumulated list is attached there
            const reportResults: ReportResultView[] = [];
            const warnings = new RunWarnings();
            const outputsRepo = deps.resolveCompletedOutputs
              ? deps.dataRepo
              : undefined;

            for await (
              const { event, stepOutputs } of deferCompletedForOutputs(
                service.run(resolvedInput.workflowIdOrName, {
                  byId: resolvedInput.byId,
                  expectedName: resolvedInput.expectedName,
                  lastEvaluated: resolvedInput.lastEvaluated,
                  evaluatedCache: evaluatedCache ?? undefined,
                  inputs: resolvedInput.inputs,
                  runtimeTags: resolvedInput.runtimeTags,
                  signal: ctx.signal,
                  handover: resolvedInput.handover,
                  reportFilterOptions: {
                    skipAllReports: resolvedInput.skipAllReports,
                    skipReportNames: resolvedInput.skipReportNames,
                    skipReportLabels: resolvedInput.skipReportLabels,
                    reportNames: resolvedInput.reportNames,
                    reportLabels: resolvedInput.reportLabels,
                  },
                  swampSha: resolvedInput.swampSha,
                  skipCheckNames: resolvedInput.skipCheckNames,
                  skipCheckLabels: resolvedInput.skipCheckLabels,
                  skipAllChecks: resolvedInput.skipAllChecks,
                  assertFailOnSeverity: resolvedInput.assertFailOnSeverity,
                  initiatedBy: resolvedInput.initiatedBy,
                  client: resolvedInput.client,
                  initiatedByUsername: resolvedInput.initiatedByUsername,
                  initiatorChecked: resolvedInput.initiatorChecked,
                  initiatorLinked: resolvedInput.initiatorLinked,
                  startKey: resolvedInput.startKey,
                  signalItem: resolvedInput.signalItem,
                  runId: resolvedInput.runId,
                  runIdRequired: resolvedInput.runIdRequired,
                  instanceId: resolvedInput.instanceId,
                  triggerSource: resolvedInput.triggerSource,
                }),
                outputsRepo || deps.onCompletedRun
                  ? (run) => {
                    deps.onCompletedRun?.(run);
                    return outputsRepo
                      ? resolveCompletedRunOutputs(
                        run,
                        outputsRepo,
                        deps.runRepo,
                        ctx.signal,
                        undefined,
                        undefined,
                        deps.resourceAttributeCapBytes,
                      )
                      : Promise.resolve(undefined);
                  }
                  : undefined,
              )
            ) {
              if (event.kind === "report_completed") {
                reportResults.push({
                  name: event.reportName,
                  scope: event.scope,
                  success: true,
                  markdown: event.markdown,
                  json: event.json,
                });
              } else if (event.kind === "report_failed") {
                reportResults.push({
                  name: event.reportName,
                  scope: event.scope,
                  success: false,
                  error: event.error,
                });
              }

              warnings.note(event);

              let mapped = mapWorkflowExecutionEvent(
                event,
                deps.runRepo,
                resolvedInput.verbose,
                stepOutputs,
              );

              // takes the domain event: pairing a step's events needs the
              // owning run's id, which the mapped event omits
              if (telemetryBridge) {
                await telemetryBridge.observe(event);
              }

              if (
                (mapped.kind === "completed" || mapped.kind === "cancelled" ||
                  mapped.kind === "suspended") &&
                reportResults.length > 0
              ) {
                mapped = {
                  ...mapped,
                  run: { ...mapped.run, reports: reportResults },
                };
              }

              yield withRunWarnings(mapped, warnings);
            }
          } catch (error) {
            if (
              error instanceof DOMException && error.name === "AbortError"
            ) {
              yield { kind: "error", error: cancelled(error) };
              return;
            }
            yield {
              kind: "error",
              error: workflowExecutionFailed(error),
            };
          } finally {
            // runs on every stream termination so methods that started but
            // never got a terminal event still reach telemetry
            if (telemetryBridge) {
              await telemetryBridge.finalize();
            }
            ephemeral.dispose();
          }
        })(),
      ),
    ));
}

export function workflowNotFound(idOrName: string): SwampError {
  return {
    code: "workflow_not_found",
    message: `Workflow not found: ${idOrName}.\n` +
      `Create it with 'swamp workflow create ${idOrName}', ` +
      `or run 'swamp doctor workflows --json' to check for broken workflow files`,
  };
}

export function workflowNotLoaded(
  idOrName: string,
  misnamed: Pick<MisnamedWorkflow, "message">,
): SwampError {
  return {
    code: "workflow_not_found",
    message: `Workflow not found: ${idOrName}.\n${misnamed.message}`,
  };
}

export function workflowLoadFailed(
  idOrName: string,
  broken: { file: string; error: string },
): SwampError {
  const message = `Workflow '${idOrName}' exists but failed to load: ` +
    `${broken.error}\n(file: ${broken.file})`;
  return {
    code: "workflow_load_failed",
    message,
    // marks the file so telemetry removes it exactly
    cause: markErrorPaths(new Error(message), [broken.file]),
  };
}

export function inputValidationFailed(
  errors: InputValidationError[],
): SwampError {
  const messages = errors.map((e) => `  ${e.message}`).join("\n");
  return {
    code: "input_validation_failed",
    message: `Input validation failed:\n${messages}`,
    details: errors,
  };
}

export function workflowExecutionFailed(cause: unknown): SwampError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return {
    code: datastoreOutageOf(cause)?.code ?? "workflow_execution_failed",
    message: `Workflow execution failed: ${message}`,
    cause: cause instanceof Error ? cause : undefined,
  };
}
