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

import { valueHoldsDelimiter } from "./expressions/expression_parser.ts";
import { matchSingleExpression } from "./expressions/expression_scanner.ts";
import { parsesAsCel } from "./expressions/cel_grammar.ts";
import {
  expressionRoots,
  selfDataReads,
} from "./expressions/swamp_namespaces.ts";
import {
  RESERVED_PAYLOAD_KEYS,
  SIGNAL_PAYLOAD_MAX_DEPTH,
} from "./signal_form.ts";

/** the parts of a signal that may be computed when it is sent */
export interface SignalTemplate {
  readonly scope?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/** CEL's own names for types, which a check of a value's type compares with and which read nothing */
const CEL_TYPE_NAMES: ReadonlySet<string> = new Set([
  "bool",
  "bytes",
  "double",
  "int",
  "list",
  "map",
  "null_type",
  "string",
  "type",
  "uint",
]);

/** the names a template's expressions may start from, in the order messages give them */
export type TemplateRoots = readonly string[];

export type TemplateEvaluate = (
  cel: string,
  context: Record<string, unknown>,
) => Promise<unknown>;

export type SignalTemplateEvaluation =
  | {
    kind: "ready";
    scope?: string;
    payload: Record<string, unknown>;
  }
  | {
    kind: "failed";
    code: "scope_failed" | "payload_failed";
    message: string;
    /** set when evaluating it threw: message then carries the evaluator's own text */
    expression?: string;
  };

class ExpressionFailedError extends Error {
  constructor(readonly expression: string, reason: string) {
    super(`${expression} could not be evaluated: ${reason}`);
  }
}

/** the expression of a text that is one and nothing else */
export function soleExpression(text: string): string | undefined {
  return matchSingleExpression(text.trim(), { exact: true })?.inner.trim();
}

export function scopeTemplateProblem(
  scope: string,
  roots: TemplateRoots,
): string | undefined {
  const cel = soleExpression(scope);
  return cel === undefined
    ? "must be one ${{ }} expression"
    : expressionProblem(cel, roots);
}

export function payloadTemplateProblem(
  payload: unknown,
  roots: TemplateRoots,
): string | undefined {
  return payloadProblem(payload, "payload", 1, roots);
}

export function expressionProblem(
  cel: string,
  roots: TemplateRoots,
): string | undefined {
  const data = selfDataReads(cel);
  if (data === undefined || !parsesAsCel(cel)) {
    return "holds an expression that does not parse";
  }
  const outside = rootsOutside(cel, roots);
  if (outside.length > 0) {
    return `may read only ${roots.join(" and ")}, not ${outside.join(", ")}`;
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
  roots: TemplateRoots,
): string | undefined {
  if (
    depth > SIGNAL_PAYLOAD_MAX_DEPTH && value !== null &&
    typeof value === "object"
  ) {
    return `payload nests deeper than ${SIGNAL_PAYLOAD_MAX_DEPTH} levels`;
  }
  if (typeof value === "string") {
    const cel = soleExpression(value);
    const problem = cel !== undefined
      ? expressionProblem(cel, roots)
      : valueHoldsDelimiter(value)
      ? "must be a literal or one ${{ }} expression, not text around one"
      : undefined;
    return problem === undefined ? undefined : `${path} ${problem}`;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const problem = payloadProblem(
        value[i],
        `${path}[${i}]`,
        depth + 1,
        roots,
      );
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
      const problem = payloadProblem(item, `${path}.${key}`, depth + 1, roots);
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

function rootsOutside(cel: string, roots: TemplateRoots): string[] {
  return [...(expressionRoots(cel) ?? ["(unparsed)"])]
    .filter((root) => !roots.includes(root) && !CEL_TYPE_NAMES.has(root))
    .sort();
}

/** the context's keys are the roots; a failure names the expression at fault */
export async function evaluateTemplateExpression(
  cel: string,
  context: Record<string, unknown>,
  evaluate: TemplateEvaluate,
): Promise<unknown> {
  const roots = Object.keys(context);
  const outside = rootsOutside(cel, roots);
  if (outside.length > 0) {
    throw new Error(
      `${cel} may read only ${roots.join(" and ")}, not ${outside.join(", ")}`,
    );
  }
  try {
    return await evaluate(cel, context);
  } catch (error) {
    // the evaluator's later lines draw a caret under the expression
    const reason = (error instanceof Error ? error.message : String(error))
      .split("\n")[0];
    throw new ExpressionFailedError(cel, reason);
  }
}

/** nothing is sent unless every expression gave a value */
export async function evaluateSignalTemplate(
  template: SignalTemplate,
  context: Record<string, unknown>,
  evaluate: TemplateEvaluate,
): Promise<SignalTemplateEvaluation> {
  const resolve = async (value: unknown): Promise<unknown> => {
    if (typeof value === "string") {
      const cel = soleExpression(value);
      return cel === undefined
        ? value
        : await evaluateTemplateExpression(cel, context, evaluate);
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

  let scope: string | undefined;
  if (template.scope !== undefined) {
    let value: unknown;
    try {
      value = await resolve(template.scope);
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
    payload = await resolve(template.payload ?? {}) as Record<string, unknown>;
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
): SignalTemplateEvaluation {
  return {
    kind: "failed",
    code,
    message: `The signal's ${field} failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
    ...(error instanceof ExpressionFailedError
      ? { expression: error.expression }
      : {}),
  };
}
