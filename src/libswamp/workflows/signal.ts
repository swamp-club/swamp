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
  StepRun,
  WorkflowRun,
} from "../../domain/workflows/workflow_run.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import type {
  SignalTrigger,
  Workflow,
} from "../../domain/workflows/workflow.ts";
import {
  IDEMPOTENCY_KEY_FORM,
  isIdempotencyKey,
  isWaitKey,
  receiptForCaller,
  SIGNAL_ACCEPT_EARLY_MAX_SECONDS,
  type SignalChain,
  type SignalReceipt,
} from "../../domain/workflows/signal_wait.ts";
import {
  claimSignalStart,
  currentSignalStart,
  endSignalStart,
  findSignalStart,
  MAX_OPEN_SIGNAL_STARTS,
  sentBy,
  type SignalStart,
} from "../../domain/workflows/signal_start_claim.ts";
import { signalTriggerInputs } from "../../domain/workflows/signal_trigger_inputs.ts";
import { CelEvaluator } from "../../infrastructure/cel/cel_evaluator.ts";
import {
  dropLostStarts,
  dropStartPayload,
  findLostStarts,
  keepClaimedStart,
  type SignalRunStarter,
  type SignalRunStartResult,
  type SignalTriggerStartDeps,
  startHeldSignals,
  startHeldSignalsOf,
} from "./signal_trigger_start.ts";
import {
  decideSignal,
  normalizeWaitId,
  registrationOf,
  type StoredWaitRecord,
  type WaitOutcome,
  type WaitRegistration,
} from "../../domain/workflows/signal_wait_records.ts";
import { decideContinuation } from "../../domain/workflows/run_continuation.ts";
import { NestedRunLink } from "../../domain/workflows/nested_run_link.ts";
import {
  settledBy,
  type SignalWaitStore,
  type SignalWaitSupport,
} from "../../domain/workflows/signal_wait_store.ts";
import {
  isWaitScope,
  type ScopedWaitKey,
  scopedWaitKey,
  WAIT_SCOPE_FORM,
} from "../../domain/workflows/wait_scope.ts";
import { findWorkflowByIdOrName } from "../../domain/workflows/workflow_lookup.ts";
import {
  declaredWaitKeyStep,
  findKeyHolder,
  findSettledKeyHolder,
  type WaitKeyClaim,
} from "../../domain/workflows/wait_key_claim.ts";
import {
  ensureRegistered,
  outcomeAt,
  removeSupersededPendingSignal,
} from "../../domain/workflows/signal_wait_cleanup.ts";
import {
  type DeclaredEarlyWait,
  declaredEarlyWait,
  findSignalByIdempotencyKey,
  holdEarlySignal,
  MAX_UNCLAIMED_PENDING_SCOPES,
  validateEarlyPayload,
} from "../../domain/workflows/early_signal.ts";
import {
  heldUntil,
  isReceivedForWait,
  type PendingSignal,
} from "../../domain/workflows/pending_signal.ts";
import { earlySlots } from "../../domain/workflows/signal_wait.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import { quoteShellWord } from "../../domain/shell_word.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { notFound, validationFailed } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

export interface WorkflowSignalData {
  waitId: string;
  key?: string;
  scope?: string;
  workflowId: string;
  workflowName: string;
  runId: string;
  jobName: string;
  stepName: string;
  signal: SignalReceipt;
  /**
   * True when this signal settled the run's last wait and no gate or nested
   * run is still waited on, so the run can be resumed. Read from the run
   * record as this host has it, which on a shared datastore may be behind.
   */
  awaitingResume: boolean;
  /**
   * False when this host has no copy of the run record, as on a second host
   * that has not synced it. `awaitingResume` is then unknown, and reported
   * as false.
   */
  runRecordAvailable: boolean;
  // set only when nested runs are all that holds the run; `unread` means this
  // host has no readable record of one
  nestedRuns?: "finished" | "unread";
  resumeCommand: string;
  /**
   * true when a wait took the signal from where it was held. A step that took it
   * as it opened its wait succeeded inside its run and no resume applies it; for
   * a wait open already, `awaitingResume` says whether its run can be resumed.
   */
  taken?: true;
  /**
   * True when the signal carried an idempotency key a signal already
   * received carries: `signal` is that one's receipt, and this one was
   * neither delivered nor held.
   */
  duplicate?: true;
}

export interface PendingSignalReceipt {
  id: string;
  receivedAt: string;
  submittedBy: string;
  idempotencyKey?: string;
}

/**
 * a signal by key that arrived before its wait opened and is held as the key's
 * pending signal. No wait or run took it yet, so none is named; the step takes
 * it only if it opens its wait by `heldUntil`.
 */
export interface WorkflowSignalPendingData {
  pending: true;
  key: string;
  scope?: string;
  workflowId: string;
  workflowName: string;
  signal: PendingSignalReceipt;
  heldUntil: string;
  /** held until the item's busy run ends, whatever heldUntil says */
  heldForRun?: true;
  /**
   * the wait that last held the key, as on a no_open_wait refusal. A step with
   * acceptEarly never refuses a retry by key, so this is how a sender retrying
   * after a lost reply learns its first signal landed.
   */
  lastWait?: SignalLastWait;
  duplicate?: true;
}

/**
 * a signal for a workflow's signal trigger key that found no run of its item
 * to wake or hold for, and started one
 */
export interface WorkflowSignalStartedData {
  started: true;
  key: string;
  scope?: string;
  workflowId: string;
  workflowName: string;
  runId: string;
  signal: PendingSignalReceipt;
  duplicate?: true;
}

export type WorkflowSignalEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowSignalData }
  | { kind: "pending"; data: WorkflowSignalPendingData }
  | { kind: "started"; data: WorkflowSignalStartedData }
  | { kind: "error"; error: SwampError };

/**
 * how a signal names its wait: by its id, or by a workflow, a key one of its
 * steps declares and the scope that step sets, if any; a key is resolved to the
 * id of the wait that holds it before anything is decided
 */
export type WorkflowSignalAddress =
  | { waitId: string }
  | {
    workflow: string;
    key: string;
    /** untrusted, and compared as the exact string a run's input holds */
    scope?: string;
  };

export type WorkflowSignalInput = WorkflowSignalAddress & {
  /** The message. Untrusted: it is validated before anything is stored. */
  payload: unknown;
  submittedBy?: string;
  /**
   * asked before anything is stored or any answer names the workflow, run, step
   * or an earlier signal; a refusal or unplaceable wait gets the answer an
   * unknown wait id gets; the local command passes none
   */
  authorize?: (wait: SignalWaitSubject) => Promise<boolean>;
  waitsCommand?: string;
  /**
   * the wait id as its sender typed it, named in refusals in place of the
   * address; the wait is still found, authorized and stored by the address
   */
  typedWaitId?: string;
  /**
   * false when the caller cannot be told a signal is held: a signal by key that
   * finds no open wait is then refused no_open_wait and nothing is stored,
   * whatever the step declares. Defaults to true.
   */
  holdEarly?: boolean;
  /**
   * a signal whose key matches one already received from the same sender for
   * the wait or its key is answered with that receipt, marked `duplicate`, and
   * is neither delivered nor held again
   */
  idempotencyKey?: string;
  /**
   * the lifecycle chain of a service's signal, set only by serve's sender:
   * no request body or command line can carry it
   */
  chain?: SignalChain;
};

const LOCAL_WAITS_COMMAND = "swamp workflow waits";

