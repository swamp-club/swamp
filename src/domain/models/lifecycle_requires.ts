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

import { parsesAsCel } from "../expressions/cel_grammar.ts";
import { matchSingleExpression } from "../expressions/expression_scanner.ts";
import {
  expressionRoots,
  selfDataReads,
} from "../expressions/swamp_namespaces.ts";
import type { LifecycleRecord } from "./lifecycle.ts";

/** what an expression reads as `lifecycle` */
export interface LifecycleExpressionRoot {
  state: string;
  previousState: string | null;
  since: string | null;
  counts: Readonly<Record<string, number>>;
}

/** state stands in for a behavior with no record */
export function lifecycleExpressionRoot(
  state: string,
  record: LifecycleRecord | undefined,
): LifecycleExpressionRoot {
  return {
    state,
    previousState: record?.previousState ?? null,
    since: record?.transitionedAt ?? null,
    counts: record?.counts ?? {},
  };
}

export interface LifecycleRequires {
  /** one ${{ }} expression over the behavior alone; the run is refused unless it is true */
  when: string;
  message?: string;
}

export type RequiresIssueCode = "requires_invalid" | "requires_root_refused";

export interface RequiresIssue {
  code: RequiresIssueCode;
  message: string;
}

/** the roots a condition may read: the behavior, its record and this run's arguments */
export const REQUIRES_ROOTS: ReadonlySet<string> = new Set([
  "self",
  "lifecycle",
  "args",
]);

function celOf(when: string): string | undefined {
  const span = matchSingleExpression(when.trim(), { exact: true });
  return span === null || span === undefined ? undefined : span.inner.trim();
}

/** checked when the lifecycle loads; nothing is evaluated */
export function requiresIssues(
  method: string,
  requires: LifecycleRequires,
): RequiresIssue[] {
  const cel = celOf(requires.when);
  if (cel === undefined || !parsesAsCel(cel)) {
    return [{
      code: "requires_invalid",
      message:
        `Method "${method}"'s requires must be one \${{ }} expression that parses.`,
    }];
  }
  const roots = expressionRoots(cel);
  const outside = [...(roots ?? [])].filter((root) =>
    !REQUIRES_ROOTS.has(root)
  );
  if (outside.length > 0) {
    return [{
      code: "requires_root_refused",
      message: `Method "${method}"'s requires may read only self, lifecycle ` +
        `and args, not ${outside.sort().join(", ")}.`,
    }];
  }
  // the gate reads only the instances it can name before evaluating
  if (selfDataReads(cel)?.opaque !== false) {
    return [{
      code: "requires_invalid",
      message: `Method "${method}"'s requires must name each self.data ` +
        `instance, as self.data.name or self.data["name"], not compute it.`,
    }];
  }
  return [];
}

export interface RequiresInstance {
  attributes: unknown;
  version: number;
  createdAt: string;
}

export interface RequiresInputs {
  self: {
    id: string;
    name: string;
    version: number;
    tags: Readonly<Record<string, string>>;
    /** sensitive arguments already withheld */
    globalArguments: unknown;
  };
  lifecycle: LifecycleExpressionRoot;
  /** the latest version of the behavior's own instance, or null when there is none */
  readInstance(name: string): Promise<RequiresInstance | null>;
  /** read only when the condition names args; a refused parse is already masked */
  args(): { ok: true; value: unknown } | { ok: false; message: string };
}

export type RequiresOutcome =
  | { kind: "met" }
  | { kind: "not_met"; message: string }
  | { kind: "failed"; message: string };

export type RequiresEvaluate = (
  cel: string,
  context: Record<string, unknown>,
) => Promise<unknown>;

/** a throw, a refused args parse or anything but a boolean never allows the run */
export async function evaluateRequires(
  requires: LifecycleRequires,
  inputs: RequiresInputs,
  evaluate: RequiresEvaluate,
): Promise<RequiresOutcome> {
  const cel = celOf(requires.when);
  const reads = cel === undefined ? undefined : selfDataReads(cel);
  if (cel === undefined || reads === undefined || reads.opaque) {
    return {
      kind: "failed",
      message: `The condition ${requires.when} cannot be evaluated.`,
    };
  }
  const data: Record<string, RequiresInstance | null> = {};
  for (const name of reads.names) data[name] = await inputs.readInstance(name);
  const context: Record<string, unknown> = {
    self: { ...inputs.self, data },
    lifecycle: inputs.lifecycle,
  };
  if (expressionRoots(cel)?.has("args")) {
    const args = inputs.args();
    if (!args.ok) return { kind: "failed", message: args.message };
    context.args = args.value;
  }
  let value: unknown;
  try {
    value = await evaluate(cel, context);
  } catch (error) {
    return {
      kind: "failed",
      // the evaluator's later lines draw a caret under the expression
      message: `The condition ${requires.when} could not be evaluated: ${
        (error instanceof Error ? error.message : String(error)).split("\n")[0]
      }`,
    };
  }
  if (value === true) return { kind: "met" };
  if (value === false) {
    return {
      kind: "not_met",
      message: requires.message ??
        `The condition ${requires.when} is not met.`,
    };
  }
  return {
    kind: "failed",
    message: `The condition ${requires.when} gave ${
      value === null ? "null" : typeof value
    }, not true or false.`,
  };
}
