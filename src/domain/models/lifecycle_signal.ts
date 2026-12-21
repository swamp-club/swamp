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

import { valueHoldsDelimiter } from "../expressions/expression_parser.ts";
import { matchSingleExpression } from "../expressions/expression_scanner.ts";
import { parsesAsCel } from "../expressions/cel_grammar.ts";
import {
  expressionRoots,
  selfDataReads,
} from "../expressions/swamp_namespaces.ts";
import {
  isWaitKey,
  RESERVED_PAYLOAD_KEYS,
  SIGNAL_PAYLOAD_MAX_DEPTH,
} from "../signal_form.ts";
import type { LifecycleSignal } from "./lifecycle.ts";
import type {
  LifecycleExpressionRoot,
  RequiresEvaluate,
  RequiresInputs,
} from "./lifecycle_requires.ts";

/** the roots a signal's scope and payload may read; self has no data here */
const SIGNAL_ROOTS: ReadonlySet<string> = new Set(["self", "lifecycle"]);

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
    const span = matchSingleExpression(signal.scope.trim(), { exact: true });
    const problem = span
      ? expressionProblem(span.inner.trim())
      : "must be one ${{ }} expression";
    if (problem !== undefined) {
      issues.push({
        code: "trigger_signal_scope_invalid",
        message: `scope ${problem}.`,
      });
    }
  }
  const problem = payloadProblem(signal.payload ?? {}, "payload", 0);
  if (problem !== undefined) {
    issues.push({
      code: "trigger_signal_payload_invalid",
      message: `${problem}.`,
    });
  }
  return issues;
}

function expressionProblem(cel: string): string | undefined {
  const data = selfDataReads(cel);
  if (data === undefined || !parsesAsCel(cel)) {
    return "holds an expression that does not parse";
  }
  const outside = rootsOutside(cel);
  if (outside.length > 0) {
    return `may read only self and lifecycle, not ${outside.join(", ")}`;
  }
  return data.opaque || data.names.size > 0
    ? "may not read self.data"
    : undefined;
}

// the depth bound also ends a payload that holds itself
function payloadProblem(
  value: unknown,
  path: string,
  depth: number,
): string | undefined {
  if (
    depth > SIGNAL_PAYLOAD_MAX_DEPTH && value !== null &&
    typeof value === "object"
  ) {
    return `payload nests deeper than ${SIGNAL_PAYLOAD_MAX_DEPTH} levels`;
  }
  if (typeof value === "string") {
    const span = matchSingleExpression(value.trim(), { exact: true });
    const problem = span
      ? expressionProblem(span.inner.trim())
      : valueHoldsDelimiter(value)
      ? "must be a literal or one ${{ }} expression, not text around one"
      : undefined;
    return problem === undefined ? undefined : `${path} ${problem}`;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const problem = payloadProblem(value[i], `${path}[${i}]`, depth + 1);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (valueHoldsDelimiter(key)) {
        return `${path} has a key that holds an expression`;
      }
      if (RESERVED_PAYLOAD_KEYS.includes(key)) {
        return `${path} uses the reserved key "${key}"`;
      }
      const problem = payloadProblem(item, `${path}.${key}`, depth + 1);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  return value === null || typeof value === "boolean" || Number.isFinite(value)
    ? undefined
    : `${path} must be plain JSON data`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function rootsOutside(cel: string): string[] {
  return [...(expressionRoots(cel) ?? ["(unparsed)"])]
    .filter((root) => !SIGNAL_ROOTS.has(root)).sort();
}

export interface SignalInputs {
  /** the behavior's current definition */
  self: RequiresInputs["self"];
  /** the record version that fired, or the current record for a schedule */
  lifecycle: LifecycleExpressionRoot;
}

export type SignalEvaluation =
  | {
    kind: "ready";
    scope?: string;
    payload: Record<string, unknown>;
  }
  | {
    kind: "failed";
    code: "scope_failed" | "payload_failed";
    message: string;
  };

/** nothing is sent unless every expression gave a value */
export async function evaluateSignal(
  signal: LifecycleSignal,
  inputs: SignalInputs,
  evaluate: RequiresEvaluate,
): Promise<SignalEvaluation> {
  const context = { self: inputs.self, lifecycle: inputs.lifecycle };

  const resolve = async (value: unknown): Promise<unknown> => {
    if (typeof value === "string") {
      const span = matchSingleExpression(value.trim(), { exact: true });
      return span ? await run(span.inner.trim()) : value;
    }
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) items.push(await resolve(item));
      return items;
    }
    if (value !== null && typeof value === "object") {
      const entries: Array<[string, unknown]> = [];
      for (const [key, item] of Object.entries(value)) {
        entries.push([key, await resolve(item)]);
      }
      return Object.fromEntries(entries);
    }
    return value;
  };

  const run = async (cel: string): Promise<unknown> => {
    const outside = rootsOutside(cel);
    if (outside.length > 0) {
      throw new Error(
        `${cel} may read only self and lifecycle, not ${outside.join(", ")}`,
      );
    }
    try {
      return await evaluate(cel, context);
    } catch (error) {
      // the evaluator's later lines draw a caret under the expression
      const reason = (error instanceof Error ? error.message : String(error))
        .split("\n")[0];
      throw new Error(
        `${cel} could not be evaluated: ${reason}`,
      );
    }
  };

  let scope: string | undefined;
  if (signal.scope !== undefined) {
    let value: unknown;
    try {
      value = await resolve(signal.scope);
    } catch (error) {
      return failed("scope_failed", "scope", error);
    }
    if (
      typeof value !== "string" || value.trim() === "" ||
      valueHoldsDelimiter(value)
    ) {
      return {
        kind: "failed",
        code: "scope_failed",
        message:
          "The signal's scope must be one ${{ }} expression or a literal that gives a non-empty string, with no expression left in it.",
      };
    }
    scope = value;
  }

  let payload: Record<string, unknown>;
  try {
    payload = await resolve(signal.payload ?? {}) as Record<string, unknown>;
    // a bigint throws here; an infinity or NaN would be delivered as null
    JSON.stringify(payload, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new Error("a number is not finite");
      }
      return value;
    });
  } catch (error) {
    return failed("payload_failed", "payload", error);
  }
  // text mixed with an expression, or an argument that is itself one
  if (valueHoldsDelimiter(payload)) {
    return {
      kind: "failed",
      code: "payload_failed",
      message:
        "The signal's payload still holds an expression: each value must be a literal or one ${{ }} expression that gives plain data.",
    };
  }
  return {
    kind: "ready",
    ...(scope === undefined ? {} : { scope }),
    payload,
  };
}

function failed(
  code: "scope_failed" | "payload_failed",
  field: string,
  error: unknown,
): SignalEvaluation {
  return {
    kind: "failed",
    code,
    message: `The signal's ${field} failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  };
}
