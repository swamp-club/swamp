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

import type { CelExpressionEvaluator } from "../expressions/cel_runtime.ts";
import { buildEnvContext } from "../expressions/model_resolver.ts";
import type { InputValidationError } from "../inputs/input_validation_service.ts";
import { checkRunInputs } from "./run_input_check.ts";
import { TriggerInputResolver } from "./trigger_input_resolver.ts";
import type { Workflow } from "./workflow.ts";

/** what `${{ signal.* }}` reads in trigger.signal.inputs */
export interface SignalTriggerContext {
  readonly key: string;
  readonly scope?: string;
  readonly payload: Record<string, unknown>;
}

export type SignalTriggerInputs =
  | { readonly valid: true; readonly inputs: Record<string, unknown> }
  | { readonly valid: false; readonly errors: InputValidationError[] };

/**
 * the inputs a signal would start a run with, checked as the run will check
 * them; the payload is the sender's, so a mapping that cannot read it is an
 * invalid payload, not a failure of the workflow
 */
export async function signalTriggerInputs(
  workflow: Workflow,
  signal: SignalTriggerContext,
  celEvaluator: CelExpressionEvaluator,
): Promise<SignalTriggerInputs> {
  const trigger = workflow.signalTrigger;
  if (!trigger) {
    throw new Error(`Workflow ${workflow.name} declares no signal trigger`);
  }
  let mapped: Record<string, unknown> = {};
  if (trigger.inputs) {
    try {
      mapped = await new TriggerInputResolver(celEvaluator).resolve(
        trigger.inputs,
        {
          model: {},
          env: buildEnvContext(),
          signal: {
            key: signal.key,
            ...(signal.scope !== undefined ? { scope: signal.scope } : {}),
            payload: signal.payload,
          },
        },
      );
    } catch {
      // CEL's own message quotes the workflow's mapping, which a sender who
      // may not read the workflow must not see
      return {
        valid: false,
        errors: [{
          path: "payload",
          message:
            "the payload lacks a field, or has one of the wrong type, that the workflow's signal trigger maps onto its inputs",
        }],
      };
    }
  }
  const inputs: Record<string, unknown> = { ...mapped };
  if (trigger.scope !== undefined && signal.scope !== undefined) {
    Object.defineProperty(inputs, trigger.scope, {
      value: signal.scope,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (!workflow.inputs) return { valid: true, inputs };
  return checkRunInputs(inputs, workflow.inputs);
}
