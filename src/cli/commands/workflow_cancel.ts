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

import { whenRunCommits } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  createWorkflowRunClaims,
  type DatastoreResolutionResult,
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
  resolveDatastoreForRepo,
  tryBehaviorLockOf,
} from "../repo_context.ts";
import { V3_WRITER_BUSY_CODE } from "../../domain/datastore_v3/writer_lease.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import type { WorkflowRunClaims } from "../../domain/workflows/run_claim.ts";
import { renderNestedCascade } from "./nested_run_hints.ts";
import { describeCauses, UserError } from "../../domain/errors.ts";
import { extraHeadersFor } from "../../infrastructure/profile/serve_settings.ts";
import {
  describeRefusedRedirect,
  isRedirectStatus,
  normalizeServerUrl,
  redactServerUrl,
} from "../../domain/auth/server_url.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
  type WorkflowId,
  type WorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import {
  OWNER_STOPPED_STEP_ERROR,
  type WorkflowRun,
} from "../../domain/workflows/workflow_run.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import { CLEANUP_GRACE_TIMEOUT_MS } from "../../domain/workflows/execution_service.ts";
import {
  cancelAndSettle,
  type EvaluatedWorkflowLookup,
  resolveSettlementWorkflow,
} from "../../domain/workflows/abort_settlement.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import {
  SWAMP_SUBDIRS,
  swampPath,
} from "../../infrastructure/persistence/paths.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import {
  isProcessAlive,
  killProcessTree,
} from "../../infrastructure/process/process_kill.ts";
import {
  localOwnerLiveness,
  RunTrackerStore,
} from "../../infrastructure/persistence/run_tracker_store.ts";
import type { RunTrackerRepository } from "../../domain/models/run_tracker_repository.ts";
import type { ActiveRun, ProcessHost } from "../../domain/models/active_run.ts";
import {
  judgeOwnerForCancel,
  secondsUntilOwnerExpires,
} from "../../domain/models/tracked_owner.ts";
import {
  cancelOrphanedMethodRuns,
  type MethodRunOutputs,
  type OwnerLiveness,
  type TryBehaviorLock,
  warnDeferredMethodRuns,
  warnUnsettledMethodRuns,
} from "../../domain/workflows/orphaned_run_reaper.ts";
import {
  caCertsFor,
  createTlsHttpClient,
  diagnoseTlsMessage,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  upstreamServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import { RUN_CANCEL_GRACE_MS } from "../../serve/suspended_run_cancel.ts";
import { GATE_WAIT_TIMEOUT_MS } from "../../serve/sync_gate.ts";
import {
  type BrokenWorkflow,
  listBrokenWorkflows,
  workflowsDirFor,
} from "../../libswamp/workflows/broken_workflow.ts";
import type { DetachedNestedRunData } from "../../libswamp/workflows/nested_runs.ts";
import {
  type CascadedNestedRunData,
  emptyNestedCascade,
  mergeNestedCascade,
  nestedCascadeFields,
  type NestedCascadeResult,
} from "../../libswamp/workflows/nested_cascade.ts";
import { localNestedCascade } from "../local_nested_cascade.ts";
import type { WorkflowRunSummary } from "../../domain/workflows/workflow_run_summary.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { basename } from "@std/path";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

const TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * Builds the serve cancel endpoint URL from the --server value. Starts from
 * the normalized http(s) URL, so userinfo, query string and fragment never
 * reach the request URL or its error text.
 */
export function buildCancelUrl(server: string, runId: string): string {
  let base: string;
  try {
    base = normalizeServerUrl(server);
  } catch {
    const shown = redactServerUrl(server);
    throw new UserError(
      `Invalid --server URL${
        shown === undefined ? "" : ` '${shown}'`
      } — expected ws://host:port (or http://)`,
    );
  }
  return `${base}/api/v1/cancel/workflow-run/${encodeURIComponent(runId)}`;
}

/** Builds a JSON-declared HTTP request for a serve-owned workflow run. */
export function buildServerCancelRequest(
  cancelUrl: string,
  token: string | undefined,
  reason: string | undefined,
  extraHeaders: Record<string, string> = extraHeadersFor(cancelUrl),
): Request {
  // set() so a pass-through header of any casing cannot join a protocol header
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return new Request(cancelUrl, {
    method: "POST",
    headers,
    // a redirect would carry the token and pass-through headers elsewhere
    redirect: "manual",
    ...(reason === undefined ? {} : { body: JSON.stringify({ reason }) }),
  });
}

/**
 * How long `--server` waits for the cancel endpoint to answer. Cancelling a
 * run serve is driving waits up to {@link RUN_CANCEL_GRACE_MS} for it to stop,
 * then may wait for the sync gate (up to {@link GATE_WAIT_TIMEOUT_MS}) to
 * cancel a run the resume left suspended, then pushes. The margin covers the
 * suspended-run lookup and the push.
 */
export const SERVER_CANCEL_TIMEOUT_MS = RUN_CANCEL_GRACE_MS +
  GATE_WAIT_TIMEOUT_MS + 30_000;

/**
 * The error for a `--server` cancel request that got no answer. A timeout
 * says the cancel may still complete, because the server keeps working on it
 * after the client stops waiting.
 */
export function serverCancelFailure(
  server: string,
  runId: string,
  error: unknown,
): UserError {
  const shown = redactServerUrl(server) ?? "(invalid URL)";
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return new UserError(
      `No answer from ${shown} within ${
        SERVER_CANCEL_TIMEOUT_MS / 1000
      }s. The cancel may still complete on the server; check it with 'swamp workflow history get ${runId} --server ${shown}'.`,
    );
  }
  const reason = describeCauses(error);
  // The cause text embeds the request URL, run id included, and the diagnosis
  // matches bare substrings, so only the certificate failure itself reaches it.
  const failure = reason.indexOf("invalid peer certificate");
  const diagnosis = failure === -1
    ? undefined
    : diagnoseTlsMessage(reason.slice(failure));
  return new UserError(diagnosis ?? `Could not connect to ${shown}: ${reason}`);
}

/**
 * Posts a `--server` cancel and returns the server's JSON answer. `caCerts` are
 * the certificates from `--ca-cert` / `SWAMP_CA_CERT`; the client that trusts
 * them stays open until the answer has been read.
 */
export async function sendServerCancel(
  server: string,
  runId: string,
  request: Request,
  caCerts: string[] | undefined,
): Promise<Record<string, unknown>> {
  const client = caCerts?.length ? createTlsHttpClient({ caCerts }) : undefined;
  try {
    const response = await fetch(request, {
      ...(client ? { client } : {}),
      signal: AbortSignal.timeout(SERVER_CANCEL_TIMEOUT_MS),
    });
    if (isRedirectStatus(response.status)) {
      await response.body?.cancel();
      throw new UserError(
        describeRefusedRedirect(
          request.url,
          `/api/v1/cancel/workflow-run/${encodeURIComponent(runId)}`,
          response.status,
          response.headers.get("location"),
        ),
      );
    }
    if (!response.ok) {
      throw serverCancelRejection(
        response.status,
        response.statusText,
        await response.text(),
      );
    }
    return await response.json();
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw serverCancelFailure(server, runId, error);
  } finally {
    client?.close();
  }
}

/**
 * The error for a `--server` cancel the server refused. Serve answers most
 * refusals with a JSON `{status, message}` body, whose message is shown on its
 * own; plain-text answers (401, 429) keep the status for context.
 */
export function serverCancelRejection(
  status: number,
  statusText: string,
  text: string,
): UserError {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null) {
      const message = (body as Record<string, unknown>).message;
      if (typeof message === "string" && message !== "") {
        return new UserError(message);
      }
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return new UserError(`Server returned ${status}: ${text || statusText}`);
}

/**
 * a member's local run holds only a pid, meaningless on another machine, so the
 * checkout's run tracker says which runs it drives; anything else is stopped by
 * serve
 */
export function foreignRunServer(
  runId: string | undefined,
  repoDir: string,
  serve: string | undefined = upstreamServeUrl(),
): string | undefined {
  if (runId === undefined || serve === undefined) return undefined;
  let tracker: RunTrackerStore;
  try {
    tracker = RunTrackerStore.fromSwampDir(swampPath(repoDir));
  } catch {
    return undefined;
  }
  try {
    return tracker.findById(runId) === null ? serve : undefined;
  } finally {
    tracker.close();
  }
}