function waitsCommandOf(input: Pick<WorkflowSignalInput, "waitsCommand">) {
  return input.waitsCommand ?? LOCAL_WAITS_COMMAND;
}

export interface SignalWaitSubject {
  waitId: string;
  workflowId: string;
  /**
   * Absent when only the wait's outcome is left, which does not name it, and
   * this host has no record of the run to take the name from.
   */
  workflowName?: string;
  runId: string;
  /**
   * the workflow recorded on the run, when this host has the record; the ids
   * always agree, the names differ when the registration's name was altered
   */
  runWorkflow?: { workflowId: string; workflowName: string };
}

/**
 * the wait that last held a key, in a no_open_wait error's details, for a
 * retrying sender to tell "my signal landed" from "the run has not reached its
 * wait"; only for a caller who may signal the wait
 */
export type SignalLastWait =
  & { waitId: string; settledAt: string; receipt?: SignalReceipt }
  & (
    | { settledAs: "accepted" | "cancelled" }
    // settledAt is when the timeout was noticed, which can be much later
    | { settledAs: "timed_out"; deadline: string }
  );

export function signalLastWait(error: SwampError): SignalLastWait | undefined {
  const details = error.details;
  if (typeof details !== "object" || details === null) return undefined;
  return (details as { lastWait?: SignalLastWait }).lastWait;
}

export type SignalRefusalKind =
  | "unknown"
  | "no_open_wait"
  | "expired"
  | "invalid_payload"
  | "already_settled"
  | "already_pending"
  | "scope_mismatch"
  | "too_many_pending"
  | "closed"
  | "unreadable"
  | "unsupported"
  | "busy"
  | "start_denied";

const SIGNAL_REFUSAL_KINDS: ReadonlySet<string> = new Set<SignalRefusalKind>([
  "unknown",
  "no_open_wait",
  "expired",
  "invalid_payload",
  "already_settled",
  "already_pending",
  "scope_mismatch",
  "too_many_pending",
  "closed",
  "unreadable",
  "unsupported",
  "busy",
  "start_denied",
]);

export function signalRefusalKind(
  error: SwampError,
): SignalRefusalKind | undefined {
  const details = error.details;
  if (typeof details !== "object" || details === null) return undefined;
  const refusal = (details as { refusal?: unknown }).refusal;
  return typeof refusal === "string" && SIGNAL_REFUSAL_KINDS.has(refusal)
    ? refusal as SignalRefusalKind
    : undefined;
}

export interface WorkflowSignalDeps {
  /**
   * Read only. A signal never writes a run record: it is delivered by
   * creating the wait's outcome, and a resume applies it.
   */
  runRepo: Pick<
    WorkflowRunRepository,
    "findById" | "findGlobalByStatus" | "findAllGlobal" | "recordsAreForwarded"
  >;
  findWorkflow: (idOrName: string) => Promise<Workflow | null>;
  signalWaits: SignalWaitSupport;
  now?: () => Date;
  /**
   * a caller answering outside requests turns it off so one request cannot make
   * it read every run; such a wait is then answered as unknown until `workflow
   * waits` registers it. Defaults to true.
   */
  scanRunRecords?: boolean;
  /**
   * serve's alone: with it, a signal for a workflow's signal trigger key that
   * finds no run of its item to wake or hold for starts one. Without it, as for
   * the local command, such a signal is answered as any other key's
   */
  startRun?: SignalRunStarter;
  /** told of a held signal dropped while a signal is delivered, for the audit */
  onHeldSignalDropped?: SignalTriggerStartDeps["onDropped"];
  /** the serve that startRun starts runs on, recorded with each item it claims */
  startOwner?: SignalTriggerStartDeps["owner"];
}

export function createWorkflowSignalDeps(
  runRepo: WorkflowSignalDeps["runRepo"],
  signalWaits: SignalWaitSupport,
  workflowRepo: Pick<WorkflowRepository, "findByName" | "findById">,
): WorkflowSignalDeps {
  return {
    runRepo,
    signalWaits,
    findWorkflow: (idOrName) => findWorkflowByIdOrName(workflowRepo, idOrName),
  };
}

function senderOf(input: Pick<WorkflowSignalInput, "submittedBy">): string {
  // `||`, not `??`: a receipt needs a sender, and USER can be set but empty.
  return input.submittedBy || Deno.env.get("USER") ||
    Deno.env.get("USERNAME") || "unknown";
}

function findStepByWaitId(
  run: WorkflowRun,
  waitId: string,
): { jobName: string; step: StepRun } | undefined {
  for (const job of run.jobs) {
    for (const step of job.steps) {
      if (step.signalWait?.id.toLowerCase() === waitId) {
        return { jobName: job.jobName, step };
      }
    }
  }
  return undefined;
}

/**
 * finds the run whose record holds a wait with no registration; suspended runs
 * are searched first, every run only when none holds it, to tell a settled wait
 * from an id nothing issued
 */
async function locateInRunRecords(
  deps: WorkflowSignalDeps,
  waitId: string,
): Promise<{ run: WorkflowRun; jobName: string; step: StepRun } | undefined> {
  for (
    const { run } of await deps.runRepo.findGlobalByStatus("suspended")
  ) {
    const found = findStepByWaitId(run, waitId);
    if (found) return { run, ...found };
  }
  for (const { run } of await deps.runRepo.findAllGlobal()) {
    const found = findStepByWaitId(run, waitId);
    if (found) return { run, ...found };
  }
  return undefined;
}

type WaitPlace = Pick<
  WaitRegistration,
  "workflowId" | "workflowName" | "runId" | "jobName" | "stepName"
>;

// read as serve reads it on a signal: a nested run that finished holds nothing
async function resumeReadiness(
  deps: WorkflowSignalDeps,
  run: WorkflowRun | null,
  store: Pick<SignalWaitStore, "findOutcome">,
): Promise<Pick<WorkflowSignalData, "awaitingResume" | "nestedRuns">> {
  if (run === null) return { awaitingResume: false };
  const verdict = await decideContinuation(
    run,
    store,
    new NestedRunLink({
      runRepo: deps.runRepo,
      // childrenState reads run records only; serve's key path answers
      // findWorkflow with one workflow for any id, so it is not offered here
      workflowRepo: { findById: () => Promise.resolve(null) },
    }),
  );
  if (verdict.kind === "resumable") {
    return run.findNestedWaits().length > 0
      ? { awaitingResume: true, nestedRuns: "finished" }
      : { awaitingResume: true };
  }
  return verdict.reason === "nested_run_unread"
    ? { awaitingResume: false, nestedRuns: "unread" }
    : { awaitingResume: false };
}

function resumeCommandFor(place: WaitPlace): string {
  return `swamp workflow resume ${
    quoteShellWord(place.workflowName)
  } --run ${place.runId}`;
}

/**
 * A name read from a wait record, for a message. The record comes from a
 * store other writers can reach, so control characters, which could carry
 * terminal escape sequences, are not printed.
 */
