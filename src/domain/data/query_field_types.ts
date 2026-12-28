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

import type { Environment } from "cel-js";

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