/**
 * Splits the runs `--all` acts on into this checkout's own and, in a
 * serve-mode checkout, those it did not start (swamp-club#4274). The latter
 * are another member's: their cancel is a decision serve makes, so `--all`
 * leaves them for `--run`, which sends the cancel to serve. Outside serve
 * mode every run is the checkout's to settle; whether its process is
 * stopped is decided per run by {@link trackedOwner}.
 */
export function splitForeignRuns<T extends { run: Pick<WorkflowRun, "id"> }>(
  runs: readonly T[],
  runTracker: Pick<RunTrackerRepository, "findById">,
  serveMode: boolean,
): { own: T[]; foreign: T[] } {
  if (!serveMode) return { own: [...runs], foreign: [] };
  const own: T[] = [];
  const foreign: T[] = [];
  for (const entry of runs) {
    (runTracker.findById(entry.run.id) === null ? foreign : own).push(entry);
  }
  return { own, foreign };
}

export function isServeOwnedRun(run: WorkflowRun): boolean {
  return run.instanceId !== undefined;
}

/**
 * How long cancel waits for a run's owning process to exit after SIGTERM
 * before it SIGKILLs it. The owner runs the cancelled run's always/completed
 * cleanup steps under {@link CLEANUP_GRACE_TIMEOUT_MS}; the margin covers the
 * wait for the model methods the abort interrupted to stop and save their
 * method runs (at most `STEP_STOP_GRACE_MS` after the abort) and the owner's
 * final save of the run. It does not budget a slow push to a remote datastore
 * after cleanup, nor a second cleanup level; an owner still running then is
 * killed, and the record it left is settled with
 * {@link OWNER_STOPPED_STEP_ERROR}.
 */
export const OWNER_STOP_GRACE_MS = CLEANUP_GRACE_TIMEOUT_MS + 10_000;

const STOP_GRACE_SECONDS = OWNER_STOP_GRACE_MS / 1000;

export interface CancelLocalRunDeps {
  runRepo: Pick<WorkflowRunRepository, "findById" | "save" | "findStepStarts">;
  /** Reads a run's own evaluated workflow snapshot, to settle it against. */
  findEvaluatedWorkflow: EvaluatedWorkflowLookup;
  /** The tracker rows of the stopped owner, closed once it is gone. */
  runTracker: RunTrackerRepository;
  /**
   * Claims the run while its record is settled, so the cancel acts on the
   * run as stored and no other writer saves over it (swamp-club#2919).
   */
  runClaims: WorkflowRunClaims;
  /** The method-run records of the stopped owner's steps. */
  outputRepo: MethodRunOutputs;
  /** A stopped owner's outputs are settled only under their behavior's lock. */
  tryBehaviorLock?: TryBehaviorLock;
  killProcess?: (
    pid: number,
    options: { maxWaitMs: number },
  ) => Promise<boolean>;
  /** Whether a stopped owner is gone; defaults to this host's process table. */
  liveness?: OwnerLiveness;
  /** Owners {@link stopLocalRunOwners} stopped before the writer was taken. */
  preStopped?: ReadonlySet<number>;
}

/**
 * The id of the workflow whose runs hold `run`. A run whose definition is
 * gone has only the id it recorded.
 */
function workflowIdOf(
  run: WorkflowRun,
  workflow: Workflow | undefined,
): WorkflowId {
  return workflow?.id ?? createWorkflowId(run.workflowId);
}

/** The workflow's current name, or the one `run` recorded when it is gone. */
function workflowNameOf(
  run: WorkflowRun,
  workflow: Workflow | undefined,
): string {
  return workflow?.name ?? run.workflowName;
}

/**
 * What this checkout's run tracker says about the process a run's record
 * names (swamp-club#4274). A run record is data that a v2 S3/GCS datastore
 * syncs between members and a team-mode checkout takes from serve's feed, so
 * its `pid` and `instanceId` are whatever its writer put there. The tracker
 * is this checkout's own record of the processes it started, never synced,
 * so it alone decides which process cancel may stop.
 *
 * - `none`: the record names no other process.
 * - `stop`: a workflow row of this run on this host, not serve's, running
 *   (or `interrupted` by a reaper that judged it on heartbeat age alone)
 *   under the record's pid. This is the only verdict cancel kills on.
 * - `serveOwned`: a serve instance drives the run, so its pid is the serve
 *   process. The row decides, not the record's `instanceId`.
 * - `mismatch`: a row of this run on this host that does not name the
 *   record's pid as its running owner: a local resume whose first save
 *   landed before its row was handed over, or a run another machine
 *   resumed. See {@link awaitRowHandOver}.
 * - `untracked`: no row of this run on this host. The pid names no process
 *   this checkout started.
 */
export type TrackedOwner =
  | { kind: "none" }
  | { kind: "stop"; pid: number }
  | { kind: "serveOwned" }
  /** live in another container or on another host: never signalled or saved over */
  | { kind: "elsewhere"; advice: string }
  | { kind: "mismatch" }
  | { kind: "untracked" };

export function trackedOwner(
  run: Pick<WorkflowRun, "id" | "pid">,
  runTracker: Pick<RunTrackerRepository, "findById">,
  liveness: OwnerLiveness,
): TrackedOwner {
  const pid = run.pid;
  if (!pid) return { kind: "none" };
  const row = runTracker.findById(run.id);
  const owner = row === null ? "here" : judgeOwnerForCancel(row, liveness);
  // a pid from another process table can equal this process's
  if (pid === Deno.pid && owner === "here") return { kind: "none" };
  if (
    row === null || row.runKind !== "workflow" ||
    row.isOtherInstanceThan(liveness.instanceId)
  ) {
    return { kind: "untracked" };
  }
  const owns = row.pid === pid &&
    (row.status === "running" || row.status === "interrupted");
  if (owner !== "here" && owns) {
    // nothing here can stop it, so once it reads as gone the record is settled
    if (owner === "gone_elsewhere") return { kind: "untracked" };
    return row.isServeOwned
      ? { kind: "serveOwned" }
      : { kind: "elsewhere", advice: elsewhereAdvice(row, liveness) };
  }
  if (row.placementFrom(liveness) === "other_host") {
    return { kind: "untracked" };
  }
  if (row.isServeOwned) return { kind: "serveOwned" };
  return owns ? { kind: "stop", pid } : { kind: "mismatch" };
}

export function elsewhereAdvice(row: ActiveRun, here: ProcessHost): string {
  const seconds = secondsUntilOwnerExpires(row);
  return row.placementFrom(here) === "other_host"
    ? `the process running it is on another host, ${row.hostname}, and reported recently. ` +
      `Cancel it there or, if that host or container has stopped, cancel it here again in ${seconds}s.`
    : `the process running it is in another container on this host and reported recently. ` +
      `Cancel it in that container or, if that container has stopped, cancel it here again in ${seconds}s.`;
}

/** The pid cancel stops for `run`: only one the run tracker vouches for. */
function ownerPidToStop(
  run: WorkflowRun,
  runTracker: Pick<RunTrackerRepository, "findById">,
  liveness: OwnerLiveness,
): number | undefined {
  const owner = trackedOwner(run, runTracker, liveness);
  return owner.kind === "stop" ? owner.pid : undefined;
}

/** Whether cancel will wait on a live process to stop for `run`. */
function waitsOnOwner(
  run: WorkflowRun,
  runTracker: Pick<RunTrackerRepository, "findById">,
  liveness: OwnerLiveness = localOwnerLiveness(),
): boolean {
  const pid = ownerPidToStop(run, runTracker, liveness);
  return pid !== undefined && isProcessAlive(pid);
}

/**
 * How long cancel waits for a local resume to hand a run's tracker row to
 * itself. The resume does so in the statement after it releases the run's
 * claim, so the wait only spans a scheduler gap; a row that still does not
 * name the record's pid after it belongs to a run resumed on another
 * machine.
 */
export const ROW_HAND_OVER_WAIT_MS = 1_000;
const ROW_HAND_OVER_POLL_MS = 25;

/**
 * Re-reads `run`'s tracker row for up to {@link ROW_HAND_OVER_WAIT_MS} while
 * it is a `mismatch`, and returns the first other verdict, or `mismatch`
 * when the row never changes (swamp-club#4274).
 */
async function awaitRowHandOver(
  run: Pick<WorkflowRun, "id" | "pid">,
  runTracker: Pick<RunTrackerRepository, "findById">,
  liveness: OwnerLiveness,
): Promise<TrackedOwner> {
  const deadline = Date.now() + ROW_HAND_OVER_WAIT_MS;
  for (;;) {
    const owner = trackedOwner(run, runTracker, liveness);
    if (owner.kind !== "mismatch" || Date.now() >= deadline) return owner;
    await new Promise((resolve) => setTimeout(resolve, ROW_HAND_OVER_POLL_MS));
  }
}