function printable(name: string): string {
  // deno-lint-ignore no-control-regex
  return name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

function whereOf(place: WaitPlace): string {
  return `step "${printable(place.stepName)}" of workflow "${
    printable(place.workflowName)
  }" (run ${printable(place.runId)})`;
}

function refused(
  kind: SignalRefusalKind,
  message: string,
  details: Record<string, unknown> = {},
): SwampError {
  return validationFailed(message, { ...details, refusal: kind });
}

function unknownWait(typedId: string): SwampError {
  const error = notFound("Signal wait", typedId);
  return {
    ...error,
    details: { ...(error.details as object), refusal: "unknown" },
  };
}

function expiredAt(typedId: string, deadline: string): SwampError {
  return refused(
    "expired",
    `Wait ${typedId} expired at ${deadline} and no longer accepts a signal.`,
  );
}

function closedBeforeSignal(typedId: string, waitsCommand: string): SwampError {
  return refused(
    "closed",
    `Wait ${typedId} was closed before a signal arrived: its run ended, or its step moved on to a new wait. ` +
      `Run "${waitsCommand}" for the waits still open.`,
  );
}

// Messages name the id as it was typed, so telemetry, which redacts the
// typed argument, removes it from them.

function alreadySettled(
  typedId: string,
  where: string,
  receipt: SignalReceipt,
): SwampError {
  // Who sent it and when stay in the details: the message reaches
  // telemetry, and a username does not belong there.
  return refused(
    "already_settled",
    `Wait ${typedId} is already settled: ${where} received signal ${receipt.id}.`,
    { receipt: receiptForCaller(receipt) },
  );
}

function unreadableRecord(typedId: string): SwampError {
  return refused(
    "unreadable",
    `The stored record of wait ${typedId} cannot be read, so no signal can be delivered to it.`,
  );
}

/**
 * The refusal a wait that already has an outcome answers a signal with.
 * `closed` is set for a wait whose registration is gone: its run ended or
 * its step was reset, so no resume of it is left to suggest.
 */
function refusalFor(
  typedId: string,
  place: WaitPlace,
  outcome: WaitOutcome,
  waitsCommand: string,
  closed = false,
): SwampError {
  const where = whereOf(place);
  switch (outcome.kind) {
    case "accepted":
      return alreadySettled(typedId, where, outcome.receipt);
    case "timed_out":
      return refused(
        "expired",
        `Wait ${typedId} expired at ${outcome.deadline}: ${where} no longer accepts a signal.` +
          (closed
            ? ""
            : ` Resume the run to fail the step with wait_timeout: ${
              resumeCommandFor(place)
            }`),
      );
    case "cancelled":
      return refused(
        "closed",
        `Wait ${typedId} was closed before a signal arrived: the run of ${where} ended, or the step moved on to a new wait. ` +
          `Run "${waitsCommand}" for the waits still open.`,
      );
  }
}

async function runOf(
  deps: WorkflowSignalDeps,
  place: Pick<WaitPlace, "workflowId" | "runId">,
): Promise<WorkflowRun | null> {
  return await deps.runRepo.findById(
    createWorkflowId(place.workflowId),
    createWorkflowRunId(place.runId),
  );
}

/**
 * True when the run record here shows the wait's step waiting on a wait
 * that cannot be read, as after a hand edit. A resume fails such a step, so
 * a signal for it would be accepted and never applied.
 */
function stepHoldsUnreadableWait(
  run: WorkflowRun | null,
  place: WaitPlace,
): boolean {
  const step = run?.getJob(place.jobName)?.getStep(place.stepName);
  return step !== undefined && step.isSignalWait &&
    step.signalWait === undefined;
}

function stepLeftWait(
  run: WorkflowRun | null,
  registration: WaitRegistration,
): StepRun | undefined {
  const step = run?.getJob(registration.jobName)?.getStep(
    registration.stepName,
  );
  if (!step || step.signalWait?.id !== registration.waitId) return undefined;
  return step.isSignalWait ? undefined : step;
}

async function resolveRegistration(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  typedId: string,
  waitId: string,
  authorize: WorkflowSignalInput["authorize"],
  heldUnder: SignalTarget["heldUnder"],
  waitsCommand: string,
): Promise<
  | { registration: WaitRegistration; authorized: boolean }
  | { error: SwampError }
> {
  const stored = await store.findRegistration(waitId);
  // The caller is authorized by `deliver`, which reads the run record first.
  if (stored.kind === "found") {
    return heldBy(stored.record, heldUnder)
      ? { registration: stored.record, authorized: false }
      : { error: unreadableRecord(typedId) };
  }

  // No registration, or one that cannot be read: the run record still
  // holds the whole wait, so it is asked, and the registration rebuilt.
  const held = deps.scanRunRecords === false
    ? undefined
    : await locateInRunRecords(deps, waitId);
  const outcome = await store.findOutcome(waitId);
  if (!held) {
    // A settled wait whose registration is gone: answered from the outcome
    // alone, which names the run but not the step.
    if (outcome.kind === "found") {
      if (
        !heldBy({ workflowId: outcome.record.workflowId, key: null }, heldUnder)
      ) {
        return { error: unreadableRecord(typedId) };
      }
      // The outcome does not name the workflow, so the run it references is
      // asked: a workflow renamed since is still authorized under the name
      // the run recorded. Without the run record only the id is left.
      const run = authorize ? await runOf(deps, outcome.record) : null;
      if (
        authorize && !(await authorize({
          waitId,
          workflowId: outcome.record.workflowId,
          runId: outcome.record.runId,
          ...(run
            ? {
              workflowName: run.workflowName,
              runWorkflow: {
                workflowId: run.workflowId,
                workflowName: run.workflowName,
              },
            }
            : {}),
        }))
      ) return { error: unknownWait(typedId) };
      if (outcome.record.kind === "timed_out") {
        return { error: expiredAt(typedId, outcome.record.deadline) };
      }
      if (outcome.record.kind === "cancelled" && stored.kind === "unreadable") {
        return { error: unreadableRecord(typedId) };
      }
      // the one run the outcome names, never a scan, places the step
      const named = run ??
        await runOf(deps, outcome.record).catch(() => null);
      const step = named?.id === outcome.record.runId
        ? findStepByWaitId(named, waitId)
        : undefined;
      if (named && step) {
        return {
          error: refusalFor(
            typedId,
            {
              workflowId: named.workflowId,
              workflowName: named.workflowName,
              runId: named.id,
              jobName: step.jobName,
              stepName: step.step.stepName,
            },
            outcome.record,
            waitsCommand,
            true,
          ),
        };
      }
      return {
        error: outcome.record.kind === "accepted"
          ? alreadySettled(
            typedId,
            `run ${outcome.record.runId}`,
            outcome.record.receipt,
          )
          : closedBeforeSignal(typedId, waitsCommand),
      };
    }
    // Nothing says which workflow the wait belongs to, so a caller that
    // must be authorized cannot be: it learns nothing about the wait.
    return {
      error:
        authorize || (stored.kind === "absent" && outcome.kind === "absent")
          ? unknownWait(typedId)
          : unreadableRecord(typedId),
    };
  }

  const { run, jobName, step } = held;
  if (
    !heldBy({
      workflowId: run.workflowId,
      key: step.signalWait ? step.signalWait.key : null,
      scope: step.signalWait?.scope,
    }, heldUnder)
  ) return { error: unreadableRecord(typedId) };
  const place: WaitPlace = {
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    runId: run.id,
    jobName,
    stepName: step.stepName,
  };
  if (
    authorize && !(await authorize({
      waitId,
      workflowId: place.workflowId,
      workflowName: place.workflowName,
      runId: place.runId,
      runWorkflow: {
        workflowId: run.workflowId,
        workflowName: run.workflowName,
      },
    }))
  ) return { error: unknownWait(typedId) };
  if (outcome.kind === "found") {
    return {
      error: refusalFor(typedId, place, outcome.record, waitsCommand, true),
    };
  }
  if (outcome.kind === "unreadable") {
    return { error: unreadableRecord(typedId) };
  }
  const receipt = step.signalWait?.receipt;
  if (receipt) {
    return { error: alreadySettled(typedId, whereOf(place), receipt) };
  }
  if (!step.isSignalWait || !step.signalWait) {
    return {
      error: refused(
        "closed",
        `Wait ${typedId} is closed: ${whereOf(place)} is ${step.status}` +
          (step.error ? ` (${step.error})` : "") + ".",
      ),
    };
  }
  return {
    authorized: true,
    registration: await ensureRegistered(
      store,
      registrationOf(
        place,
        step.signalWait,
        step.startedAt ?? deps.now?.() ?? new Date(),
      ),
    ),
  };
}

interface SignalTarget {
  waitId: string;
  typedId: string;
  /**
   * the workflow, key and scope a key address named; any record placing the wait must
   * name them: key records are plaintext in a store other writers can reach,
   * and an altered claim must neither carry a signal nor be answered from
   */
  heldUnder?: { workflowId: string; key: string; scope?: string };
  /**
   * the receipt id of the pending signal this caller stored for the key; a wait
   * settled by that signal took this caller's signal, whoever created the
   * outcome, and is answered as delivered
   */
  pendingReceiptId?: string;
}

function heldBy(
  placed: { workflowId: string; key?: string | null; scope?: string },
  heldUnder: SignalTarget["heldUnder"],
): boolean {
  if (!heldUnder) return true;
  return placed.workflowId === heldUnder.workflowId &&
    (placed.key === null ||
      (placed.key === heldUnder.key && placed.scope === heldUnder.scope));
}

async function deliver(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  input: WorkflowSignalInput,
  target: SignalTarget,
): Promise<{ error: SwampError } | { data: WorkflowSignalData }> {
  const { waitId, typedId, heldUnder, pendingReceiptId } = target;
  const resolved = await resolveRegistration(
    deps,
    store,
    typedId,
    waitId,
    input.authorize,
    heldUnder,
    waitsCommandOf(input),
  );
  if ("error" in resolved) return resolved;
  const { registration } = resolved;
  const now = deps.now?.() ?? new Date();
  const run = await runOf(deps, registration);
  if (
    input.authorize && !resolved.authorized && !(await input.authorize({
      waitId: registration.waitId,
      workflowId: registration.workflowId,
      workflowName: registration.workflowName,
      runId: registration.runId,
      ...(run
        ? {
          runWorkflow: {
            workflowId: run.workflowId,
            workflowName: run.workflowName,
          },
        }
        : {}),
    }))
  ) return { error: unknownWait(typedId) };
  // a step never returns to a wait it left: if the run record shows it past
  // this wait with no outcome stored, answer from the record instead of
  // accepting a signal that is never applied
  const left = stepLeftWait(run, registration);
  if (
    left && (await store.findOutcome(registration.waitId)).kind === "absent"
  ) {
    const receipt = left.signalWait?.receipt;
    return {
      error: receipt
        ? alreadySettled(typedId, whereOf(registration), receipt)
        : refused(
          "closed",
          `Wait ${typedId} is closed: ${
            whereOf(registration)
          } is ${left.status}` +
            (left.error ? ` (${left.error})` : "") + ".",
        ),
    };
  }
  if (stepHoldsUnreadableWait(run, registration)) {
    return {
      error: refused(
        "unreadable",
        `Wait ${typedId} cannot take a signal: the wait stored on ${
          whereOf(registration)
        } cannot be read. Resume the run to fail the step: ${
          resumeCommandFor(registration)
        }`,
      ),
    };
  }

  // Settles the wait as timed out first when its deadline has passed: the
  // create decides between that and a signal arriving at the same moment.
  let stored: StoredWaitRecord<WaitOutcome> = await outcomeAt(
    store,
    registration,
    now,
  );
  let delivered: WaitOutcome | undefined;
  let duplicate = false;
  if (stored.kind === "absent") {
    const submittedBy = senderOf(input);
    const decision = decideSignal(
      registration,
      input.payload,
      submittedBy,
      now,
      input.idempotencyKey,
      input.chain,
    );
    if (!decision.accepted) {
      const refusal = decision.refusal;
      if (refusal.kind === "invalid_payload") {
        return {
          error: refused(
            "invalid_payload",
            `Payload refused for wait ${typedId}; the wait stays open:\n` +
              refusal.errors.map((error) => `  - ${error}`).join("\n"),
            { errors: refusal.errors },
          ),
        };
      }
      return {
        error: refusalFor(typedId, registration, {
          kind: "timed_out",
          waitId: registration.waitId,
          workflowId: registration.workflowId,
          runId: registration.runId,
          deadline: registration.deadline,
          settledAt: now.toISOString(),
        }, waitsCommandOf(input)),
      };
    }
    delivered = decision.outcome;
    stored = await store.settle(decision.outcome);
  } else if (
    pendingReceiptId !== undefined && stored.kind === "found" &&
    stored.record.kind === "accepted" &&
    stored.record.receipt.id === pendingReceiptId
  ) {
    delivered = stored.record;
  }
  // The wait was settled by another copy of this signal, from the same
  // sender under the same idempotency key: an earlier attempt, or one that
  // won the create at the same moment. Answered with that one.
  if (
    input.idempotencyKey !== undefined && stored.kind === "found" &&
    stored.record.kind === "accepted" &&
    !(delivered && settledBy(stored, delivered)) &&
    stored.record.receipt.idempotencyKey === input.idempotencyKey &&
    stored.record.receipt.submittedBy === senderOf(input)
  ) {
    delivered = stored.record;
    duplicate = true;
  }

  if (stored.kind !== "found") return { error: unreadableRecord(typedId) };
  // Another signal, a timeout or a cancel settled the wait first: the
  // caller is answered from what is stored.
  if (
    !delivered || stored.record.kind !== "accepted" ||
    !settledBy(stored, delivered)
  ) {
    return {
      error: refusalFor(
        typedId,
        registration,
        stored.record,
        waitsCommandOf(input),
      ),
    };
  }

  return {
    data: {
      waitId: registration.waitId,
      ...(registration.key !== undefined ? { key: registration.key } : {}),
      ...(registration.scope !== undefined
        ? { scope: registration.scope }
        : {}),
      workflowId: registration.workflowId,
      workflowName: registration.workflowName,
      runId: registration.runId,
      jobName: registration.jobName,
      stepName: registration.stepName,
      signal: receiptForCaller(stored.record.receipt),
      ...(await resumeReadiness(deps, run, store)),
      runRecordAvailable: run !== null,
      resumeCommand: resumeCommandFor(registration),
      ...(duplicate ? { duplicate: true as const } : {}),
    },
  };
}

// telemetry strips what a user typed from a message unless it is under three
// characters, so no message repeats the scope
function namedByKey(
  address: { workflow: string; key: string; scope?: string },
): string {
  return `${address.scope !== undefined ? "that scope of " : ""}key "${
    printable(address.key)
  }" of workflow "${printable(address.workflow)}"`;
}

/**
 * The wait that last held a key no open wait holds now, for the caller to be
 * told of. Nothing is said of a wait the caller may not signal, or of one
 * whose outcome names another workflow than the key was resolved under.
 */
async function lastWaitUnder(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  input: WorkflowSignalInput,
  at: ScopedWaitKey,
): Promise<SignalLastWait | undefined> {
  const settled = await findSettledKeyHolder(store, at);
  if (!settled || settled.outcome.workflowId !== at.workflowId) {
    return undefined;
  }
  const { outcome } = settled;
  if (input.authorize) {
    const run = await runOf(deps, outcome);
    const allowed = await input.authorize({
      waitId: outcome.waitId,
      workflowId: outcome.workflowId,
      runId: outcome.runId,
      ...(run
        ? {
          workflowName: run.workflowName,
          runWorkflow: {
            workflowId: run.workflowId,
            workflowName: run.workflowName,
          },
        }
        : {}),
    });
    if (!allowed) return undefined;
  }
  const settledWait = { waitId: outcome.waitId, settledAt: outcome.settledAt };
  switch (outcome.kind) {
    case "accepted":
      return {
        ...settledWait,
        settledAs: outcome.kind,
        receipt: receiptForCaller(outcome.receipt),
      };
    case "timed_out":
      return {
        ...settledWait,
        settledAs: outcome.kind,
        deadline: outcome.deadline,
      };
    case "cancelled":
      return { ...settledWait, settledAs: outcome.kind };
  }
}

function lastWaitSentence(last: SignalLastWait): string {
  switch (last.settledAs) {
    case "accepted":
      return ` The last wait under the key was settled by signal ${
        last.receipt?.id ?? "unknown"
      } at ${last.settledAt}. A signal you sent at about that time has landed; one meant for a later run is early.`;
    case "timed_out":
      return ` The last wait under the key expired unsignalled at ${last.deadline}.`;
    case "cancelled":
      return ` The last wait under the key was closed at ${last.settledAt}, before a signal arrived.`;
  }
}

type KeyedSignalInput = WorkflowSignalInput & {
  workflow: string;
  key: string;
  scope?: string;
};

const LEAVES_WAIT_OPEN: ReadonlySet<SignalRefusalKind> = new Set<
  SignalRefusalKind
>(["invalid_payload", "unreadable"]);

/**
 * no message names the wait id (telemetry strips what was typed, the id was
 * not); it is in the error's details. A holder settled mid-resolve is answered
 * from storage, never moved to another wait
 */
async function deliverByKey(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  input: KeyedSignalInput,
): Promise<KeyedAnswer> {
  // An unknown workflow and a key it does not declare are answered alike.
  const workflow = await deps.findWorkflow(input.workflow);
  const declared = workflow && declaredWaitKeyStep(workflow, input.key);
  const trigger = deps.startRun !== undefined &&
      workflow?.signalTrigger?.key === input.key
    ? workflow.signalTrigger
    : undefined;
  if (!workflow || (!declared && !trigger)) {
    const error = unknownWait(namedByKey({ ...input, scope: undefined }));
    // only the local command has no startRun, and it authorizes nothing
    if (
      workflow && deps.startRun === undefined &&
      workflow.signalTrigger?.key === input.key
    ) {
      return {
        error: {
          ...error,
          message:
            `${error.message}. The key starts runs of ${workflow.name} only through swamp serve: send it with --server.`,
        },
      };
    }
    return { error };
  }
  // validation keeps a step on the trigger key to the trigger's scope
  const declaredScope = declared ? declared.scope : trigger?.scope;
  if ((declaredScope === undefined) !== (input.scope === undefined)) {
    return { error: scopeMismatch(input, declaredScope) };
  }
  const at = scopedWaitKey({
    workflowId: workflow.id,
    key: input.key,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
  });
  // A retry of a signal that was received is answered with that signal,
  // before the key's holder is asked: the key may be free again, or held by
  // the next run's wait, and neither is to take the signal a second time.
  if (input.idempotencyKey !== undefined && trigger) {
    const start = await findSignalStart(
      store,
      { workflowId: workflow.id, key: input.key, scope: input.scope },
      sentBy({
        idempotencyKey: input.idempotencyKey,
        submittedBy: senderOf(input),
      }),
    );
    if (start) {
      return {
        started: { ...startedAnswer(workflow, start), duplicate: true },
      };
    }
  }
  if (input.idempotencyKey !== undefined) {
    const earlier = await findSignalByIdempotencyKey(
      store,
      at,
      {
        idempotencyKey: input.idempotencyKey,
        submittedBy: senderOf(input),
      },
      deps.now?.() ?? new Date(),
    );
    // A caller that cannot be told a signal is held is not told this one
    // is: it goes on to the refusal it can read.
    if (earlier?.kind === "pending" && input.holdEarly !== false) {
      const { pending } = pendingAnswer(input, workflow, earlier.record);
      return { pending: { ...pending, duplicate: true } };
    }
    if (earlier?.kind === "settled") {
      return await landedAnswer(
        deps,
        input,
        workflow,
        earlier.claim,
        { ...earlier.outcome.receipt },
        { duplicate: true, store },
      );
    }
  }
  // before delivery, so the run this signal starts is never among them, even
  // when it is lost at once
  const replaced = input.idempotencyKey !== undefined &&
      workflow.signalTrigger?.key === input.key
    ? await findLostStarts(
      store,
      { workflowId: workflow.id, key: input.key, scope: input.scope },
      {
        idempotencyKey: input.idempotencyKey,
        submittedBy: senderOf(input),
      },
    )
    : [];
  const answer = await deliverUnanswered(
    deps,
    store,
    input,
    workflow,
    trigger,
    at,
  );
  if (!("error" in answer) && !isDuplicate(answer)) {
    await dropLostStarts(store, replaced);
  }
  return answer;
}

function isDuplicate(answer: Exclude<KeyedAnswer, { error: SwampError }>) {
  const received = "data" in answer
    ? answer.data
    : "pending" in answer
    ? answer.pending
    : answer.started;
  return received.duplicate === true;
}

/** the signal was not received before, as far as its idempotency key tells */
async function deliverUnanswered(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  input: KeyedSignalInput,
  workflow: Workflow,
  trigger: SignalTrigger | undefined,
  at: ScopedWaitKey,
): Promise<KeyedAnswer> {
  const named = namedByKey(input);
  const holder = await findKeyHolder(store, at);
  if (holder.kind === "unreadable") {
    return { error: unreadableRecord(`holding ${named}`) };
  }
  // a step that sets `acceptEarly` has a signal with no open wait held for its
  // next one, only for a caller that can be told so
  const declaredEarly = declaredEarlyWait(workflow, input.key);
  const early = input.holdEarly === false ? undefined : declaredEarly;
  if (holder.kind === "free" && trigger) {
    return await deliverToTrigger(deps, store, input, workflow, trigger);
  }
  if (holder.kind === "free" && early) {
    return await arriveEarly(deps, store, input, workflow, early);
  }
  if (holder.kind === "free") {
    // A sender who retries after a lost reply gets this refusal, as does one
    // who is early for the next run. The wait that last held the key tells
    // the two apart.
    const last = await lastWaitUnder(
      deps,
      store,
      input,
      at,
    );
    return {
      error: refused(
        "no_open_wait",
        `No open wait holds ${named}, so the signal was not delivered and nothing was stored.` +
          (last ? lastWaitSentence(last) : "") +
          (declaredEarly
            ? " The step holds a signal sent before its wait opens, but only for a client that can read that answer: upgrade swamp where the signal is sent."
            : "") +
          ` Run "${waitsCommandOf(input)}" for the waits that are open.`,
        last ? { lastWait: last } : {},
      ),
    };
  }
  const outcome = await deliverToHolder(
    deps,
    store,
    input,
    workflow,
    holder.claim.waitId,
  );
  if (!("error" in outcome)) return outcome;
  // The holder was past its deadline, or was closed in between: no open wait
  // holds the key, so the signal is early for the next one, not late.
  const refusal = signalRefusalKind(outcome.error);
  if (trigger && (refusal === "expired" || refusal === "closed")) {
    return await deliverToTrigger(deps, store, input, workflow, trigger);
  }
  return early && (refusal === "expired" || refusal === "closed")
    ? await arriveEarly(deps, store, input, workflow, early)
    : outcome;
}

type KeyedAnswer =
  | { error: SwampError }
  | { data: WorkflowSignalData }
  | { pending: WorkflowSignalPendingData }
  | { started: WorkflowSignalStartedData };

function startedAnswer(
  workflow: Workflow,
  start: SignalStart,
): WorkflowSignalStartedData {
  return {
    started: true,
    key: start.key,
    ...(start.scope !== undefined ? { scope: start.scope } : {}),
    workflowId: workflow.id,
    workflowName: workflow.name,
    runId: start.runId,
    signal: {
      id: start.receiptId,
      receivedAt: start.receivedAt,
      submittedBy: start.submittedBy,
      ...(start.idempotencyKey !== undefined
        ? { idempotencyKey: start.idempotencyKey }
        : {}),
    },
  };
}

/**
 * a held signal is taken by the item's run at its next wait on the key, if a
 * step waits on it at all; it is checked against that step's schema as an
 * early signal is
 */
function triggerHoldWait(
  workflow: Workflow,
  key: string,
): DeclaredEarlyWait & { waitStep: boolean } {
  for (const job of workflow.jobs) {
    for (const step of job.steps) {
      const task = step.task?.data;
      if (task?.type === "wait_for_signal" && task.key === key) {
        return {
          jobName: job.name,
          stepName: step.name,
          acceptEarly: SIGNAL_ACCEPT_EARLY_MAX_SECONDS,
          schema: task.schema,
          waitStep: true,
        };
      }
    }
  }
  return {
    jobName: "",
    stepName: "",
    acceptEarly: SIGNAL_ACCEPT_EARLY_MAX_SECONDS,
    schema: { type: "object", additionalProperties: true },
    waitStep: false,
  };
}

/**
 * checked against the trigger's inputs before a hold no wait step can take,
 * so a held signal is never dropped later
 */
async function deliverToTrigger(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  input: KeyedSignalInput,
  workflow: Workflow,
  trigger: SignalTrigger,
): Promise<KeyedAnswer> {
  const named = namedByKey(input);
  const startRun = deps.startRun!;
  const item = {
    workflowId: workflow.id,
    key: input.key,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
  };
  const payload = input.payload;
  if (
    typeof payload !== "object" || payload === null || Array.isArray(payload)
  ) {
    return {
      error: refused(
        "invalid_payload",
        `Payload refused for ${named}: a signal's payload is an object. Nothing was stored and no run was started.`,
        { errors: ["the payload is not an object"], early: true },
      ),
    };
  }
  const mapInputs = async (held = false): Promise<
    { inputs: Record<string, unknown> } | { error: SwampError }
  > => {
    const mapped = await signalTriggerInputs(
      workflow,
      {
        key: trigger.key,
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        payload: payload as Record<string, unknown>,
      },
      new CelEvaluator(),
    );
    if (mapped.valid) return { inputs: mapped.inputs };
    const errors = mapped.errors.map((error) =>
      error.path ? `${error.path}: ${error.message}` : error.message
    );
    // an entry, not prose, so serve passes it on with the rest
    if (held) {
      errors.push(
        "a signal held for a busy run starts the item's next run if that run does not take it, so it must also map onto the workflow's inputs",
      );
    }
    return {
      error: refused(
        "invalid_payload",
        `Payload refused for ${named}; nothing was stored and no run was started:\n` +
          errors.map((error) => `  - ${error}`).join("\n"),
        { errors, early: true },
      ),
    };
  };
  const submittedBy = senderOf(input);
  const heldStarts = {
    store,
    findWorkflowById: () => Promise.resolve(workflow),
    startRun,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.onHeldSignalDropped
      ? { onDropped: deps.onHeldSignalDropped }
      : {}),
    ...(deps.startOwner ? { owner: deps.startOwner } : {}),
  };
  // twice: a claim lost to another signal's start holds the item for that run
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await currentSignalStart(store, item);
    if (current.kind === "unreadable") {
      return { error: unreadableRecord(`holding ${named}`) };
    }
    if (current.kind === "held") {
      // a copy sent at once, whose idempotency lookup ran before this claim
      if (
        input.idempotencyKey !== undefined &&
        current.start.idempotencyKey === input.idempotencyKey &&
        current.start.submittedBy === submittedBy
      ) {
        return {
          started: {
            ...startedAnswer(workflow, current.start),
            duplicate: true,
          },
        };
      }
      if (input.holdEarly === false) {
        return {
          error: refused(
            "no_open_wait",
            `No open wait holds ${named}, and the run for it is busy, so the signal was not delivered and nothing was stored. The signal would be held for that run, but only for a client that can read that answer: upgrade swamp where the signal is sent.`,
          ),
        };
      }
      const runId = current.start.runId;
      const hold = triggerHoldWait(workflow, input.key);
      // the held signal starts the next run if this one never takes it
      const mapped = await mapInputs(true);
      if ("error" in mapped) return mapped;
      const held = await arriveEarly(
        deps,
        store,
        input,
        workflow,
        hold,
        runId,
      );
      if (!("pending" in held)) return held;
      // The run may have ended between the read and the hold, after its end
      // looked for signals held for it: start from this one now.
      const again = await currentSignalStart(store, item);
      if (
        again.kind === "free" ||
        (again.kind === "held" && again.start.runId !== runId)
      ) {
        try {
          await startHeldSignals(heldStarts, { ...current.start });
        } catch {
          // The signal is stored: the sweep starts from it.
        }
      }
      return held;
    }
    // An older signal held for an ended run goes first, or a newer one's run
    // would keep it from every run after.
    if (attempt === 0) {
      let earlier: { started: number; left: number };
      try {
        earlier = await startHeldSignalsOf(heldStarts, {
          ...item,
          workflowName: workflow.name,
        });
      } catch {
        earlier = { started: 0, left: 1 };
      }
      if (earlier.started > 0) continue;
      if (earlier.left > 0) {
        return {
          error: refused(
            "busy",
            `The signal for ${named} did not start a run: a signal sent earlier for it is waiting to start one first. Nothing was stored. Send it again later.`,
          ),
        };
      }
    }
    const mapped = await mapInputs();
    if ("error" in mapped) return mapped;
    if (
      await store.countOpenSignalStarts(workflow.id) >= MAX_OPEN_SIGNAL_STARTS
    ) {
      return {
        error: refused(
          "busy",
          `The signal for ${named} did not start a run: ${MAX_OPEN_SIGNAL_STARTS} runs signals started for this workflow have not ended. Nothing was stored. Send it again once some have.`,
        ),
      };
    }
    const now = deps.now?.() ?? new Date();
    const claim = await claimSignalStart(store, {
      ...item,
      workflowName: workflow.name,
      runId: crypto.randomUUID(),
      receiptId: crypto.randomUUID(),
      receivedAt: now.toISOString(),
      submittedBy,
      ...(input.idempotencyKey !== undefined
        ? { idempotencyKey: input.idempotencyKey }
        : {}),
      ...(input.chain !== undefined ? { chain: input.chain } : {}),
      ...(deps.startOwner !== undefined ? { owner: deps.startOwner } : {}),
    }, now);
    if (claim.kind === "held") {
      // the same signal, sent twice at the same moment: one started the run
      if (
        input.idempotencyKey !== undefined &&
        claim.start.idempotencyKey === input.idempotencyKey &&
        claim.start.submittedBy === submittedBy
      ) {
        return {
          started: { ...startedAnswer(workflow, claim.start), duplicate: true },
        };
      }
      continue;
    }
    if (claim.kind === "unreadable") {
      return { error: unreadableRecord(`holding ${named}`) };
    }
    if (claim.kind === "contended") break;
    const claimed = await keepClaimedStart(
      store,
      claim.start,
      input.payload as Record<string, unknown>,
    );
    if (claimed === "restarting") {
      return { started: startedAnswer(workflow, claim.start) };
    }
    const result: SignalRunStartResult = claimed === "gone"
      ? {
        kind: "refused",
        message: "this server could not confirm that it still holds the item.",
      }
      : await startRun({
        workflow,
        start: claim.start,
        inputs: mapped.inputs,
        ...(input.chain !== undefined ? { chain: input.chain } : {}),
      });
    if (result.kind === "refused") {
      try {
        await endSignalStart(store, claim.start, deps.now?.() ?? new Date(), {
          notStarted: true,
        });
      } catch {
        // Left for the sweep, which ends a start whose run never existed.
      }
      await dropStartPayload(store, claim.start);
      return {
        error: result.denied
          ? refused(
            "start_denied",
            `The signal for ${named} did not start a run: ${result.message} Nothing was stored. Sending it again will not help until an operator changes the grant.`,
          )
          : refused(
            "busy",
            `The signal for ${named} did not start a run: ${result.message} Nothing was stored. Send it again later.`,
          ),
      };
    }
    return { started: startedAnswer(workflow, claim.start) };
  }
  return {
    error: refused(
      "busy",
      `The signal for ${named} did not start a run: other signals for it were arriving at the same moment. Nothing was stored. Send it again.`,
    ),
  };
}

