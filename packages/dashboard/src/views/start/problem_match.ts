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

import type { SearchResult } from "./behavior_search.ts";

// words that say nothing about which behavior a problem needs
const STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "agent",
  "also",
  "always",
  "and",
  "any",
  "are",
  "can",
  "cant",
  "check",
  "does",
  "aren",
  "didn",
  "doesn",
  "don",
  "dont",
  "isn",
  "wasn",
  "won",
  "every",
  "find",
  "from",
  "have",
  "into",
  "just",
  "keep",
  "know",
  "need",
  "never",
  "only",
  "out",
  "should",
  "some",
  "tell",
  "that",
  "the",
  "them",
  "there",
  "they",
  "this",
  "want",
  "what",
  "when",
  "where",
  "which",
  "while",
  "with",
  "would",
  "your",
]);

/** the words of a problem worth matching, lowercased, singular, deduplicated */
export function problemKeywords(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9-]*/g) ?? [];
  const keywords: string[] = [];
  for (const raw of words) {
    if (raw.length < 3 || STOP_WORDS.has(raw)) continue;
    const word = raw.length > 4 && raw.endsWith("s") && !raw.endsWith("ss")
      ? raw.slice(0, -1)
      : raw;
    if (!keywords.includes(word)) keywords.push(word);
  }
  return keywords;
}

export interface ProblemMatch {
  readonly result: SearchResult;
  readonly matched: number;
}

/**
 * Behaviors that may already solve a problem: those matching at least two of
 * its keywords (one, for a problem of one or two), most matched first.
 */
export function matchProblem(
  text: string,
  results: readonly SearchResult[],
  limit = 3,
): ProblemMatch[] {
  const keywords = problemKeywords(text);
  if (keywords.length === 0) return [];
  const needed = keywords.length <= 2 ? 1 : 2;
  const matches: ProblemMatch[] = [];
  for (const result of results) {
    const haystack = [
      result.name,
      result.type,
      result.description ?? "",
      ...Object.values(result.tags),
    ].join(" ").toLowerCase();
    const matched = keywords.filter((k) => haystack.includes(k)).length;
    if (matched >= needed) matches.push({ result, matched });
  }
  return matches
    .sort((a, b) =>
      b.matched - a.matched || a.result.name.localeCompare(b.result.name)
    )
    .slice(0, limit);
}