function serveTookOverMessage(runId: string): string {
  return `Run ${runId} was taken over by a serve instance and was not cancelled. ` +
    `Use --server to cancel it: swamp workflow cancel --run ${runId} --server <url>`;
}

async function stopOwner(
  pid: number,
  killProcess: NonNullable<CancelLocalRunDeps["killProcess"]>,
): Promise<void> {
  await killProcess(pid, { maxWaitMs: OWNER_STOP_GRACE_MS });
}

/**
 * Closes what a stopped owner left open: an owner killed after its grace, or
 * one that died before the cancel, never completed its tracker rows or saved
 * its steps' method runs. Each method run still `running` under its pid is
 * cancelled with {@link OWNER_STOPPED_STEP_ERROR}, as its step is, and then
 * its method rows, and the rows of the `cancelled` runs, still `running` on
 * this host are completed `cancelled` with `reason`. Another workflow run of
 * the same process, such as a nested child this cancel does not settle,
 * keeps its row for `run doctor`. An owner that settled itself left nothing
 * running, and one still alive is left alone. A method run whose output
 * cannot be read or saved does not stop the cancel: its row is marked
 * `interrupted` instead, so `run doctor --fix` settles it later.
 */
async function closeStoppedOwnerRuns(
  pid: number,
  cancelled: ReadonlySet<string>,
  reason: string,
  {
    runTracker,
    outputRepo,
    tryBehaviorLock,
    liveness = localOwnerLiveness(),
  }: Pick<
    CancelLocalRunDeps,
    "runTracker" | "outputRepo" | "tryBehaviorLock" | "liveness"
  >,
): Promise<void> {
  if (!liveness.isDead(pid)) return;
  const rows = runTracker.findAllRunning().filter((row) =>
    row.pid === pid && row.placementFrom(liveness) === "here" &&
    !row.isOtherInstanceThan(liveness.instanceId) &&
    (row.runKind === "model_method" || cancelled.has(row.id))
  );
  await closeOwnerRows(rows, reason, {
    runTracker,
    outputRepo,
    tryBehaviorLock,
  });
}

/**
 * As {@link closeStoppedOwnerRuns}, for runs whose owner was in another
 * container or on another host and stopped reporting: it cannot be signalled
 * from here, and nothing in it is left to settle its rows.
 */
async function closeExpiredOwnerRuns(
  runs: readonly WorkflowRun[],
  reason: string,
  {
    runTracker,
    outputRepo,
    tryBehaviorLock,
    liveness = localOwnerLiveness(),
  }: Pick<
    CancelLocalRunDeps,
    "runTracker" | "outputRepo" | "tryBehaviorLock" | "liveness"
  >,
): Promise<void> {
  const expired = (row: ActiveRun) =>
    judgeOwnerForCancel(row, liveness) === "gone_elsewhere";
  const cancelled = new Set<string>(runs.map((run) => run.id));
  const running = runTracker.findAllRunning().filter(expired);
  const owners = running.filter((row) =>
    cancelled.has(row.id) && !row.isServeOwned
  );
  if (owners.length === 0) return;
  await closeOwnerRows(
    running.filter((row) =>
      cancelled.has(row.id) ||
      (row.runKind === "model_method" &&
        owners.some((owner) => owner.sharesOwnerWith(row)))
    ),
    reason,
    { runTracker, outputRepo, tryBehaviorLock },
  );
}

async function closeOwnerRows(
  rows: readonly ActiveRun[],
  reason: string,
  { runTracker, outputRepo, tryBehaviorLock }: Pick<
    CancelLocalRunDeps,
    "runTracker" | "outputRepo" | "tryBehaviorLock"
  >,
): Promise<void> {
  const { failed, errors, deferred } = await cancelOrphanedMethodRuns(
    outputRepo,
    rows.filter((row) => row.runKind === "model_method"),
    OWNER_STOPPED_STEP_ERROR,
    tryBehaviorLock,
  );
  warnUnsettledMethodRuns(failed.length, errors);
  warnDeferredMethodRuns(deferred);
  const unsettled = new Set(failed.map((row) => row.id));
  const left = new Set(deferred.map((row) => row.id));
  for (const row of rows) {
    // its row stays running, so the next cancel finds it again
    if (left.has(row.id)) continue;
    if (unsettled.has(row.id)) {
      runTracker.complete(row.id, "interrupted");
    } else {
      runTracker.complete(row.id, "cancelled", reason);
    }
  }
}

/**
 * A run this cancel left as it found it under the claim, because another
 * process had taken it over.
 */
export class RunNotCancelledError extends UserError {
  constructor(message: string, readonly status: string) {
    super(message);
    this.name = "RunNotCancelledError";
  }
}

/** A live process that took the run over before cancel claimed it. */
interface TakenOver {
  takenOverBy: number;
}

/**
 * How many times one cancel stops a process that took the run over before
 * giving up. Each needs a new `workflow resume` to win the run's claim in the
 * moment between a stop and the settle that follows it.
 */
const MAX_TAKE_OVER_STOPS = 3;

/**
 * Settles the run's record (see {@link settleCancelledRun}), first stopping
 * any process that took the run over since the caller stopped its owners.
 * `stopped` holds the pids already stopped and gains each one stopped here.
 * Throws {@link RunNotCancelledError}, having saved nothing, for a run a
 * serve instance took over or one that keeps being taken over.
 */
async function settleStoppingNewOwners(
  run: WorkflowRun,
  workflow: Workflow | undefined,
  reason: string,
  stopped: Set<number>,
  killProcess: NonNullable<CancelLocalRunDeps["killProcess"]>,
  deps: Omit<CancelLocalRunDeps, "killProcess">,
): Promise<WorkflowRun | null> {
  for (let stops = 0;; stops++) {
    const outcome = await settleCancelledRun(
      run,
      workflow,
      reason,
      stopped,
      deps,
    );
    if (outcome === null || !("takenOverBy" in outcome)) return outcome;
    const pid = outcome.takenOverBy;
    if (stops >= MAX_TAKE_OVER_STOPS) {
      throw new RunNotCancelledError(
        `Run ${run.id} is running under another process (pid ${pid}) and was not cancelled. Cancel it again.`,
        "running",
      );
    }
    await stopOwner(pid, killProcess);
    await closeStoppedOwnerRuns(pid, new Set([run.id]), reason, deps);
    stopped.add(pid);
  }
}

/**
 * Re-reads a run whose owner was stopped: the owner saves its own final
 * record while handling SIGTERM, and saving the pre-kill snapshot would
 * overwrite it. A run the owner already finished keeps its record (a
 * cancelled one gets this reason); a run still active is cancelled, its
 * unfinished jobs and steps settled against the run's evaluated snapshot, or
 * else `workflow`, or from its records alone when the definition is gone
 * too, with the steps its stopped owner left running failed with
 * {@link OWNER_STOPPED_STEP_ERROR}. Returns the persisted run, or null when
 * the record no longer exists.
 *
 * The read, the settlement and the save hold the run's claim, so an approve
 * or reject of the same run lands wholly before or wholly after them.
 *
 * A resume can take the run over after the caller chose which owners to stop
 * and before the claim is taken here. The record then reads `running` under a
 * live process that is not in `stopped`. Nothing is saved over it: its pid is
 * returned as {@link TakenOver} for the caller to stop first.
 */