/**
 * decided from the definition alone, before anything stored is read, so it says
 * nothing about a run
 */
function scopeMismatch(
  input: KeyedSignalInput,
  declared: string | undefined,
): SwampError {
  const named = namedByKey({ ...input, scope: undefined });
  return refused(
    "scope_mismatch",
    declared !== undefined
      ? `The ${named} is waited for once per scope, so a signal for it must name the scope. Nothing was stored.`
      : `The ${named} has no scope, so a signal for it must not name one. Nothing was stored.`,
  );
}

async function deliverToHolder(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  input: KeyedSignalInput,
  workflow: Workflow,
  waitId: string,
  pendingReceiptId?: string,
): Promise<{ error: SwampError } | { data: WorkflowSignalData }> {
  const named = namedByKey(input);
  const typedId = `holding ${named}`;
  const outcome = await deliver(deps, store, input, {
    waitId,
    typedId,
    heldUnder: {
      workflowId: workflow.id,
      key: input.key,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
    },
    ...(pendingReceiptId !== undefined ? { pendingReceiptId } : {}),
  });
  if (!("error" in outcome)) return outcome;
  const kind = signalRefusalKind(outcome.error);
  // The claim names a wait nothing here knows: answered as that wait's ID
  // would be, in the words of the address that was given.
  const error = kind === "unknown" ? unknownWait(named) : outcome.error;
  return {
    error: {
      ...error,
      message: kind !== undefined && LEAVES_WAIT_OPEN.has(kind)
        ? `${error.message}\n"${
          waitsCommandOf(input)
        }" lists the wait and its ID.`
        : error.message,
      details: { ...(error.details as object), waitId },
    },
  };
}

