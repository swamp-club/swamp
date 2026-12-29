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

import {
  joinQueryArguments,
  printQueryFilter,
  printQueryTerm,
  printTagFilter,
  splitQueryTokens,
  TAG_PREFIX,
  type TagFilter,
  WORKSPACE_PREFIX,
} from "../models/query_tokens.ts";

/** Never holds an empty term, filter value or tag key. */
export interface WorkflowQuery {
  readonly terms: readonly string[];
  readonly tags: readonly TagFilter[];
  readonly workspaces: readonly string[];
  readonly uses: readonly string[];
}

export const emptyWorkflowQuery: WorkflowQuery = {
  terms: [],
  tags: [],
  workspaces: [],
  uses: [],
};

export const USES_PREFIX = "uses:";
// type: is free text here, since a workflow has no type
const FILTER_PREFIXES = [TAG_PREFIX, WORKSPACE_PREFIX, USES_PREFIX];

/** Never throws: the picker parses the query on every keystroke. */
export function parseWorkflowQuery(text: string): WorkflowQuery {
  const terms: string[] = [];
  const tags: TagFilter[] = [];
  const workspaces: string[] = [];
  const uses: string[] = [];
  for (const token of splitQueryTokens(text, FILTER_PREFIXES)) {
    if (token.kind === "term") terms.push(token.text);
    else if (token.kind === "tag") tags.push(token.filter);
    else if (token.prefix === USES_PREFIX) uses.push(token.value);
    else workspaces.push(token.value);
  }
  return { terms, tags, workspaces, uses };
}

// only uses: reads typesFromDefinitions, and resolving them reads every definition
export function queryNeedsDefinitionTypes(query: WorkflowQuery): boolean {
  return query.uses.length > 0;
}

export function printWorkflowQuery(query: WorkflowQuery): string {
  return [
    ...query.terms.map((t) => printQueryTerm(t, FILTER_PREFIXES)),
    ...query.tags.map(printTagFilter),
    ...query.workspaces.map((w) => printQueryFilter(WORKSPACE_PREFIX, w)),
    ...query.uses.map((u) => printQueryFilter(USES_PREFIX, u)),
  ].join(" ");
}

/** Rebuilds the query text from CLI arguments the shell has already split. */
export function workflowQueryTextOf(args: readonly string[]): string {
  return joinQueryArguments(args, FILTER_PREFIXES);
}