async function settleCancelledRun(
  run: WorkflowRun,
  workflow: Workflow | undefined,
  reason: string,
  stopped: ReadonlySet<number>,
  {
    runRepo,
    findEvaluatedWorkflow,
    runClaims,
    runTracker,
    liveness = localOwnerLiveness(),
  }: Pick<
    CancelLocalRunDeps,
    | "runRepo"
    | "findEvaluatedWorkflow"
    | "runClaims"
    | "runTracker"
    | "liveness"
  >,
): Promise<WorkflowRun | TakenOver | null> {
  const workflowId = workflowIdOf(run, workflow);
  return await runClaims.withClaim(run.id, async () => {
    const current = await runRepo.findById(workflowId, run.id);
    if (!current) {
      return null;
    }
    const pid = current.pid;
    // asked first: a pid from elsewhere says nothing in the checks below
    const row = runTracker.findById(current.id);
    const elsewhere = current.status === "running" && row !== null &&
        judgeOwnerForCancel(row, liveness) !== "here"
      ? trackedOwner(current, runTracker, liveness)
      : undefined;
    if (elsewhere?.kind === "serveOwned") {
      throw new RunNotCancelledError(
        serveTookOverMessage(run.id),
        current.status,
      );
    }
    if (elsewhere?.kind === "elsewhere") {
      throw new RunNotCancelledError(
        `Run ${run.id} was not cancelled: ${elsewhere.advice}`,
        current.status,
      );
    }
    if (
      current.status === "running" && pid && pid !== Deno.pid &&
      !stopped.has(pid) && !liveness.isDead(pid)
    ) {
      // A serve instance resumed the run. Its pid is the server's own, which
      // drives every other run it has: it is never stopped from here.
      if (isServeOwnedRun(current)) {
        throw new RunNotCancelledError(
          serveTookOverMessage(run.id),
          current.status,
        );
      }
      // The record's pid is stopped only when this checkout's tracker says
      // the process is the run's (swamp-club#4274).
      let owner = trackedOwner(current, runTracker, liveness);
      // A local resume hands its row over just after it releases the claim,
      // so a row still under the old owner may be about to name the
      // record's pid. A row that never does is a run resumed on another
      // machine: its pid names nothing here, and it is settled.
      if (owner.kind === "mismatch") {
        owner = await awaitRowHandOver(current, runTracker, liveness);
      }
      switch (owner.kind) {
        case "stop":
          return { takenOverBy: owner.pid };
        case "serveOwned":
          throw new RunNotCancelledError(
            serveTookOverMessage(run.id),
            current.status,
          );
        case "elsewhere":
        case "mismatch":
        case "untracked":
        case "none":
          // No process of this checkout's: the record is settled.
          break;
      }
    }
    if (current.status === "running") {
      current.applyStepStarts(
        await runRepo.findStepStarts(workflowId, current.id),
      );
    }
    if (current.isCancellable) {
      cancelAndSettle(
        current,
        await resolveSettlementWorkflow(
          current,
          workflow,
          findEvaluatedWorkflow,
        ),
        reason,
        current.status === "running"
          ? { inFlightStepError: OWNER_STOPPED_STEP_ERROR }
          : undefined,
      );
    } else if (current.status === "cancelled") {
      current.recordCancelReason(reason);
    } else {
      return current;
    }
    await runRepo.save(workflowId, current);
    return current;
  });
}

/**
 * Cancels a locally-owned run. Stops the owning process first, giving it
 * {@link OWNER_STOP_GRACE_MS} to run cleanup and save its own outcome, closes
 * what it left open (see {@link closeStoppedOwnerRuns}), then settles the
 * record (see {@link settleCancelledRun}), stopping a process that took the
 * run over in between. `workflow` is undefined for a run whose definition
 * was deleted. Returns the persisted run, or null when the record no longer
 * exists.
 */
export async function cancelLocalRun(
  run: WorkflowRun,
  workflow: Workflow | undefined,
  reason: string,
  { killProcess = killProcessTree, ...deps }: CancelLocalRunDeps,
): Promise<WorkflowRun | null> {
  const stopped = new Set(deps.preStopped);
  for (const pid of await stopLocalRunOwners([run], { killProcess, ...deps })) {
    stopped.add(pid);
  }
  for (const pid of stopped) {
    await closeStoppedOwnerRuns(pid, new Set([run.id]), reason, deps);
  }
  await closeExpiredOwnerRuns([run], reason, deps);
  return await settleStoppingNewOwners(
    run,
    workflow,
    reason,
    stopped,
    killProcess,
    deps,
  );
}

/**
 * Stops, together and each once, the owners this checkout's run tracker
 * vouches for, and returns their pids. Needs no datastore writer, so it can
 * stop an owner that holds one for its whole run.
 */
export async function stopLocalRunOwners(
  runs: readonly WorkflowRun[],
  { killProcess = killProcessTree, runTracker, liveness, preStopped }: Pick<
    CancelLocalRunDeps,
    "killProcess" | "runTracker" | "liveness" | "preStopped"
  >,
): Promise<Set<number>> {
  const pids = new Set<number>();
  for (const run of runs) {
    const pid = ownerPidToStop(
      run,
      runTracker,
      liveness ?? localOwnerLiveness(),
    );
    if (pid !== undefined && !preStopped?.has(pid)) pids.add(pid);
  }
  await Promise.all([...pids].map((pid) => stopOwner(pid, killProcess)));
  return pids;
}

/**
 * Whether cancel stops a run's owner before it takes the writer: on v3 an owner
 * may hold it for its whole run (bucket, team checkout, older swamp). The settle
 * never relies on that: it reads each run under its claim, which catches it up.
 */
export function ownerHoldsWriterOf(
  resolution: Pick<DatastoreResolutionResult, "engine">,
): boolean {
  return resolution.engine === "v3";
}

export async function ownerHoldsWriter(repoDir: string): Promise<boolean> {
  return ownerHoldsWriterOf(await resolveDatastoreForRepo(repoDir));
}

/**
 * Opens the writer for a cancel's settle step. A cancel is never answered with
 * the writer-busy refusal: `busy` names what the cancel did and what to do next.
 */
export async function openCancelWriter<T>(
  open: () => Promise<T>,
  busy: (holder: string) => UserError,
): Promise<T> {
  try {
    return await open();
  } catch (error) {
    if ((error as { code?: unknown })?.code !== V3_WRITER_BUSY_CODE) {
      throw error;
    }
    const holder = (error as { cause?: { holder?: { pid?: number } } }).cause
      ?.holder?.pid;
    throw busy(
      holder === undefined ? "another swamp process" : `process ${holder}`,
    );
  }
}

/** Runs `fn` with the repository's run tracker open. */
async function withRunTracker<T>(
  repoDir: string,
  fn: (runTracker: RunTrackerRepository) => Promise<T>,
  repoContext?: Parameters<typeof whenRunCommits>[0],
): Promise<T> {
  const runTracker = RunTrackerStore.fromSwampDir(
    swampPath(repoDir),
    repoContext === undefined ? {} : {
      whenRunCommits: (runId, change) =>
        whenRunCommits(repoContext, runId, change),
    },
  );
  try {
    return await fn(runTracker);
  } finally {
    runTracker.close();
  }
}

/**
 * the tracker rows follow the records only once those have committed: a commit
 * that fails throws before any row says cancelled
 */
