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
} from "./query_tokens.ts";

export type BehaviorTagFilter = TagFilter;

/** Never holds an empty term, filter value or tag key. */
export interface BehaviorQuery {
  readonly terms: readonly string[];
  readonly types: readonly string[];
  readonly tags: readonly BehaviorTagFilter[];
  readonly workspaces: readonly string[];
}

export const emptyBehaviorQuery: BehaviorQuery = {
  terms: [],
  types: [],
  tags: [],
  workspaces: [],
};

export const TYPE_PREFIX = "type:";
const FILTER_PREFIXES = [TYPE_PREFIX, TAG_PREFIX, WORKSPACE_PREFIX];

/** Never throws: the picker parses the query on every keystroke. */
export function parseBehaviorQuery(text: string): BehaviorQuery {
  const terms: string[] = [];
  const types: string[] = [];
  const tags: BehaviorTagFilter[] = [];
  const workspaces: string[] = [];
  for (const token of splitQueryTokens(text, FILTER_PREFIXES)) {
    if (token.kind === "term") terms.push(token.text);
    else if (token.kind === "tag") tags.push(token.filter);
    else if (token.prefix === TYPE_PREFIX) types.push(token.value);
    else workspaces.push(token.value);
  }
  return { terms, types, tags, workspaces };
}

export function printBehaviorQuery(query: BehaviorQuery): string {
  return [
    ...query.terms.map((t) => printQueryTerm(t, FILTER_PREFIXES)),
    ...query.types.map((t) => printQueryFilter(TYPE_PREFIX, t)),
    ...query.tags.map(printTagFilter),
    ...query.workspaces.map((w) => printQueryFilter(WORKSPACE_PREFIX, w)),
  ].join(" ");
}

/** Rebuilds the query text from CLI arguments the shell has already split. */
export function behaviorQueryTextOf(args: readonly string[]): string {
  return joinQueryArguments(args, FILTER_PREFIXES);
}
