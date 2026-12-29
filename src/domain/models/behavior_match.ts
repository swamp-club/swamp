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

import type { BehaviorQuery, BehaviorTagFilter } from "./behavior_query.ts";
import type { BehaviorSummary } from "./behavior_summary.ts";
import { ModelType } from "./model_type.ts";

function matchesTerms(terms: readonly string[], summary: BehaviorSummary) {
  if (terms.length === 0) return true;
  const fields = [
    summary.id,
    summary.name,
    summary.type,
    summary.description ?? "",
    ...Object.values(summary.tags),
  ].map((f) => f.toLowerCase());
  return terms.every((term) => {
    const lower = term.toLowerCase();
    return fields.some((f) => f.includes(lower));
  });
}

/** value names the type or a type above it, as type: and uses: read it */
export function matchesTypeFilter(
  value: string,
  normalizedType: string,
): boolean {
  const wanted = ModelType.normalize(value);
  if (wanted.length === 0) return false;
  return normalizedType === wanted || normalizedType.startsWith(`${wanted}/`);
}

function matchesTag(filter: BehaviorTagFilter, summary: BehaviorSummary) {
  const key = filter.key.toLowerCase();
  const value = filter.value?.toLowerCase();
  return Object.entries(summary.tags).some(([k, v]) =>
    k.toLowerCase() === key &&
    (value === undefined || v.toLowerCase() === value)
  );
}

/** Every term and every filter must hold; an empty query matches all. */
export function matchBehavior(
  query: BehaviorQuery,
  summary: BehaviorSummary,
): boolean {
  if (!matchesTerms(query.terms, summary)) return false;
  if (query.types.length > 0) {
    const normalizedType = ModelType.normalize(summary.type);
    if (!query.types.every((t) => matchesTypeFilter(t, normalizedType))) {
      return false;
    }
  }
  if (!query.tags.every((tag) => matchesTag(tag, summary))) return false;
  const workspace = summary.workspace?.name.toLowerCase();
  return query.workspaces.every((w) =>
    workspace !== undefined && workspace === w.toLowerCase()
  );
}