async function runCancelUnit<T>(
  repoContext: Parameters<typeof runCommandInRootUnit>[0],
  repoDir: string,
  reason: string,
  cancel: () => Promise<T>,
  cancelledRunIds: (result: T) => readonly string[],
): Promise<T> {
  // no push, so the saves stage into the unit instead of reaching the hook
  // through signalChange's fallback
  const result = await runCommandInRootUnit(
    repoContext,
    { push: undefined },
    cancel,
  );
  const ids = cancelledRunIds(result);
  if (ids.length === 0) return result;
  try {
    await withRunTracker(repoDir, (runTracker) => {
      for (const id of ids) {
        runTracker.closeWithRecord(id, "cancelled", reason);
      }
      return Promise.resolve();
    });
  } catch (error) {
    cancelLogger
      .warn`Run history could not be updated after the cancel; run 'swamp run doctor --fix' to correct it: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  return result;
}

/** A run to cancel, with its workflow's definition when one still exists. */
export interface LocalCancelTarget {
  run: WorkflowRun;
  workflow: Workflow | undefined;
}

export interface CancelAllResult {
  cancelled: { runId: string; workflowName: string; previousStatus: string }[];
  /** Runs that reached another terminal status before the cancel landed. */
  finished: {
    runId: string;
    workflowName: string;
    previousStatus: string;
    status: string;
  }[];
  /** Runs whose record was deleted during the cancel. */
  deleted: { runId: string; workflowName: string }[];
  /**
   * Runs left as they were: another process took them over during the
   * cancel, or their claim could not be taken in time.
   */
  notCancelled: {
    runId: string;
    workflowName: string;
    status: string;
    reason: string;
  }[];
  /** A run in `notCancelled` is there because its claim timed out. */
  claimTimedOut: boolean;
}

/** The exit code of a lock timeout (EX_TEMPFAIL): retry with backoff. */
const LOCK_TIMEOUT_EXIT_CODE = 75;

/** Whether `error` is a lock timeout, core's or a datastore extension's. */
function isLockTimeout(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && code.toLowerCase() === "lock_timeout";
}

/**
 * Cancels locally-owned runs and sorts the outcomes, so only runs that
 * actually ended cancelled count as cancelled. The owning processes are
 * stopped together so their cleanup grace periods overlap, each process once:
 * a nested workflow run shares its parent's process, and a second SIGTERM
 * makes an owner exit at once, skipping its cleanup. Records are then settled
 * in input order.
 */
export async function cancelAllLocalRuns(
  runs: LocalCancelTarget[],
  reason: string,
  { killProcess = killProcessTree, ...deps }: CancelLocalRunDeps,
): Promise<CancelAllResult> {
  const pids = new Set(deps.preStopped);
  const stopping = await stopLocalRunOwners(runs.map(({ run }) => run), {
    killProcess,
    ...deps,
  });
  for (const pid of stopping) pids.add(pid);
  const cancelled = new Set(runs.map(({ run }) => run.id as string));
  for (const pid of pids) {
    await closeStoppedOwnerRuns(pid, cancelled, reason, deps);
  }
  await closeExpiredOwnerRuns(runs.map(({ run }) => run), reason, deps);

  const result: CancelAllResult = {
    cancelled: [],
    finished: [],
    deleted: [],
    notCancelled: [],
    claimTimedOut: false,
  };
  for (const { run, workflow } of runs) {
    const workflowName = workflowNameOf(run, workflow);
    const previousStatus = run.status;
    let finalRun: WorkflowRun | null;
    try {
      finalRun = await settleStoppingNewOwners(
        run,
        workflow,
        reason,
        pids,
        killProcess,
        deps,
      );
    } catch (error) {
      // The other runs' owners are already stopped: their records still
      // have to be settled.
      if (error instanceof RunNotCancelledError) {
        result.notCancelled.push({
          runId: run.id,
          workflowName,
          status: error.status,
          reason: error.message,
        });
        continue;
      }
      if (!isLockTimeout(error)) throw error;
      // The claim could not be taken, so nothing was settled here. The
      // record is reported as it stands: a stopped owner may have saved its
      // own outcome.
      finalRun = await deps.runRepo.findById(
        workflowIdOf(run, workflow),
        run.id,
      );
      if (finalRun && !TERMINAL_STATUSES.has(finalRun.status)) {
        result.claimTimedOut = true;
        result.notCancelled.push({
          runId: run.id,
          workflowName,
          status: finalRun.status,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }
    if (!finalRun) {
      result.deleted.push({ runId: run.id, workflowName });
    } else if (finalRun.status === "cancelled") {
      result.cancelled.push({ runId: run.id, workflowName, previousStatus });
    } else {
      result.finished.push({
        runId: run.id,
        workflowName,
        previousStatus,
        status: finalRun.status,
      });
    }
  }
  return result;
}

const cancelLogger = getSwampLogger(["workflow", "cancel"]);

/**
 * What cancel finds its runs through: a run by its id alone, and the runs of
 * workflows whose definition is gone, read through each run directory's index
 * so no run is parsed that is not a candidate. Structural so the
 * {@link WorkflowRunRepository} port does not grow these lookups.
 */
export interface CancelTargetDeps {
  workflowRepo: Pick<WorkflowRepository, "findByName" | "findById" | "findAll">;
  runRepo:
    & Pick<WorkflowRunRepository, "findById" | "findAllByWorkflowId">
    & {
      findGlobalById(
        runId: WorkflowRunId,
      ): Promise<{ run: WorkflowRun; workflowId: WorkflowId } | null>;
      listWorkflowIds(): Promise<WorkflowId[]>;
      findAllSummariesFromIndex(
        workflowId: WorkflowId,
      ): Promise<WorkflowRunSummary[]>;
    };
  /**
   * The workflow files that fail to load. The repository skips them, so their
   * workflows look like deleted ones; they are not.
   */
  listBrokenWorkflows: () => Promise<BrokenWorkflow[]>;
}

/** An active run whose workflow file exists but fails to load. */
export interface UnloadableWorkflowRun {
  run: WorkflowRun;
  broken: BrokenWorkflow;
}

/**
 * The broken workflow file that is `run`'s definition, if any. A file too
 * broken to give its id or name is matched on its file name, which carries
 * one or the other.
 */
function brokenDefinitionOf(
  run: WorkflowRun,
  workflowId: WorkflowId,
  broken: BrokenWorkflow[],
): BrokenWorkflow | undefined {
  return broken.find((candidate) => {
    const stem = basename(candidate.file)
      .replace(/^workflow-/, "").replace(/\.yaml$/, "");
    return [candidate.id, candidate.name, stem].some((key) =>
      key === workflowId || key === run.workflowName
    );
  });
}

/**
 * The active runs in run directories that no loaded definition owns, newest
 * first within each workflow. Only those directories are read, and each
 * through its index: a run is loaded only when the index says it is active
 * and, with `matching`, that its workflow id or recorded name is that value.
 *
 * With `skipUnreadable`, a directory that cannot be read is skipped with a
 * warning instead of failing the lookup.
 */
async function findActiveRunsWithoutDefinition(
  { runRepo }: CancelTargetDeps,
  defined: ReadonlySet<string>,
  options: { matching?: string; skipUnreadable: boolean },
): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
  const { matching, skipUnreadable } = options;
  const results: { run: WorkflowRun; workflowId: WorkflowId }[] = [];
  for (const workflowId of await runRepo.listWorkflowIds()) {
    if (defined.has(workflowId)) continue;
    const runs: WorkflowRun[] = [];
    try {
      for (
        const summary of await runRepo.findAllSummariesFromIndex(workflowId)
      ) {
        if (TERMINAL_STATUSES.has(summary.status)) continue;
        if (
          matching !== undefined && workflowId !== matching &&
          summary.workflowName !== matching
        ) {
          continue;
        }
        const run = await runRepo.findById(
          workflowId,
          createWorkflowRunId(summary.id),
        );
        // The index can trail the record: the record decides.
        if (run && !TERMINAL_STATUSES.has(run.status)) runs.push(run);
      }
    } catch (error) {
      if (!skipUnreadable) throw error;
      cancelLogger
        .warn`Skipped the runs of workflow ${workflowId}, which could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`;
      continue;
    }
    runs.sort((a, b) =>
      (b.startedAt?.getTime() ?? 0) - (a.startedAt?.getTime() ?? 0)
    );
    for (const run of runs) results.push({ run, workflowId });
  }
  return results;
}

/**
 * Every run that has not finished, across all workflows, grouped by workflow
 * in definition order with each workflow's newest run first. The runs of
 * deleted workflows follow, without a workflow. A run whose workflow file
 * exists but fails to load is not cancelled with the rest: it is returned
 * apart, as `unloadable`.
 */
export async function findAllActiveRuns(
  deps: CancelTargetDeps,
): Promise<
  { active: LocalCancelTarget[]; unloadable: UnloadableWorkflowRun[] }
> {
  const { workflowRepo, runRepo } = deps;
  const active: LocalCancelTarget[] = [];
  const defined = new Set<string>();
  for (const workflow of await workflowRepo.findAll()) {
    if (defined.has(workflow.id)) continue;
    defined.add(workflow.id);
    for (const run of await runRepo.findAllByWorkflowId(workflow.id)) {
      if (!TERMINAL_STATUSES.has(run.status)) active.push({ run, workflow });
    }
  }
  const undefinedRuns = await findActiveRunsWithoutDefinition(deps, defined, {
    skipUnreadable: false,
  });
  const broken = undefinedRuns.length > 0
    ? await deps.listBrokenWorkflows()
    : [];
  const unloadable: UnloadableWorkflowRun[] = [];
  for (const { run, workflowId } of undefinedRuns) {
    const brokenDefinition = brokenDefinitionOf(run, workflowId, broken);
    if (brokenDefinition) unloadable.push({ run, broken: brokenDefinition });
    else active.push({ run, workflow: undefined });
  }
  return { active, unloadable };
}

/** The run started last; a run that never started loses to one that did. */
function latestRun(runs: WorkflowRun[]): WorkflowRun {
  return runs.reduce((latest, current) => {
    if (!latest.startedAt) return current;
    if (!current.startedAt) return latest;
    return current.startedAt > latest.startedAt ? current : latest;
  });
}

async function findWorkflow(
  workflowRepo: CancelTargetDeps["workflowRepo"],
  workflowIdOrName: string,
): Promise<Workflow | null> {
  return await workflowRepo.findByName(workflowIdOrName) ??
    await workflowRepo.findById(createWorkflowId(workflowIdOrName));
}

/**
 * The latest active run of a deleted workflow whose id or recorded name is
 * `workflowIdOrName`. A workflow whose file exists but fails to load is not
 * deleted: its runs are refused, naming the file. Run directories that cannot
 * be read are skipped, so a damaged record elsewhere does not turn a mistyped
 * name into a read error.
 */
async function latestRunOfDeletedWorkflow(
  deps: CancelTargetDeps,
  workflowIdOrName: string,
): Promise<WorkflowRun> {
  const defined = new Set<string>();
  for (const workflow of await deps.workflowRepo.findAll()) {
    defined.add(workflow.id);
  }
  const candidates = await findActiveRunsWithoutDefinition(deps, defined, {
    matching: workflowIdOrName,
    skipUnreadable: true,
  });
  const broken = candidates.length > 0 ? await deps.listBrokenWorkflows() : [];
  const deleted: WorkflowRun[] = [];
  let unloadable: UnloadableWorkflowRun | undefined;
  for (const { run, workflowId } of candidates) {
    const brokenDefinition = brokenDefinitionOf(run, workflowId, broken);
    if (brokenDefinition) unloadable ??= { run, broken: brokenDefinition };
    else deleted.push(run);
  }
  if (deleted.length > 0) return latestRun(deleted);
  if (unloadable) {
    throw new UserError(unloadableWorkflowMessage(unloadable));
  }
  throw new UserError(`Workflow not found: ${workflowIdOrName}`);
}

/** Why a run of a workflow whose file fails to load was left alone. */
export function unloadableWorkflowMessage(
  { run, broken }: UnloadableWorkflowRun,
): string {
  // A YAML error carries a multi-line excerpt; its first line says what failed.
  const error = broken.error.split("\n")[0].replace(/:$/, "");
  return `Workflow file ${broken.file} could not be loaded (${error}), so run ${run.id} was left as it is. ` +
    `Fix the file, or cancel the run by its id: swamp workflow cancel --run ${run.id}`;
}

/**
 * Finds the run a local cancel names. The run is looked up in the run store,
 * so one whose workflow file was deleted is still found; its `workflow` is
 * then undefined.
 *
 * With a run id, the run is found by that id alone. A workflow given with it
 * must be the run's own: its workflow id, the name the run recorded, or its
 * definition's current name.
 *
 * Without a run id, the workflow's latest active run is picked. A name or id
 * that resolves no definition falls back to the active runs of deleted
 * workflows that carry it, so a name reused by a newer workflow always means
 * the newer one.
 */
export async function resolveLocalCancelTarget(
  deps: CancelTargetDeps,
  input: { workflowIdOrName?: string; runId?: string },
): Promise<LocalCancelTarget> {
  const { workflowRepo, runRepo } = deps;
  const { workflowIdOrName, runId } = input;

  if (runId !== undefined) {
    const found = await runRepo.findGlobalById(createWorkflowRunId(runId));
    const workflow = found
      ? await workflowRepo.findById(found.workflowId) ?? undefined
      : undefined;
    const isOwnWorkflow = found !== null && (
      workflowIdOrName === undefined ||
      workflowIdOrName === found.workflowId ||
      workflowIdOrName === found.run.workflowName ||
      workflowIdOrName === workflow?.name
    );
    if (!found || !isOwnWorkflow) {
      if (
        workflowIdOrName !== undefined &&
        !(await findWorkflow(workflowRepo, workflowIdOrName))
      ) {
        throw new UserError(`Workflow not found: ${workflowIdOrName}`);
      }
      throw new UserError(`Workflow run not found: ${runId}`);
    }
    return { run: found.run, workflow };
  }

  if (workflowIdOrName === undefined) {
    throw new UserError("Provide a workflow name or ID, or a run ID");
  }
  const workflow = await findWorkflow(workflowRepo, workflowIdOrName);
  if (!workflow) {
    return {
      run: await latestRunOfDeletedWorkflow(deps, workflowIdOrName),
      workflow: undefined,
    };
  }
  const activeRuns = (await runRepo.findAllByWorkflowId(workflow.id)).filter(
    (r) => !TERMINAL_STATUSES.has(r.status),
  );
  if (activeRuns.length === 0) {
    throw new UserError(
      `No active runs found for workflow "${workflow.name}"`,
    );
  }
  return { run: latestRun(activeRuns), workflow };
}

/**
 * Sends the cancel of `runId` to serve and reports its answer: for --run
 * with --server, and in a serve-mode checkout for a run this checkout did
 * not start (swamp-club#4245, #4274).
 */
async function cancelOnServe(
  cliCtx: ReturnType<typeof createContext>,
  options: AnyOptions,
  server: string,
  runId: string,
): Promise<void> {
  const token = await resolveServerTokenFromOptions(
    server,
    options,
  );
  const cancelUrl = buildCancelUrl(server, runId);
  const request = buildServerCancelRequest(
    cancelUrl,
    token,
    options.reason as string | undefined,
  );
  const body = await sendServerCancel(
    server,
    runId,
    request,
    caCertsFor(server),
  );
  if (
    body.status !== "cancelled" &&
    body.status !== "cancellation_requested"
  ) {
    throw new UserError(
      (body.message as string | undefined) ??
        `Failed to cancel run ${runId}: ${body.status}`,
    );
  }
  // The reason the server applied; an older serve reports none.
  const recordedReason = typeof body.reason === "string"
    ? body.reason
    : undefined;
  if (options.reason && recordedReason === undefined) {
    cliCtx.logger
      .warn`The server did not confirm the reason; it may predate cancel reasons over HTTP`;
  }
  // What became of the nested runs the cancelled run waited on
  // (swamp-club#2736, #2867). An older serve reports none, or only the
  // ones left unfinished.
  const remoteNested: Partial<NestedCascadeResult> = {
    ...(Array.isArray(body.cancelledNestedRuns) &&
        body.cancelledNestedRuns.length > 0
      ? {
        cancelledNestedRuns: body
          .cancelledNestedRuns as CascadedNestedRunData[],
      }
      : {}),
    ...(Array.isArray(body.stopRequestedNestedRuns) &&
        body.stopRequestedNestedRuns.length > 0
      ? {
        stopRequestedNestedRuns: body
          .stopRequestedNestedRuns as CascadedNestedRunData[],
      }
      : {}),
    ...(Array.isArray(body.detachedNestedRuns) &&
        body.detachedNestedRuns.length > 0
      ? {
        detachedNestedRuns: body
          .detachedNestedRuns as DetachedNestedRunData[],
      }
      : {}),
  };
  if (cliCtx.outputMode === "json") {
    console.log(JSON.stringify({
      runId: body.executionId ?? runId,
      status: body.status,
      ...(recordedReason !== undefined ? { reason: recordedReason } : {}),
      ...remoteNested,
    }));
  } else {
    if (body.status === "cancelled") {
      cliCtx.logger.info`Cancelled run ${runId} on server`;
    } else {
      cliCtx.logger
        .warn`Cancellation requested for run ${runId} on server (run may still be active — check health endpoint to confirm)`;
    }
    if (recordedReason !== undefined) {
      cliCtx.logger.info`Reason: ${recordedReason}`;
    }
    renderNestedCascade(cliCtx, remoteNested, {
      server: options.server as string | undefined,
    });
  }
}

type CancelContext = ReturnType<typeof createContext>;

/** What a cancel did before it took the writer, on a datastore whose owner may hold it. */
export type PreStop =
  | {
    kind: "all";
    active: LocalCancelTarget[];
    unloadable: UnloadableWorkflowRun[];
    stopped: Set<number>;
  }
  | {
    kind: "one";
    run: WorkflowRun;
    workflow: Workflow | undefined;
    stopped: Set<number>;
  };

function reportNoActiveRuns(cliCtx: CancelContext): void {
  if (cliCtx.outputMode === "json") {
    console.log(
      JSON.stringify({
        cancelled: [],
        finished: [],
        deleted: [],
        notCancelled: [],
        skipped: [],
      }),
    );
  } else {
    cliCtx.logger.info("No active workflow runs found to cancel.");
  }
}

function refuseLocalCancel(run: WorkflowRun): void {
  if (TERMINAL_STATUSES.has(run.status)) {
    throw new UserError(
      `Run ${run.id} is already in a terminal state (status: ${run.status})`,
    );
  }
  if (isServeOwnedRun(run)) {
    throw new UserError(
      `Run ${run.id} belongs to a serve instance and cannot be cancelled locally. ` +
        `Use --server to cancel it: swamp workflow cancel --run ${run.id} --server <url>`,
    );
  }
}

/**
 * Finds the runs to cancel through a read-only open and stops their owners,
 * so a writer an owner held for its whole run is free for the settle.
 */
export async function stopOwnersBeforeWriter(
  cliCtx: CancelContext,
  input: {
    repoDir: string;
    all: boolean;
    workflowIdOrName?: string;
    runId?: string;
  },
  { killProcess }: Pick<CancelLocalRunDeps, "killProcess"> = {},
): Promise<PreStop> {
  const { repoDir, repoContext } = await requireInitializedRepoReadOnly({
    repoDir: input.repoDir,
    outputMode: cliCtx.outputMode,
  });
  const lookup: CancelTargetDeps = {
    workflowRepo: repoContext.workflowRepo,
    runRepo: repoContext.workflowRunRepo,
    listBrokenWorkflows: () => listBrokenWorkflows(workflowsDirFor(repoDir)),
  };
  if (input.all) {
    const { active, unloadable } = await findAllActiveRuns(lookup);
    const local = active.filter(({ run }) => !isServeOwnedRun(run));
    const stopped = await withRunTracker(repoDir, async (runTracker) => {
      const liveness = localOwnerLiveness();
      const stopping = local.filter(({ run }) =>
        waitsOnOwner(run, runTracker, liveness)
      ).length;
      if (stopping > 0 && cliCtx.outputMode !== "json") {
        cliCtx.logger
          .info`Stopping ${stopping} run(s); waiting up to ${STOP_GRACE_SECONDS}s for cleanup steps to finish (cancel again to stop immediately)`;
      }
      return await stopLocalRunOwners(local.map(({ run }) => run), {
        runTracker,
        liveness,
        killProcess,
      });
    });
    return { kind: "all", active, unloadable, stopped };
  }
  const { run, workflow } = await resolveLocalCancelTarget(lookup, {
    workflowIdOrName: input.workflowIdOrName,
    runId: input.runId,
  });
  refuseLocalCancel(run);
  const stopped = await withRunTracker(repoDir, async (runTracker) => {
    if (waitsOnOwner(run, runTracker) && cliCtx.outputMode !== "json") {
      cliCtx.logger
        .info`Stopping run ${run.id}; waiting up to ${STOP_GRACE_SECONDS}s for cleanup steps to finish (cancel again to stop immediately)`;
    }
    return await stopLocalRunOwners([run], { runTracker, killProcess });
  });
  return { kind: "one", run, workflow, stopped };
}

/**
 * The answer when the writer is still taken after the owners stopped: a
 * stopped owner saves its own outcome, so the record may already say so.
 */
function notSettledError(
  preStop: PreStop | undefined,
  holder: string,
): UserError {
  const busy = `${holder} is writing the v3 datastore`;
  if (preStop?.kind === "one") {
    const id = preStop.run.id;
    return new UserError(
      preStop.stopped.size > 0
        ? `Stopped the process running run ${id}, but could not mark it cancelled: ${busy}. ` +
          `See where the run ended with 'swamp workflow history get ${id}', or cancel it again once that process finishes.`
        : `Run ${id} was not cancelled: ${busy}. Cancel it again once that process finishes.`,
    );
  }
  return new UserError(
    preStop !== undefined && preStop.stopped.size > 0
      ? `Stopped ${preStop.stopped.size} process(es) running the active runs, but could not mark them cancelled: ${busy}. ` +
        `Run 'swamp workflow cancel --all' again once that process finishes.`
      : `No run was cancelled: ${busy}. Cancel again once that process finishes.`,
  );
}

export const CANCEL_SERVER_DESCRIPTION =
  "Run through a 'swamp serve' server (ws:// or http://) instead of locally; no local repo required (env: SWAMP_SERVE_URL or SWAMP_SERVER_URL; in a checkout whose datastore is format 3, only this flag or a profile runs it on serve, except that in team mode a run this checkout did not start is cancelled on serve without it; the env makes serve its datastore's upstream). For proxy/tunnel pass-through headers see SWAMP_SERVE_EXTRA_HEADERS.";

export const workflowCancelCommand = withRemoteOptions(
  new Command()
    .name("cancel")
    .description(
      "Cancel a running workflow run. In team mode, a run this checkout did not start is cancelled on serve, with or without --server",
    )
    .example(
      "Cancel latest running run",
      "swamp workflow cancel my-workflow",
    )
    .example(
      "Cancel a specific run",
      "swamp workflow cancel my-workflow --run <run-id>",
    )
    .example(
      "Cancel a run by its ID alone",
      "swamp workflow cancel --run <run-id>",
    )
    .example(
      "Cancel all running runs",
      "swamp workflow cancel --all",
    )
    .example(
      "Cancel with reason",
      "swamp workflow cancel my-workflow --reason 'No longer needed'",
    )
    .example(
      "Cancel via server",
      "swamp workflow cancel --run <run-id> --server ws://localhost:9090",
    )
    .arguments("[workflow_id_or_name:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--run <run_id:string>",
      "Target a specific run ID (required with --server). In team mode, a run this checkout did not start is cancelled on serve",
    )
    .option("--all", "Cancel all running workflow runs")
    .option("--reason <reason:string>", "Reason for cancellation"),
  { server: CANCEL_SERVER_DESCRIPTION },
).action(
  async function (
    options: AnyOptions,
    workflowIdOrName?: string,
  ) {
    const cliCtx = createContext(options as GlobalOptions, [
      "workflow",
      "cancel",
    ]);

    const server = resolveServeUrl(options.server as string | undefined) ??
      foreignRunServer(
        options.run as string | undefined,
        resolveRepoDir(options.repoDir),
      );
    if (server) {
      if (!options.run) {
        throw new UserError(
          "Remote cancel requires --run <run-id>. Use 'swamp workflow history search --server' to find run IDs.",
        );
      }
      if (options.all) {
        throw new UserError(
          "--all is not supported when cancelling on serve: pass --run alone",
        );
      }
      await cancelOnServe(cliCtx, options, server, options.run as string);
      return;
    }

    if (!options.all && !workflowIdOrName && !options.run) {
      throw new UserError(
        "Provide a workflow name or ID, a run with --run <run-id>, or use --all to cancel all running runs",
      );
    }

    const reason = options.reason ?? "Cancelled by user";
    const preStop = await ownerHoldsWriter(resolveRepoDir(options.repoDir))
      ? await stopOwnersBeforeWriter(cliCtx, {
        repoDir: resolveRepoDir(options.repoDir),
        all: options.all === true,
        workflowIdOrName,
        runId: options.run as string | undefined,
      })
      : undefined;
    if (
      preStop?.kind === "all" && preStop.active.length === 0 &&
      preStop.unloadable.length === 0
    ) {
      reportNoActiveRuns(cliCtx);
      return;
    }

    const { repoDir, repoContext, datastoreResolver, datastoreConfig } =
      await openCancelWriter(
        () =>
          requireInitializedRepoUnlocked({
            repoDir: resolveRepoDir(options.repoDir),
            outputMode: cliCtx.outputMode,
          }),
        (holder) => notSettledError(preStop, holder),
      );
    const runClaims = createWorkflowRunClaims(datastoreConfig);

    const workflowRepo = repoContext.workflowRepo;
    const runRepo = repoContext.workflowRunRepo;
    // The evaluated snapshots live where ExecutionService wrote them: the
    // datastore-resolved path, not the repo-dir default.
    const evaluatedWorkflowRepo = new YamlEvaluatedWorkflowRepository(
      repoDir,
      datastoreResolver.resolvePath(SWAMP_SUBDIRS.workflowsEvaluated),
    );
    const findEvaluatedWorkflow: EvaluatedWorkflowLookup = (runId) =>
      evaluatedWorkflowRepo.findByRunId(runId);
    const preStopped = preStop?.stopped;
    const lookup: CancelTargetDeps = {
      workflowRepo,
      runRepo,
      listBrokenWorkflows: () => listBrokenWorkflows(workflowsDirFor(repoDir)),
    };

    if (options.all) {
      const { active: activeRuns, unloadable } = preStop?.kind === "all"
        ? preStop
        : await findAllActiveRuns(lookup);
      if (activeRuns.length === 0 && unloadable.length === 0) {
        reportNoActiveRuns(cliCtx);
        return;
      }

      const localRuns = activeRuns.filter(({ run }) => !isServeOwnedRun(run));
      const serveRuns = activeRuns.filter(({ run }) => isServeOwnedRun(run));

      const serveMode = upstreamServeUrl() !== undefined;

      const {
        cancelled,
        finished,
        deleted,
        claimTimedOut,
        nested,
        foreign,
        ...settled
      } = await runCancelUnit(
        repoContext,
        repoDir,
        reason,
        () =>
          withRunTracker(
            repoDir,
            async (runTracker) => {
              const { own, foreign } = splitForeignRuns(
                localRuns,
                runTracker,
                serveMode,
              );
              const liveness = localOwnerLiveness();
              const stopping = own.filter(({ run }) =>
                waitsOnOwner(run, runTracker, liveness)
              ).length;
              if (stopping > 0 && cliCtx.outputMode !== "json") {
                cliCtx.logger
                  .info`Stopping ${stopping} run(s); waiting up to ${STOP_GRACE_SECONDS}s for cleanup steps to finish (cancel again to stop immediately)`;
              }
              const result = await cancelAllLocalRuns(own, reason, {
                runRepo,
                findEvaluatedWorkflow,
                runTracker,
                runClaims,
                outputRepo: repoContext.outputRepo,
                tryBehaviorLock: tryBehaviorLockOf(
                  datastoreConfig,
                  repoContext,
                ),
                preStopped,
              });
              // A nested run that was itself active is in the list and
              // already cancelled; the cascade reaches the suspended ones
              // the cancelled runs waited on (swamp-club#2867).
              const cascade = localNestedCascade({
                workflowRepo,
                runRepo,
                runClaims,
                findEvaluatedWorkflow,
                runTracker,
              });
              const nested = emptyNestedCascade();
              const cancelledIds = new Set(
                result.cancelled.map((entry) => entry.runId),
              );
              for (const { run } of own) {
                if (!cancelledIds.has(run.id)) continue;
                const ended = await runRepo
                  .findById(createWorkflowId(run.workflowId), run.id)
                  .catch(() => null);
                if (!ended) continue;
                mergeNestedCascade(nested, await cascade(ended));
              }
              return {
                ...result,
                nested: nestedCascadeFields(nested),
                foreign,
              };
            },
            repoContext,
          ),
        (result) => result.cancelled.map((entry) => entry.runId),
      );

      // Runs whose workflow file fails to load are left for the user to
      // decide: the file is not gone, so the workflow is not deleted.
      const notCancelled = [
        ...settled.notCancelled,
        ...unloadable.map((entry) => ({
          runId: entry.run.id as string,
          workflowName: entry.run.workflowName,
          status: entry.run.status as string,
          reason: unloadableWorkflowMessage(entry),
        })),
      ];

      const skippedFields = ({ run, workflow }: LocalCancelTarget) => ({
        runId: run.id,
        workflowName: workflowNameOf(run, workflow),
        status: run.status,
      });
      const serveSkipped = serveRuns.map(skippedFields);
      // Runs another member started, in a serve-mode checkout: their cancel
      // is serve's to decide (swamp-club#4274).
      const foreignSkipped = foreign.map(skippedFields);

      if (cliCtx.outputMode === "json") {
        console.log(JSON.stringify({
          cancelled,
          finished,
          deleted,
          notCancelled,
          skipped: [...serveSkipped, ...foreignSkipped],
          count: cancelled.length,
          reason,
          ...nested,
        }));
      } else {
        if (cancelled.length > 0) {
          cliCtx.logger
            .info`Cancelled ${cancelled.length} workflow run(s)`;
          for (const entry of cancelled) {
            cliCtx.logger
              .info`  ${entry.workflowName} (${entry.runId}): ${entry.previousStatus} -> cancelled`;
          }
        }
        renderNestedCascade(cliCtx, nested);
        if (finished.length > 0) {
          cliCtx.logger
            .warn`${finished.length} run(s) finished before the cancel took effect`;
          for (const entry of finished) {
            cliCtx.logger
              .warn`  ${entry.workflowName} (${entry.runId}): ${entry.previousStatus} -> ${entry.status}`;
          }
        }
        if (deleted.length > 0) {
          cliCtx.logger
            .warn`Skipped ${deleted.length} run(s) whose record no longer exists`;
          for (const entry of deleted) {
            cliCtx.logger
              .warn`  ${entry.workflowName} (${entry.runId})`;
          }
        }
        if (notCancelled.length > 0) {
          cliCtx.logger
            .warn`${notCancelled.length} run(s) were not cancelled`;
          for (const entry of notCancelled) {
            cliCtx.logger
              .warn`  ${entry.workflowName} (${entry.runId}): ${entry.status} - ${entry.reason}`;
          }
        }
        if (serveSkipped.length > 0) {
          cliCtx.logger
            .warn`Skipped ${serveSkipped.length} serve-owned run(s) — cancel these individually via --server --run <id>`;
          for (const entry of serveSkipped) {
            cliCtx.logger
              .warn`  ${entry.workflowName} (${entry.runId}): ${entry.status}`;
          }
        }
        if (foreignSkipped.length > 0) {
          cliCtx.logger
            .warn`Skipped ${foreignSkipped.length} run(s) this checkout did not start — cancel these individually via --run <id>, which sends the cancel to serve`;
          for (const entry of foreignSkipped) {
            cliCtx.logger
              .warn`  ${entry.workflowName} (${entry.runId}): ${entry.status}`;
          }
        }
        if (
          cancelled.length === 0 && finished.length === 0 &&
          deleted.length === 0 && notCancelled.length === 0 &&
          serveSkipped.length === 0 && foreignSkipped.length === 0
        ) {
          cliCtx.logger.info("No active workflow runs found to cancel.");
        }
      }
      // Every run was reported; a claim that timed out is still a temporary
      // failure to retry, as it is for a single cancel.
      if (claimTimedOut) {
        Deno.exitCode = LOCK_TIMEOUT_EXIT_CODE;
      }
      return;
    }

    // A pre-stopped run was checked before its owner may have saved it cancelled.
    const { run, workflow } = preStop?.kind === "one"
      ? preStop
      : await resolveLocalCancelTarget(lookup, {
        workflowIdOrName,
        runId: options.run as string | undefined,
      });
    const workflowName = workflowNameOf(run, workflow);

    if (preStop === undefined) {
      refuseLocalCancel(run);
      // In a serve-mode checkout a run this checkout did not start is
      // cancelled on serve, as `--run` does for it.
      const foreignServer = foreignRunServer(run.id, repoDir);
      if (foreignServer !== undefined) {
        await cancelOnServe(cliCtx, options, foreignServer, run.id);
        return;
      }
    }

    const previousStatus = run.status;
    const { finalRun, nested } = await runCancelUnit(
      repoContext,
      repoDir,
      reason,
      () =>
        withRunTracker(
          repoDir,
          async (runTracker) => {
            if (
              preStop === undefined && waitsOnOwner(run, runTracker) &&
              cliCtx.outputMode !== "json"
            ) {
              cliCtx.logger
                .info`Stopping run ${run.id}; waiting up to ${STOP_GRACE_SECONDS}s for cleanup steps to finish (cancel again to stop immediately)`;
            }
            const finalRun = await cancelLocalRun(run, workflow, reason, {
              runRepo,
              findEvaluatedWorkflow,
              runTracker,
              runClaims,
              outputRepo: repoContext.outputRepo,
              tryBehaviorLock: tryBehaviorLockOf(datastoreConfig, repoContext),
              preStopped,
            });
            // The suspended nested runs a cancelled run waited on are
            // cancelled with it; the rest are reported (swamp-club#2867).
            const nested: Partial<NestedCascadeResult> =
              finalRun?.status === "cancelled"
                ? nestedCascadeFields(
                  await localNestedCascade({
                    workflowRepo,
                    runRepo,
                    runClaims,
                    findEvaluatedWorkflow,
                    runTracker,
                  })(finalRun),
                )
                : {};
            return { finalRun, nested };
          },
          repoContext,
        ),
      ({ finalRun }) => finalRun?.status === "cancelled" ? [finalRun.id] : [],
    );
    if (!finalRun) {
      throw new UserError(`Workflow run no longer exists: ${run.id}`);
    }
    const status = finalRun.status;

    if (cliCtx.outputMode === "json") {
      console.log(JSON.stringify({
        runId: run.id,
        workflowName,
        previousStatus,
        status,
        ...(status === "cancelled" ? { reason } : {}),
        ...nested,
      }));
    } else {
      if (status === "cancelled") {
        cliCtx.logger
          .info`Cancelled run ${run.id} of workflow ${workflowName}`;
      } else {
        cliCtx.logger
          .warn`Run ${run.id} of workflow ${workflowName} finished as ${status} before the cancel took effect`;
      }
      cliCtx.logger
        .info`Status: ${previousStatus} -> ${status}`;
      if (options.reason && status === "cancelled") {
        cliCtx.logger.info`Reason: ${reason}`;
      }
      renderNestedCascade(cliCtx, nested);
    }
  },
);
