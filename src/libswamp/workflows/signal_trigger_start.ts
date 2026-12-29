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

import type { Workflow } from "../../domain/workflows/workflow.ts";
import type { SignalChain } from "../../domain/workflows/signal_wait.ts";
import type { OrchestratorOwner } from "../../domain/models/worker/orchestrator_owner.ts";
import { MAX_CONSECUTIVE_AUTO_CONTINUATIONS } from "../../domain/workflows/auto_continuation.ts";
import type { SignalWaitStore } from "../../domain/workflows/signal_wait_store.ts";
import {
  markSignalStartLost,
  type SignalStartPayload,
} from "../../domain/workflows/signal_start_payload.ts";
import {
  claimSignalStart,
  currentSignalStart,
  endSignalStart,
  findSignalStart,
  findUnrecordedStarts,
  isOverForGood,
  lostRunIsOver,
  releaseUnrecordedSignalStart,
  sentBy,
  type SignalStart,
} from "../../domain/workflows/signal_start_claim.ts";
import {
  findSignalByIdempotencyKey,
  findTakerOf,
} from "../../domain/workflows/early_signal.ts";
import type {
  PendingLapse,
  PendingSignal,
} from "../../domain/workflows/pending_signal.ts";
import {
  sameScopedWaitKey,
  type ScopedWaitKey,
  scopedWaitKey,
} from "../../domain/workflows/wait_scope.ts";
import { signalTriggerInputs } from "../../domain/workflows/signal_trigger_inputs.ts";
import { CelEvaluator } from "../../infrastructure/cel/cel_evaluator.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";

/** what serve needs to start the run a signal claimed an item for */
export interface SignalRunStart {
  workflow: Workflow;
  /** the item's start record: the run's id, sender, receipt and chain */
  start: SignalStart;
  inputs: Record<string, unknown>;
  chain?: SignalChain;
}

export type SignalRunStartResult =
  | { readonly kind: "started" }
  | {
    readonly kind: "refused";
    readonly message: string;
    /** an operator's grant refused it: sending again cannot help */
    readonly denied?: true;
  };

/**
 * launches the run and answers once it is launched, not when it ends; the
 * item is released by whoever sees the run end
 */
export type SignalRunStarter = (
  request: SignalRunStart,
) => Promise<SignalRunStartResult>;

export interface SignalTriggerStartDeps {
  store: SignalWaitStore;
  findWorkflowById: (workflowId: string) => Promise<Workflow | null>;
  startRun: SignalRunStarter;
  now?: () => Date;
  /** told of a held signal dropped without starting a run, for the audit */
  onDropped?: (hold: PendingSignal, workflowName: string, why: string) => void;
  /** the serve claiming items; recorded so another can tell when it is gone */
  owner?: OrchestratorOwner;
  /** whether a lost run was recorded or cancelled since, so must not start */
  isSettled?: (start: SignalStart) => Promise<boolean>;
  /** told of a lost run started again, or given up on, for the audit */
  onRestarted?: (start: SignalStart) => void;
  onStartDropped?: (start: SignalStart, why: string) => void;
}

const logger = getSwampLogger(["workflow", "signal"]);

/**
 * the item is free once its run ends; a signal held for that run and never
 * taken then starts the item's next run, so no held signal is dropped
 */
export async function releaseSignalStart(
  deps: SignalTriggerStartDeps,
  start: SignalStart,
  options: { unrecorded?: boolean } = {},
): Promise<void> {
  const ended = await endSignalStart(
    deps.store,
    start,
    deps.now?.() ?? new Date(),
    options,
  );
  if (ended === "unreadable") {
    logger.warn(
      "The signal start record of run {runId} cannot be read, so its item was not released. The sweep tries again.",
      { runId: start.runId },
    );
    return;
  }
  await startHeldSignals(deps, start);
}

/**
 * a start whose run was never recorded counts as none; kept when its payload is
 * left for the sweep to restart it from. Without mayRemove the caller must be
 * the claimant: another serve has to look whether the start held the item
 */