function receiptOfPending(pending: PendingSignal): PendingSignalReceipt {
  return {
    id: pending.receiptId,
    receivedAt: pending.receivedAt,
    submittedBy: pending.submittedBy,
    ...(pending.idempotencyKey !== undefined
      ? { idempotencyKey: pending.idempotencyKey }
      : {}),
  };
}

function pendingAnswer(
  input: { key: string; scope?: string },
  workflow: Workflow,
  record: PendingSignal,
): { pending: WorkflowSignalPendingData } {
  return {
    pending: {
      pending: true,
      key: input.key,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      workflowId: workflow.id,
      workflowName: workflow.name,
      signal: receiptOfPending(record),
      heldUntil: heldUntil(record).toISOString(),
      ...(record.forRun !== undefined ? { heldForRun: true as const } : {}),
    },
  };
}

/**
 * the answer for a signal a wait took with nobody left to deliver it to; the
 * wait's run may have ended and its registration be gone, so the claim says
 * where the signal landed. The caller is authorized against that wait.
 */
async function landedAnswer(
  deps: WorkflowSignalDeps,
  input: KeyedSignalInput,
  workflow: Workflow,
  claim: WaitKeyClaim,
  receipt: SignalReceipt,
  how: { store: SignalWaitStore } & ({ taken: true } | { duplicate: true }),
): Promise<{ error: SwampError } | { data: WorkflowSignalData }> {
  const place: WaitPlace = {
    workflowId: workflow.id,
    workflowName: workflow.name,
    runId: claim.runId,
    jobName: claim.jobName,
    stepName: claim.stepName,
  };
  const run = await runOf(deps, place);
  if (
    input.authorize && !(await input.authorize({
      waitId: claim.waitId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      runId: claim.runId,
      ...(run
        ? {
          runWorkflow: {
            workflowId: run.workflowId,
            workflowName: run.workflowName,
          },
        }
        : {}),
    }))
  ) return { error: unknownWait(namedByKey(input)) };
  return {
    data: {
      waitId: claim.waitId,
      key: input.key,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...place,
      signal: receiptForCaller(receipt),
      // a step that took the signal on opening its wait succeeded inside its
      // run, and no resume applies it; a wait already open may have been given
      // it by another reader, and the run says whether it is still suspended
      ...(await resumeReadiness(deps, run, how.store)),
      runRecordAvailable: run !== null,
      resumeCommand: resumeCommandFor(place),
      ..."taken" in how ? { taken: true } : { duplicate: true },
    },
  };
}

