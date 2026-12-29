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

import { Fzf, type FzfResultItem } from "fzf";

/**
 * `matches` are what the query language accepts, the rows `--json` returns;
 * `similar` are typo-tolerant suggestions only the picker offers.
 */
export interface PickerMatch<T> {
  readonly matches: readonly T[];
  readonly similar: readonly T[];
}

// a display cap, so suggestions never bury the matches; not a contract
export const SIMILAR_LIMIT = 20;

const FzfOf = Fzf as unknown as new <T>(
  items: readonly T[],
  options: { selector: (item: T) => string; limit: number },
) => { find(query: string): FzfResultItem<T>[] };

/**
 * Fuzzy-matches the candidates that are not word matches, best first. The
 * label should hold only short fields: a long or hex-heavy one (a description,
 * a UUID) lets almost any query match as a subsequence.
 */
export function splitPickerMatches<T>(
  candidates: readonly T[],
  words: readonly T[],
  label: (item: T) => string,
  terms: readonly string[],
): PickerMatch<T> {
  if (terms.length === 0) return { matches: words, similar: [] };
  const matched = new Set(words);
  const similar = new FzfOf(
    candidates.filter((item) => !matched.has(item)),
    { selector: label, limit: SIMILAR_LIMIT },
  ).find(terms.join(" ")).map((r) => r.item);
  return { matches: words, similar };
}

export interface DividedWindow {
  readonly start: number;
  readonly end: number;
  /** the divider is drawn before this row, or after the last row when equal to end */
  readonly dividerAt?: number;
}

/**
 * Re-fits the scrolled window [start, start + height) of `total` rows with the
 * similar divider as one more row before `similarStart`: it takes a row only
 * while on screen, and `selected` stays visible. No divider fits in one row.
 */
export function fitSimilarDivider(
  start: number,
  height: number,
  total: number,
  selected: number,
  similarStart: number | undefined,
): DividedWindow {
  const end = Math.min(start + height, total);
  if (similarStart === undefined || height < 2) return { start, end };
  const virtual = (row: number) => row + (row >= similarStart ? 1 : 0);
  const selectedRow = virtual(selected);
  let top = start > similarStart ? start + 1 : start;
  if (selectedRow >= top + height) top = selectedRow - height + 1;
  if (selectedRow < top) top = selectedRow;
  top = Math.max(0, Math.min(top, total + 1 - height));
  const bottom = Math.min(top + height, total + 1);
  const toRow = (v: number) => v <= similarStart ? v : v - 1;
  const fitted = { start: toRow(top), end: toRow(bottom) };
  return top <= similarStart && similarStart < bottom
    ? { ...fitted, dividerAt: similarStart }
    : fitted;
}
