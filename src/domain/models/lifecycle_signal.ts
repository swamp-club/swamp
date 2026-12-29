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

import { isWaitKey } from "../signal_form.ts";
import {
  evaluateSignalTemplate,
  payloadTemplateProblem,
  scopeTemplateProblem,
  type SignalTemplateEvaluation,
  type TemplateRoots,
} from "../signal_template.ts";
import type { LifecycleSignal } from "./lifecycle.ts";
import type {
  LifecycleExpressionRoot,
  RequiresEvaluate,
  RequiresInputs,
} from "./lifecycle_requires.ts";

/** the roots a signal's scope and payload may read; self has no data here */
const SIGNAL_ROOTS: TemplateRoots = ["self", "lifecycle"];

export type SignalIssueCode =
  | "trigger_signal_key_invalid"
  | "trigger_signal_scope_invalid"
  | "trigger_signal_payload_invalid";

export interface SignalIssue {
  code: SignalIssueCode;
  message: string;
}

/** checked when the lifecycle loads; evaluateSignal checks the values again as it fires */
export function signalIssues(signal: LifecycleSignal): SignalIssue[] {
  const issues: SignalIssue[] = [];
  if (!isWaitKey(signal.key)) {
    issues.push({
      code: "trigger_signal_key_invalid",
      message:
        `key "${signal.key}" must be 1 to 64 lowercase letters, digits, hyphens or underscores, starting with a letter or digit, and not a reserved device name.`,
    });
  }
  if (signal.scope !== undefined) {
    const problem = scopeTemplateProblem(signal.scope, SIGNAL_ROOTS);
    if (problem !== undefined) {
      issues.push({
        code: "trigger_signal_scope_invalid",
        message: `scope ${problem}.`,
      });
    }
  }
  const problem = payloadTemplateProblem(signal.payload ?? {}, SIGNAL_ROOTS);
  if (problem !== undefined) {
    issues.push({
      code: "trigger_signal_payload_invalid",
      message: `${problem}.`,
    });
  }
  return issues;
}

export interface SignalInputs {
  /** the behavior's current definition */
  self: RequiresInputs["self"];
  /** the record version that fired, or the current record for a schedule */
  lifecycle: LifecycleExpressionRoot;
}

export type SignalEvaluation = SignalTemplateEvaluation;

/** nothing is sent unless every expression gave a value */
export function evaluateSignal(
  signal: LifecycleSignal,
  inputs: SignalInputs,
  evaluate: RequiresEvaluate,
): Promise<SignalEvaluation> {
  return evaluateSignalTemplate(
    { scope: signal.scope, payload: signal.payload },
    { self: inputs.self, lifecycle: inputs.lifecycle },
    evaluate,
  );
}