/**
 * holds a signal by key that found no open wait as the key's pending signal. No
 * wait exists to authorize against: a caller answering for a server authorizes
 * the workflow first; a wait found on the way is authorized by `deliver`.
 */
async function arriveEarly(
  deps: WorkflowSignalDeps,
  store: SignalWaitStore,
  input: KeyedSignalInput,
  workflow: Workflow,
  early: DeclaredEarlyWait,
  forRun?: string,
): Promise<
  | { error: SwampError }
  | { data: WorkflowSignalData }
  | { pending: WorkflowSignalPendingData }
> {
  const named = namedByKey(input);
  const now = deps.now?.() ?? new Date();
  const validation = validateEarlyPayload(early.schema, input.payload, now);
  if (!validation.valid) {
    return {
      error: refused(
        "invalid_payload",
        `Payload refused for ${named}; nothing was stored:\n` +
          validation.errors.map((error) => `  - ${error}`).join("\n"),
        // `early`: no wait was open, so none stays open.
        { errors: validation.errors, early: true },
      ),
    };
  }
  const submittedBy = senderOf(input);
  const arrival = await holdEarlySignal(store, {
    workflowId: workflow.id,
    key: input.key,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    payload: validation.payload,
    submittedBy,
    acceptEarly: early.acceptEarly,
    ...(input.idempotencyKey !== undefined
      ? { idempotencyKey: input.idempotencyKey }
      : {}),
    ...(input.chain !== undefined ? { chain: input.chain } : {}),
    // Only a wait whose run recorded the name the caller was authorized
    // under takes the signal. The local command authorizes nobody.
    ...(input.authorize ? { authorizedFor: workflow.name } : {}),
    ...(forRun !== undefined ? { forRun } : {}),
  }, now);
  // The signal it was stored over is read by nothing now. A failure here
  // leaves that record for the sweep; the signal itself is stored.
  if (
    (arrival.kind === "pending" || arrival.kind === "held" ||
      arrival.kind === "taken") && arrival.record
  ) {
    try {
      await removeSupersededPendingSignal(store, arrival.record);
    } catch {
      // Left for the sweep.
    }
  }
  switch (arrival.kind) {
    case "pending": {
      const answer = pendingAnswer(input, workflow, arrival.record);
      const last = await lastWaitUnder(
        deps,
        store,
        input,
        scopedWaitKey(arrival.record),
      );
      return last ? { pending: { ...answer.pending, lastWait: last } } : answer;
    }
    case "already_pending":
      // The same signal, sent twice at the same moment: one was stored.
      if (
        input.idempotencyKey !== undefined &&
        arrival.record.idempotencyKey === input.idempotencyKey &&
        arrival.record.submittedBy === submittedBy
      ) {
        const { pending } = pendingAnswer(input, workflow, arrival.record);
        return { pending: { ...pending, duplicate: true } };
      }
      // Who sent it stays in the details: the message reaches telemetry.
      if (arrival.record.forRun !== undefined) {
        return {
          error: refused(
            "already_pending",
            `A signal is already held for ${named} until the run for it ends: signal ${arrival.record.receiptId}. This one was not stored: an item holds one signal while its run is busy. Send it again once that run has ended.`,
            { receipt: receiptOfPending(arrival.record) },
          ),
        };
      }
      return {
        error: refused(
          "already_pending",
          `A signal is already pending for ${named}: signal ${arrival.record.receiptId}, held until ${
            heldUntil(arrival.record).toISOString()
          }. This one was not stored. A key holds one pending signal. Send again after that time if no step has taken it.`,
          {
            receipt: receiptOfPending(arrival.record),
            heldUntil: heldUntil(arrival.record).toISOString(),
          },
        ),
      };
    case "too_many_pending":
      return {
        error: refused(
          "too_many_pending",
          `The signal for ${named} was not held: the key already keeps early signals for ${MAX_UNCLAIMED_PENDING_SCOPES} scopes no run has waited for. Nothing was stored. Send it again once its wait is open.`,
        ),
      };
    case "unreadable":
      return { error: unreadableRecord(`holding ${named}`) };
    case "contended":
      return {
        error: refused(
          "no_open_wait",
          `The signal for ${named} was not held: the key changed hands while it arrived. Send it again.`,
        ),
      };
    case "held": {
      const { claim, record } = arrival;
      // The step registers its wait before it reads the slot, so a wait not
      // registered yet has not read it: it will find this signal there.
      if (
        record && claim.early !== undefined &&
        earlySlots(claim.early).includes(record.slot) &&
        (await store.findRegistration(claim.waitId)).kind === "absent"
      ) {
        // unless the signal is older than that wait allows: every reader then
        // leaves it where it is, so it is not answered as held. The wait's
        // workflow name and schema cannot be read before it is registered.
        if (isReceivedForWait(record, { ...claim, early: claim.early })) {
          return pendingAnswer(input, workflow, record);
        }
        return {
          error: refused(
            "no_open_wait",
            `The signal for ${named} was not delivered: it arrived too long before the wait that is opening for a step to take it. Send it again once the wait is open. Run "${
              waitsCommandOf(input)
            }" for the waits that are open.`,
          ),
        };
      }
      // Otherwise the wait is signalled as any open wait is. One whose
      // claim reads this signal's slot takes the stored signal first.
      return await deliverToHolder(
        deps,
        store,
        input,
        workflow,
        claim.waitId,
        record?.receiptId,
      );
    }
    case "duplicate":
      return await landedAnswer(
        deps,
        input,
        workflow,
        arrival.claim,
        { ...arrival.outcome.receipt },
        { duplicate: true, store },
      );
    case "taken":
      return await landedAnswer(
        deps,
        input,
        workflow,
        arrival.claim,
        { ...receiptOfPending(arrival.record), waitId: arrival.claim.waitId },
        { taken: true, store },
      );
  }
}

