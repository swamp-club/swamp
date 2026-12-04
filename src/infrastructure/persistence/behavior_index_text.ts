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

import type { BehaviorQuery } from "../../domain/models/behavior_query.ts";
import type { BehaviorSummary } from "../../domain/models/behavior_summary.ts";

// both bound what a remote query costs FTS5; they change how far FTS5 narrows,
// never which results matchBehavior returns
export const MAX_FTS_TERMS = 8;
export const MAX_FTS_TERM_LENGTH = 256;

// trigram cannot match fewer than three characters
const MIN_FTS_TERM_LENGTH = 3;

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/** the free text matchBehavior reads, one FTS5 column each */
export interface BehaviorIndexedText {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly description: string;
  readonly tags: string;
}

// FTS5 sees the strings matchBehavior compares, so SQLite's own case folding,
// which differs from toLowerCase (U+0130), never decides a match
function indexable(field: string): string {
  return field.toLowerCase().replaceAll("\0", "�");
}

export function behaviorIndexedText(
  summary: BehaviorSummary,
): BehaviorIndexedText {
  return {
    id: indexable(summary.id),
    name: indexable(summary.name),
    type: indexable(summary.type),
    description: indexable(summary.description ?? ""),
    // a separator can only add candidates, since matchBehavior checks each
    // value alone
    tags: Object.values(summary.tags).map(indexable).join("\n"),
  };
}

/** a term FTS5 answers exactly as matchBehavior would */
export function ftsAnswerableTerm(term: string): boolean {
  return term.length >= MIN_FTS_TERM_LENGTH &&
    term.length <= MAX_FTS_TERM_LENGTH && PRINTABLE_ASCII.test(term);
}

/**
 * Every term is bound as an FTS5 string, so query text is never FTS5 syntax.
 * Undefined when no term is answerable: every row is then a candidate.
 */
export function behaviorFtsExpression(
  query: BehaviorQuery,
): string | undefined {
  const chosen = query.terms
    .filter(ftsAnswerableTerm)
    .map((term, order) => ({ term, order }))
    .sort((a, b) => b.term.length - a.term.length || a.order - b.order)
    .slice(0, MAX_FTS_TERMS);
  if (chosen.length === 0) return undefined;
  return chosen
    .map(({ term }) => `"${term.toLowerCase().replaceAll('"', '""')}"`)
    .join(" AND ");
}