export async function releaseUnrecordedStart(
  store: SignalWaitStore,
  start: SignalStart,
  now: Date,
  options: { restart: boolean; mayRemove?: () => Promise<boolean> },
): Promise<"kept" | "freed" | "unreadable"> {
  // before the item is freed, so stopping between the two loses no signal
  let kept = options.restart && await markSignalStartLost(store, start);
  const { mayRemove } = options;
  const ended = mayRemove
    ? await releaseUnrecordedSignalStart(store, start, now, {
      notStarted: true,
      mayRemove,
    })
    : await endSignalStart(store, start, now, { notStarted: true });
  if (ended === "unreadable") return "unreadable";
  // again now it is freed: the claimant may have been slow to keep it, and
  // looks at its claim only after it has
  kept ||= options.restart && await markSignalStartLost(store, start);
  if (kept) return "kept";
  await dropStartPayload(store, start);
  return "freed";
}

/** the sender's starts under this key whose lost runs wait to start again */
export async function findLostStarts(
  store: SignalWaitStore,
  item: { workflowId: string; key: string; scope?: string },
  sent: { idempotencyKey: string; submittedBy: string },
): Promise<SignalStart[]> {
  const lost: SignalStart[] = [];
  try {
    for (const start of await findUnrecordedStarts(store, item, sentBy(sent))) {
      if (await isWaitingToRestart(store, start)) lost.push(start);
    }
  } catch (error) {
    // restartLostStart looks for the signal sent again, so this is not needed
    logger.debug(
      "Could not look for the lost runs of a signal sent again: {error}",
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
  return lost;
}

/**
 * a signal accepted again replaces its lost runs, which the sweep would
 * otherwise start beside it; one the sweep has claimed since keeps its payload
 */
export async function dropLostStarts(
  store: SignalWaitStore,
  lost: readonly SignalStart[],
): Promise<void> {
  for (const start of lost) {
    try {
      if (!await isWaitingToRestart(store, start)) continue;
    } catch {
      continue;
    }
    await dropStartPayload(store, start);
  }
}

async function isWaitingToRestart(
  store: SignalWaitStore,
  start: SignalStart,
): Promise<boolean> {
  const kept = await store.findSignalStartPayload(start);
  return kept.kind === "found" && kept.record.lost === true &&
    kept.record.start.generation === start.generation;
}

/**
 * every signal of the item held for a run that no longer holds it and never
 * took the signal, each starting one run at most: the start it makes records
 * which held signal it came from
 */
export async function startHeldSignals(
  deps: SignalTriggerStartDeps,
  ended: Pick<SignalStart, "workflowId" | "workflowName" | "key" | "scope">,
): Promise<number> {
  return (await startHeldSignalsOf(deps, ended)).started;
}

/**
 * for an item with no start or end left to name its workflow: a signal can be
 * held for a run whose item is removed in the same moment
 */
export async function startHeldSignalsOfItem(
  deps: SignalTriggerStartDeps,
  at: ScopedWaitKey,
): Promise<number> {
  const slots = new Set(
    (await deps.store.listPendingAddresses(at)).map((address) => address.slot),
  );
  for (const slot of slots) {
    const head = await deps.store.highestPendingRecord({ ...at, slot });
    if (head.kind !== "found" || head.record.kind !== "pending") continue;
    const hold = head.record;
    if (hold.forRun === undefined) continue;
    const workflowName = hold.authorizedFor ??
      (await deps.findWorkflowById(at.workflowId))?.name;
    return await startHeldSignals(deps, {
      workflowId: at.workflowId,
      workflowName: workflowName ?? at.workflowId,
      key: at.key,
      ...(hold.scope !== undefined ? { scope: hold.scope } : {}),
    });
  }
  return 0;
}

/** as startHeldSignals, also counting the holds still waiting to start a run */
export async function startHeldSignalsOf(
  deps: SignalTriggerStartDeps,
  ended: Pick<SignalStart, "workflowId" | "workflowName" | "key" | "scope">,
): Promise<{ started: number; left: number }> {
  const { store } = deps;
  const at = scopedWaitKey(ended);
  const slots = new Set<number>();
  for (const address of await store.listPendingAddresses(at)) {
    if (sameScopedWaitKey(address, at)) slots.add(address.slot);
  }
  if (slots.size === 0) return { started: 0, left: 0 };
  // A start only ever moves forward, so a hold whose run is not the holder
  // was held for a run that has ended.
  const current = await currentSignalStart(store, ended);
  if (current.kind === "unreadable") return { started: 0, left: slots.size };
  const holder = current.kind === "held" ? current.start.runId : undefined;
  let started = 0;
  let left = 0;
  for (const slot of slots) {
    const head = await store.highestPendingRecord({ ...at, slot });
    if (head.kind !== "found" || head.record.kind !== "pending") continue;
    const hold = head.record;
    if (hold.forRun === undefined || hold.forRun === holder) continue;
    if (hold.scope !== ended.scope) continue;
    if (await findTakerOf(store, hold)) continue;
    const outcome = await startFromHold(deps, ended, hold, holder);
    if (outcome === "started") started++;
    if (outcome === "left") left++;
  }
  return { started, left };
}

type RunnableNow =
  | {
    readonly kind: "runnable";
    readonly workflow: Workflow;
    readonly inputs: Record<string, unknown>;
  }
  | {
    readonly kind: "trigger_removed" | "invalid_payload";
    readonly name: string;
  };

/**
 * a stored signal is checked again when it starts a run: its workflow can have
 * been renamed, edited or removed since the signal was authorized
 */
async function runnableNow(
  deps: Pick<SignalTriggerStartDeps, "findWorkflowById">,
  signal: {
    workflowId: string;
    workflowName: string;
    key: string;
    scope?: string;
    payload: Record<string, unknown>;
  },
): Promise<RunnableNow> {
  const workflow = await deps.findWorkflowById(signal.workflowId);
  const name = signal.workflowName;
  if (
    !workflow || workflow.name !== name ||
    workflow.signalTrigger?.key !== signal.key ||
    workflow.signalTrigger.scope === undefined !== (signal.scope === undefined)
  ) return { kind: "trigger_removed", name };
  const mapped = await signalTriggerInputs(
    workflow,
    {
      key: signal.key,
      ...(signal.scope !== undefined ? { scope: signal.scope } : {}),
      payload: signal.payload,
    },
    new CelEvaluator(),
  );
  return mapped.valid
    ? { kind: "runnable", workflow, inputs: mapped.inputs }
    : { kind: "invalid_payload", name };
}

/**
 * kept once the item is claimed, so a payload always belongs to a claim that
 * was won; without it a lost run only frees its item, so the run goes ahead
 */
async function keepStartPayload(
  store: Pick<SignalWaitStore, "saveSignalStartPayload">,
  start: SignalStart,
  payload: Record<string, unknown>,
): Promise<void> {
  // without an owner no serve can tell that the run was lost
  if (start.owner === undefined) return;
  try {
    await store.saveSignalStartPayload({ start, payload });
  } catch (error) {
    logger.warn(
      "The payload of run {runId}, which a signal starts, could not be kept: {error}. If this server stops before the run is recorded, the run is not started again.",
      {
        runId: start.runId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
}

/**
 * keeps the payload, then looks whether the claim still stands: a serve that
 * took over may have released it before there was a payload to restart from.
 * "restarting" when that serve has the run in hand, "gone" when nobody does
 */
export async function keepClaimedStart(
  store: SignalWaitStore,
  start: SignalStart,
  payload: Record<string, unknown>,
): Promise<"stands" | "restarting" | "gone"> {
  if (start.owner === undefined) return "stands";
  await keepStartPayload(store, start, payload);
  try {
    const current = await currentSignalStart(store, start);
    if (
      current.kind === "held" &&
      current.start.generation === start.generation
    ) return "stands";
    const kept = await store.findSignalStartPayload(start);
    if (kept.kind === "found" && kept.record.lost) return "restarting";
    // never its own claim, which counts again once a failed read passes
    const again = await findSignalStart(
      store,
      start,
      (other) =>
        other.runId === start.runId && other.generation !== start.generation,
    );
    return again === undefined ? "gone" : "restarting";
  } catch (error) {
    logger.warn(
      "Whether run {runId}, which a signal starts, still holds its item could not be read, so it is not started: {error}",
      {
        runId: start.runId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return "gone";
  }
}

/** a payload that cannot be removed is left for the sweep */
export async function dropStartPayload(
  store: Pick<SignalWaitStore, "removeSignalStartPayload">,
  start: Pick<SignalStart, "workflowId" | "runId">,
): Promise<void> {
  try {
    await store.removeSignalStartPayload(start);
  } catch (error) {
    logger.debug(
      "The kept payload of run {runId} could not be removed; the sweep removes it: {error}",
      {
        runId: start.runId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
}

/**
 * starts a run lost before it was recorded, under the run id its sender was
 * given; busy while another run holds the item, left when this server
 * cannot start it yet
 */
export async function restartLostStart(
  deps: SignalTriggerStartDeps,
  lost: SignalStartPayload,
): Promise<"restarted" | "dropped" | "busy" | "left"> {
  const { store, owner } = deps;
  const { start } = lost;
  // two serves claim under one run id, and only their owners tell them apart
  if (owner === undefined) return "left";
  const now = deps.now?.() ?? new Date();
  // the holder may be this run, started again by another serve that still needs
  // the payload
  const current = await currentSignalStart(store, start);
  if (current.kind === "held") return "busy";
  if (current.kind === "unreadable") return "left";
  const { idempotencyKey, submittedBy } = start;
  const sent = idempotencyKey !== undefined
    ? { idempotencyKey, submittedBy }
    : undefined;
  const again = sent && sentBy(sent);
  // the payload is only removed on what stays true, so a serve that stalls
  // before it removes one never takes it from a run started again meanwhile
  const settled = async (
    claimed?: SignalStart,
  ): Promise<"over" | "live" | "no"> => {
    const started = await lostRunIsOver(
      store,
      start,
      (other) => other.receiptId === start.receiptId || again?.(other) === true,
      claimed,
    );
    if (started === "over") return started;
    const over = (sent !== undefined &&
      await findSignalByIdempotencyKey(
          store,
          scopedWaitKey(start),
          sent,
          now,
        ) !== undefined) ||
      await deps.isSettled?.(start) === true;
    return over ? "over" : started;
  };
  const before = await settled();
  if (before === "live") return "busy";
  if (before === "over") {
    await store.removeSignalStartPayload(start);
    return "dropped";
  }
  const restarts = (start.restarts ?? 0) + 1;
  const checked: RunnableNow | { readonly kind: "restart_limit" } =
    restarts > MAX_CONSECUTIVE_AUTO_CONTINUATIONS
      ? { kind: "restart_limit" }
      : await runnableNow(deps, {
        workflowId: start.workflowId,
        workflowName: start.workflowName,
        key: start.key,
        ...(start.scope !== undefined ? { scope: start.scope } : {}),
        payload: lost.payload,
      });
  const claim = await claimSignalStart(store, {
    workflowId: start.workflowId,
    workflowName: start.workflowName,
    key: start.key,
    ...(start.scope !== undefined ? { scope: start.scope } : {}),
    runId: start.runId,
    receiptId: start.receiptId,
    receivedAt: start.receivedAt,
    submittedBy,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(start.chain !== undefined ? { chain: start.chain } : {}),
    ...(start.fromHold !== undefined ? { fromHold: start.fromHold } : {}),
    owner,
    restarts,
  }, now);
  if (claim.kind === "held") return "busy";
  if (claim.kind !== "acquired") return "left";
  // asked again now the item is held: another serve can have started the run
  // and seen it end since the first look
  let after: "over" | "live" | "no" = "over";
  try {
    after = await settled(claim.start);
  } finally {
    if (after !== "no") {
      await endSignalStart(store, claim.start, now, { notStarted: true });
    }
  }
  if (after === "live") return "busy";
  if (after === "over") {
    await store.removeSignalStartPayload(start);
    return "dropped";
  }
  // given up on under its own claim, so no other serve starts it meanwhile
  const drop = async (why: string): Promise<"dropped" | "busy"> => {
    await endSignalStart(store, claim.start, now, {
      notStarted: true,
      givenUp: true,
    });
    if (!await isOverForGood(store, claim.start)) return "busy";
    logger.warn(
      "Run {runId} of workflow {workflow}, which a signal started, was lost before it was recorded and is not started again: {reason}",
      { runId: start.runId, workflow: start.workflowName, reason: why },
    );
    deps.onStartDropped?.(start, why);
    await store.removeSignalStartPayload(start);
    return "dropped";
  };
  if (checked.kind !== "runnable") return await drop(checked.kind);
  // the payload stays as it is, marked lost, until the run is saved
  const result = await deps.startRun({
    workflow: checked.workflow,
    start: claim.start,
    inputs: checked.inputs,
    ...(start.chain !== undefined ? { chain: start.chain } : {}),
  });
  if (result.kind === "refused") {
    if (result.denied) return await drop("start_denied");
    // no run was launched, so this try does not count towards the limit
    await endSignalStart(store, claim.start, now, { notStarted: true });
    return "left";
  }
  logger.info(
    "Started run {runId} of workflow {workflow} again: a signal started it, and it was lost before it was recorded",
    { runId: start.runId, workflow: start.workflowName },
  );
  deps.onRestarted?.(claim.start);
  return "restarted";
}

async function startFromHold(
  deps: SignalTriggerStartDeps,
  ended: Pick<SignalStart, "workflowId" | "workflowName" | "key" | "scope">,
  hold: PendingSignal,
  holder: string | undefined,
): Promise<"started" | "dropped" | "left"> {
  const { store } = deps;
  const now = deps.now?.() ?? new Date();
  const already = await findSignalStart(
    store,
    hold,
    (start) => start.fromHold === hold.receiptId,
  );
  if (already) {
    // While its start holds the item, the release that made it may still be
    // refused and need the hold again: only that release lapses it.
    if (already.runId === holder) return "left";
    await lapse(store, hold, now);
    return "dropped";
  }
  const checked = await runnableNow(deps, {
    workflowId: ended.workflowId,
    workflowName: hold.authorizedFor ?? ended.workflowName,
    key: hold.key,
    ...(hold.scope !== undefined ? { scope: hold.scope } : {}),
    payload: hold.payload,
  });
  if (checked.kind !== "runnable") {
    if (checked.kind === "trigger_removed") {
      logger.warn(
        "A signal held for an ended run of workflow {workflow} was dropped: the workflow no longer declares a signal trigger for key {key}.",
        { workflow: checked.name, key: hold.key },
      );
    } else {
      logger.warn(
        "A signal held for an ended run of workflow {workflow} was dropped: its payload does not map onto the workflow's inputs.",
        { workflow: checked.name },
      );
    }
    deps.onDropped?.(hold, checked.name, checked.kind);
    await lapse(store, hold, now);
    return "dropped";
  }
  const { workflow, inputs } = checked;
  const claim = await claimSignalStart(store, {
    workflowId: workflow.id,
    workflowName: workflow.name,
    key: hold.key,
    ...(hold.scope !== undefined ? { scope: hold.scope } : {}),
    runId: crypto.randomUUID(),
    receiptId: hold.receiptId,
    receivedAt: hold.receivedAt,
    submittedBy: hold.submittedBy,
    ...(hold.idempotencyKey !== undefined
      ? { idempotencyKey: hold.idempotencyKey }
      : {}),
    ...(hold.chain !== undefined ? { chain: hold.chain } : {}),
    fromHold: hold.receiptId,
    ...(deps.owner !== undefined ? { owner: deps.owner } : {}),
  }, now);
  // another release of this hold, or another signal's run, holds the item
  if (claim.kind !== "acquired") return "left";
  const claimed = await keepClaimedStart(store, claim.start, hold.payload);
  if (claimed === "gone") {
    await endSignalStart(store, claim.start, now, { notStarted: true });
    await dropStartPayload(store, claim.start);
    return "left";
  }
  if (claimed === "restarting") {
    await lapse(store, hold, now);
    return "started";
  }
  const result = await deps.startRun({
    workflow,
    start: claim.start,
    inputs,
    ...(hold.chain !== undefined ? { chain: hold.chain } : {}),
  });
  if (result.kind === "refused") {
    await endSignalStart(store, claim.start, now, { notStarted: true });
    await dropStartPayload(store, claim.start);
    if (result.denied) {
      logger.warn(
        "A signal held for an ended run of workflow {workflow} was dropped: {reason}",
        { workflow: workflow.name, reason: result.message },
      );
      deps.onDropped?.(hold, workflow.name, "start_denied");
      await lapse(store, hold, now);
      return "dropped";
    }
    logger.warn(
      "A signal held for an ended run of workflow {workflow} did not start the next run: {reason}. The sweep tries again.",
      { workflow: workflow.name, reason: result.message },
    );
    return "left";
  }
  await lapse(store, hold, now);
  return "started";
}

/** superseded at the next number, so no wait takes it and nothing restarts it */
async function lapse(
  store: SignalWaitStore,
  hold: PendingSignal,
  now: Date,
): Promise<void> {
  const record: PendingLapse = {
    kind: "lapse",
    workflowId: hold.workflowId,
    key: hold.key,
    ...(hold.scope !== undefined ? { scope: hold.scope } : {}),
    slot: hold.slot,
    number: hold.number + 1,
    recordedAt: now.toISOString(),
  };
  await store.createPendingRecord(record);
}
