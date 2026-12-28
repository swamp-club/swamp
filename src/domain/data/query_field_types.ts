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

import type { ASTNode, Environment, TypeCheckResult } from "cel-js";

// size and version are numbers on a record, which cel-js reads as double
export const QUERY_FIELD_TYPES = {
  id: "string",
  name: "string",
  version: "double",
  isLatest: "bool",
  createdAt: "string",
  attributes: "dyn",
  tags: "map<string, string>",
  modelName: "string",
  behaviorName: "string",
  modelId: "string",
  modelType: "string",
  specName: "string",
  dataType: "string",
  contentType: "string",
  lifetime: "string",
  garbageCollection: "dyn",
  lifecycle: "string",
  ownerType: "string",
  streaming: "bool",
  size: "double",
  content: "dyn",
  ownerRef: "string",
  workflowRunId: "string",
  workflowName: "string",
  jobName: "string",
  stepName: "string",
  source: "string",
  ns: "string",
} as const;

// comparisons that evaluate on a record but that cel-js refuses between declared types
const EVALUATING_COMPARISONS = [
  "string == null",
  "double == null",
  "bool == null",
  "map == null",
  "double == int",
  "double == uint",
  "double in list<int>",
];

const typedEnvironments = new WeakMap<Environment, Environment>();

function checkOnly(): never {
  throw new Error("The typed query environment only checks expressions");
}

/** for check() only: evaluating in it would change what a query matches */
export function typedQueryEnvironment(env: Environment): Environment {
  let typed = typedEnvironments.get(env);
  if (typed === undefined) {
    typed = env.clone();
    for (const [field, type] of Object.entries(QUERY_FIELD_TYPES)) {
      typed.registerVariable(field, type);
    }
    for (const comparison of EVALUATING_COMPARISONS) {
      typed.registerOperator(comparison, checkOnly);
    }
    typedEnvironments.set(env, typed);
  }
  return typed;
}

interface CheckedType {
  readonly name: string;
  readonly kind: string;
  readonly keyType?: CheckedType;
  readonly valueType?: CheckedType;
}

// cel-js keeps the type it gave a node here and does not check that node again
type CheckedNode = ASTNode & { checkedType?: CheckedType };

const EQUAL_NUMBERS: ReadonlySet<string> = new Set(["double", "int"]);
// a map finds a key by its number, so a uint key matches a double there alone
const EQUAL_KEYS: ReadonlySet<string> = new Set(["double", "int", "uint"]);

function canBeEqual(
  a: CheckedType,
  b: CheckedType,
  numbers = EQUAL_NUMBERS,
): boolean {
  if (a.name === b.name || a.kind === "dyn" || b.kind === "dyn") return true;
  if (numbers.has(a.name) && numbers.has(b.name)) return true;
  if (a.kind !== b.kind || !a.valueType || !b.valueType) return false;
  return canBeEqual(a.valueType, b.valueType) &&
    (!a.keyType || !b.keyType || canBeEqual(a.keyType, b.keyType, EQUAL_KEYS));
}

/** typedAs is a sample expression whose type the refused node has on a record */
function evaluatingRefusal(
  error: TypeCheckResult["error"],
): { node: CheckedNode; typedAs: string } | undefined {
  const node = error?.node as CheckedNode | undefined;
  if (!node || !Array.isArray(node.args)) return undefined;
  const [left, right] = node.args as CheckedNode[];
  const a = left?.checkedType;
  const b = right?.checkedType;
  if (!a || !b) return undefined;
  if (error?.code === "invalid_index_type") {
    return a.kind === "list" && b.name === "double"
      ? { node: right, typedAs: "0" }
      : undefined;
  }
  if (error?.code !== "no_such_overload") return undefined;
  switch (node.op) {
    case "==":
    case "!=":
      return canBeEqual(a, b) ? { node, typedAs: "true" } : undefined;
    case "in": {
      const found = b.kind === "map"
        ? b.keyType && canBeEqual(a, b.keyType, EQUAL_KEYS)
        : b.kind === "list" && b.valueType && canBeEqual(a, b.valueType);
      return found ? { node, typedAs: "true" } : undefined;
    }
    case "+":
      return a.kind === "list" && b.kind === "list"
        ? { node, typedAs: "[dyn(0)]" }
        : undefined;
    default:
      return undefined;
  }
}

/** checks against the field types, passing what cel-js refuses but evaluates */
export function checkFieldTypes(
  env: Environment,
  expression: string,
): TypeCheckResult {
  const typedEnv = typedQueryEnvironment(env);
  const program = typedEnv.parse(expression);
  let result = program.check();
  for (
    let refusal = evaluatingRefusal(result.error);
    refusal !== undefined;
    refusal = evaluatingRefusal(result.error)
  ) {
    const sample = typedEnv.parse(refusal.typedAs);
    sample.check();
    refusal.node.checkedType = (sample.ast as CheckedNode).checkedType;
    result = program.check();
  }
  return result;
}
