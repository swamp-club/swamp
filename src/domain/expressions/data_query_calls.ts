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

import type { ASTNode } from "cel-js";
import { BINDING_MACROS } from "./cel_grammar.ts";

/** a data.query() call's arguments; one built at run time is left out */
export interface DataQueryCall {
  readonly predicate?: string;
  readonly select?: string;
}

function nodesIn(value: unknown): ASTNode[] {
  if (Array.isArray(value)) return value.flatMap(nodesIn);
  return typeof value === "object" && value !== null && "op" in value
    ? [value as ASTNode]
    : [];
}

function literalText(node: ASTNode | undefined): string | undefined {
  return node?.op === "value" && typeof node.args === "string"
    ? node.args
    : undefined;
}

export function dataQueryCalls(
  node: ASTNode,
  bound: ReadonlySet<string> = new Set(),
): DataQueryCall[] {
  const within = (nodes: ASTNode[], names = bound) =>
    nodes.flatMap((child) => dataQueryCalls(child, names));
  if (node.op !== "rcall") return within(nodesIn(node.args));

  const [name, receiver, args] = node.args;
  const binder = args[0];
  if (binder?.op === "id") {
    const inner = new Set(bound).add(binder.args);
    if (name === "bind" && receiver.op === "id" && receiver.args === "cel") {
      return [...within(args.slice(1, 2)), ...within(args.slice(2), inner)];
    }
    if (BINDING_MACROS.has(name)) {
      return [...within([receiver]), ...within(args.slice(1), inner)];
    }
  }
  const nested = within([receiver, ...args]);
  if (
    name !== "query" || receiver.op !== "id" || receiver.args !== "data" ||
    bound.has("data")
  ) {
    return nested;
  }
  const [predicate, select] = args.map(literalText);
  return [{ predicate, select }, ...nested];
}
