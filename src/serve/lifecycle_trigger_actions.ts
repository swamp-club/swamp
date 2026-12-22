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

import type { z } from "zod";
import { LIFECYCLE_TRIGGER_PRINCIPAL } from "../domain/access/service_principal.ts";
import type { Definition } from "../domain/definitions/definition.ts";
import { vaultlessRefusingEvaluate } from "../domain/expressions/expression_evaluation_service.ts";
import type { LifecycleSignal } from "../domain/models/lifecycle.ts";
import { evaluateSignal } from "../domain/models/lifecycle_signal.ts";
import { triggerEventId } from "../domain/models/lifecycle_trigger_firing.ts";
import { withoutSensitiveArguments } from "../domain/models/sensitive_field_extractor.ts";
import type {
  SignalSender,
  SignalSendOutcome,
} from "../domain/models/signal_sender.ts";
import type { TimerBehavior } from "./lifecycle_timer_index.ts";
import type { TimerFireOutcome } from "./lifecycle_timer_service.ts";
import { triggerSignalKey } from "./lifecycle_trigger_claims.ts";
import type {
  TriggerAuthorizationDecision,
  TriggerFireOutcome,
  TriggerFiring,
} from "./lifecycle_trigger_service.ts";
import type { SignalFleetGuard } from "./signal_fleet_guard.ts";
import type { BehaviorRunAuthorization } from "./trigger_authorizer.ts";

/** refusals that stored nothing and may pass: a fault, a cap, a busy item, an old instance */
const PASSING_REFUSALS: ReadonlySet<string> = new Set([
  "failed",
  "busy",
  "already_pending",
  "instance_outdated",
  "instance_check_failed",
]);

/** a signal is let through: its delivery checks `signal` on the workflow */
export async function authorizeTriggerFiring(
  firing: TriggerFiring,
  authorizeRun: (
    behaviorId: string,
    method: string,
  ) => Promise<BehaviorRunAuthorization>,
): Promise<TriggerAuthorizationDecision> {
  if (firing.trigger.run === undefined) return { allowed: true };
  return await authorizeRun(firing.behavior.id, firing.trigger.run);
}

export interface TriggerActionDeps {
  run(
    firing: TriggerFiring,
    method: string,
    signal: AbortSignal,
  ): Promise<TimerFireOutcome>;
  /** read as it fires, since the watched definition is only as new as the last rebuild */
  currentDefinition(behavior: TimerBehavior): Promise<Definition | null>;
  /** undefined when the type is not loaded, so its sensitive arguments are unknown */
  behaviorType(
    type: string,
  ): Promise<{ globalArguments?: z.ZodTypeAny } | undefined>;
  /** absent, every signal is refused */
  sender?: SignalSender;
  /** asked before each send; absent, no signal is held */
  fleetGuard?: SignalFleetGuard;
}

export async function fireTrigger(
  firing: TriggerFiring,
  signal: AbortSignal,
  deps: TriggerActionDeps,
): Promise<TriggerFireOutcome> {
  if (firing.trigger.signal === undefined) {
    return await deps.run(firing, firing.trigger.run, signal);
  }
  if (signal.aborted) return { kind: "retry", error: "serve is stopping" };
  try {
    return await sendSignal(firing, firing.trigger.signal, signal, deps);
  } catch (error) {
    // it may have been delivered; the same key then answers duplicate
    return {
      kind: "unsent",
      workflow: firing.trigger.signal.workflow,
      key: firing.trigger.signal.key,
      result: {
        outcome: "refused",
        code: "failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function sendSignal(
  firing: TriggerFiring,
  action: LifecycleSignal,
  signal: AbortSignal,
  deps: TriggerActionDeps,
): Promise<TriggerFireOutcome> {
  const { behavior } = firing;
  const signalled = (
    result: SignalSendOutcome,
    scope?: string,
  ): TriggerFireOutcome => ({
    kind: result.outcome === "refused" && PASSING_REFUSALS.has(result.code)
      ? "unsent"
      : "signalled",
    workflow: action.workflow,
    key: action.key,
    ...(scope === undefined ? {} : { scope }),
    result,
  });
  const refused = (code: string, message: string, scope?: string) =>
    signalled({ outcome: "refused", code, message }, scope);

  if (deps.sender === undefined) {
    return refused("unsupported", "This server does not send signals.");
  }
  const definition = await deps.currentDefinition(behavior);
  if (definition === null) {
    return refused("behavior_missing", "The behavior no longer exists.");
  }
  const type = await deps.behaviorType(behavior.type);
  if (type === undefined) {
    return refused("type_missing", "The behavior's type is not loaded.");
  }
  const evaluated = await evaluateSignal(action, {
    self: {
      id: definition.id,
      name: definition.name,
      version: definition.version,
      tags: { ...definition.tags },
      globalArguments: withoutSensitiveArguments(
        type.globalArguments,
        definition.globalArguments,
      ),
    },
    lifecycle: firing.lifecycle,
  }, vaultlessRefusingEvaluate());
  if (evaluated.kind === "failed") {
    return refused(evaluated.code, evaluated.message);
  }
  const { scope, payload } = evaluated;
  const hold = await deps.fleetGuard?.();
  if (hold !== undefined) {
    return refused(hold.code, hold.message, scope);
  }
  const result = await deps.sender.send({
    workflow: action.workflow,
    key: action.key,
    ...(scope === undefined ? {} : { scope }),
    payload,
    idempotencyKey: triggerSignalKey(
      behavior.id,
      triggerEventId(firing.trigger, firing.signalPosition),
      firing.event,
    ),
    sender: LIFECYCLE_TRIGGER_PRINCIPAL,
    chain: { id: firing.chainId, depth: firing.depth },
  }, signal);
  // a cancelled send stored nothing, so the next leader may fire it
  if (result.outcome === "refused" && result.code === "aborted") {
    return { kind: "retry", error: result.message };
  }
  return signalled(result, scope);
}
