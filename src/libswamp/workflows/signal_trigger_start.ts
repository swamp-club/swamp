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
import type { SignalWaitStore } from "../../domain/workflows/signal_wait_store.ts";
import {
  claimSignalStart,
  currentSignalStart,
  endSignalStart,
  findSignalStart,
  type SignalStart,
} from "../../domain/workflows/signal_start_claim.ts";
import { findTakerOf } from "../../domain/workflows/early_signal.ts";
import type {
  PendingLapse,
  PendingSignal,
} from "../../domain/workflows/pending_signal.ts";
import {
  sameScopedWaitKey,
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
}

const logger = getSwampLogger(["workflow", "signal"]);

/**
 * the item is free once its run ends; a signal held for that run and never
 * taken then starts the item's next run, so no held signal is dropped
 */
export async function releaseSignalStart(
  deps: SignalTriggerStartDeps,
  start: SignalStart,
): Promise<void> {
  const ended = await endSignalStart(
    deps.store,
    start,
    deps.now?.() ?? new Date(),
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
  const workflow = await deps.findWorkflowById(ended.workflowId);
  const name = hold.authorizedFor ?? ended.workflowName;
  if (
    !workflow || workflow.name !== name ||
    workflow.signalTrigger?.key !== hold.key ||
    workflow.signalTrigger.scope === undefined !== (hold.scope === undefined)
  ) {
    logger.warn(
      "A signal held for an ended run of workflow {workflow} was dropped: the workflow no longer declares a signal trigger for key {key}.",
      { workflow: name, key: hold.key },
    );
    deps.onDropped?.(hold, name, "trigger_removed");
    await lapse(store, hold, now);
    return "dropped";
  }
  const mapped = await signalTriggerInputs(
    workflow,
    {
      key: hold.key,
      ...(hold.scope !== undefined ? { scope: hold.scope } : {}),
      payload: hold.payload,
    },
    new CelEvaluator(),
  );
  if (!mapped.valid) {
    logger.warn(
      "A signal held for an ended run of workflow {workflow} was dropped: its payload does not map onto the workflow's inputs.",
      { workflow: name },
    );
    deps.onDropped?.(hold, name, "invalid_payload");
    await lapse(store, hold, now);
    return "dropped";
  }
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
  }, now);
  // another release of this hold, or another signal's run, holds the item
  if (claim.kind !== "acquired") return "left";
  const result = await deps.startRun({
    workflow,
    start: claim.start,
    inputs: mapped.inputs,
    ...(hold.chain !== undefined ? { chain: hold.chain } : {}),
  });
  if (result.kind === "refused") {
    await endSignalStart(store, claim.start, now, { notStarted: true });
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
