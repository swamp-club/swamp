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

import { matchesTypeFilter } from "../models/behavior_match.ts";
import type { TagFilter } from "../models/query_tokens.ts";
import type { WorkflowQuery } from "./workflow_query.ts";
import type { WorkflowSummary } from "./workflow_summary.ts";

function matchesTerms(terms: readonly string[], summary: WorkflowSummary) {
  if (terms.length === 0) return true;
  const fields = [
    summary.id,
    summary.name,
    summary.description ?? "",
    ...Object.values(summary.tags),
  ].map((f) => f.toLowerCase());
  return terms.every((term) => {
    const lower = term.toLowerCase();
    return fields.some((f) => f.includes(lower));
  });
}

function matchesTag(filter: TagFilter, summary: WorkflowSummary) {
  const key = filter.key.toLowerCase();
  const value = filter.value?.toLowerCase();
  return Object.entries(summary.tags).some(([k, v]) =>
    k.toLowerCase() === key &&
    (value === undefined || v.toLowerCase() === value)
  );
}

/** never stored with the summary: they hang on definition files, not the workflow's own */
export interface MatchableWorkflow extends WorkflowSummary {
  /** normalized types of the definitions the steps name, resolved at search time */
  readonly typesFromDefinitions?: readonly string[];
}

function matchesUses(value: string, summary: MatchableWorkflow): boolean {
  const lower = value.toLowerCase();
  const { definitions, types, workflows } = summary.references;
  return definitions.some((d) => d.toLowerCase() === lower) ||
    workflows.some((w) => w.toLowerCase() === lower) ||
    types.some((t) => matchesTypeFilter(value, t)) ||
    (summary.typesFromDefinitions ?? []).some((t) =>
      matchesTypeFilter(value, t)
    );
}

/** Every term and every filter must hold; an empty query matches all. */
export function matchWorkflow(
  query: WorkflowQuery,
  summary: MatchableWorkflow,
): boolean {
  if (!matchesTerms(query.terms, summary)) return false;
  if (!query.tags.every((tag) => matchesTag(tag, summary))) return false;
  if (!query.uses.every((u) => matchesUses(u, summary))) return false;
  const workspace = summary.workspace?.name.toLowerCase();
  return query.workspaces.every((w) =>
    workspace !== undefined && workspace === w.toLowerCase()
  );
}