/**
 * creates the wait's outcome record and never writes the run record; the step
 * succeeds with the message when the run is next resumed (the only writer of a
 * suspended run), so any host may signal
 */
export async function* workflowSignal(
  _ctx: LibSwampContext,
  deps: WorkflowSignalDeps,
  input: WorkflowSignalInput,
): AsyncIterable<WorkflowSignalEvent> {
  yield* withGeneratorSpan(
    "swamp.workflow.signal",
    "waitId" in input ? { "wait.id": input.waitId } : { "wait.key": input.key },
    (async function* () {
      yield { kind: "resolving" };

      const byKey = "waitId" in input ? undefined : input;
      let target: SignalTarget | undefined;
      if ("waitId" in input) {
        const waitId = normalizeWaitId(input.waitId);
        if (!waitId) {
          yield { kind: "error", error: unknownWait(input.waitId) };
          return;
        }
        const typed = input.typedWaitId;
        target = {
          waitId,
          typedId: typed !== undefined && normalizeWaitId(typed) === waitId
            ? typed
            : input.waitId,
        };
      } else if (!isWaitKey(input.key)) {
        // A string that is not in the form of a key is one no step declares.
        yield {
          kind: "error",
          error: unknownWait(namedByKey({ ...input, scope: undefined })),
        };
        return;
      } else if (input.scope !== undefined && !isWaitScope(input.scope)) {
        yield {
          kind: "error",
          error: validationFailed(`A signal's scope is ${WAIT_SCOPE_FORM}.`),
        };
        return;
      }
      if (
        input.idempotencyKey !== undefined &&
        !isIdempotencyKey(input.idempotencyKey)
      ) {
        yield {
          kind: "error",
          error: validationFailed(
            `An idempotency key is ${IDEMPOTENCY_KEY_FORM}.`,
          ),
        };
        return;
      }
      if (!deps.signalWaits.supported) {
        yield {
          kind: "error",
          error: refused(
            "unsupported",
            `This datastore cannot support a wait for a signal: ${deps.signalWaits.reason}.`,
          ),
        };
        return;
      }

      const store = deps.signalWaits.store;
      const outcome = target
        ? await deliver(deps, store, input, target)
        : await deliverByKey(deps, store, byKey!);
      if ("error" in outcome) {
        const { error } = outcome;
        yield {
          kind: "error",
          error: byKey?.scope === undefined ? error : {
            ...error,
            details: { ...(error.details as object), scope: byKey.scope },
          },
        };
        return;
      }
      if ("pending" in outcome) {
        yield { kind: "pending", data: outcome.pending };
        return;
      }
      if ("started" in outcome) {
        yield { kind: "started", data: outcome.started };
        return;
      }
      yield { kind: "completed", data: outcome.data };
    })(),
  );
}
