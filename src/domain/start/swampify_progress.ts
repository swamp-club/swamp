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
  newestSwampifyItem,
  readSwampifyCandidateSet,
  readSwampifyComparison,
  readSwampifyOffer,
  SWAMPIFY_CANDIDATES_TYPE_TAG,
  SWAMPIFY_COMPARISON_TYPE_TAG,
  SWAMPIFY_GENERATED_AT_TAG,
  SWAMPIFY_OFFER_TYPE_TAG,
  SWAMPIFY_OPTION_ID_TAG,
  SWAMPIFY_UPDATED_AT_TAG,
  type SwampifyCandidate,
  type SwampifyListRow,
  type SwampifyRange,
  swampifyWeightedTokens,
} from "../agent_sessions/swampify.ts";

/** the data item each method run's built-in summary report writes */
export const METHOD_SUMMARY_DATA_NAME = "report-swamp-method-summary-json";

/** a workspace's swampify items and each behavior's last run summary */
export const WORKSPACE_ACTIVITY_PREDICATE =
  `tags.type == "${SWAMPIFY_CANDIDATES_TYPE_TAG}" || tags.type == "${SWAMPIFY_OFFER_TYPE_TAG}" || tags.type == "${SWAMPIFY_COMPARISON_TYPE_TAG}" || name == "${METHOD_SUMMARY_DATA_NAME}"`;

export const WORKSPACE_ACTIVITY_SELECT =
  `{"name": name, "modelName": modelName, "tags": tags, "content": content, "createdAt": createdAt}`;

export interface SwampifyProgressRow extends SwampifyListRow {
  readonly content: unknown;
  readonly createdAt?: unknown;
}

export interface LastRun {
  readonly method: string;
  readonly status: string;
  readonly at: string;
}

/** each behavior's latest run, from its method summary report */
export function lastRunsByBehavior(
  rows: readonly SwampifyProgressRow[],
): ReadonlyMap<string, LastRun> {
  const runs = new Map<string, LastRun>();
  for (const row of rows) {
    if (row.name !== METHOD_SUMMARY_DATA_NAME) continue;
    if (typeof row.modelName !== "string") continue;
    const content = row.content;
    if (typeof content !== "object" || content === null) continue;
    const { methodName, status } = content as Record<string, unknown>;
    const at = typeof row.createdAt === "string"
      ? row.createdAt
      : row.createdAt instanceof Date
      ? row.createdAt.toISOString()
      : undefined;
    if (typeof methodName !== "string" || typeof status !== "string") continue;
    if (at === undefined) continue;
    const seen = runs.get(row.modelName);
    if (seen && seen.at >= at) continue;
    runs.set(row.modelName, { method: methodName, status, at });
  }
  return runs;
}

export interface SwampifyProgressOption {
  readonly id: string;
  readonly name: string;
  readonly why: string;
  readonly becomes: "behavior" | "workflow";
  readonly occurrences: number;
  readonly sessions: number;
  /** weighted tokens a time, the median of the option's busiest candidate */
  readonly tokensEach: number | null;
  readonly excerpts: readonly string[];
}

export interface SwampifyProgressComparison {
  readonly optionId: string;
  readonly target: { readonly kind: string; readonly name: string };
  readonly occurrences: number;
  readonly rawTokensEach: number | null;
  readonly swampTokens: number;
  readonly breakEven: {
    readonly low: number | null;
    readonly high: number | null;
  };
}

/** what the page shows of a swampify run in one workspace */
export interface SwampifyProgress {
  readonly assessed:
    | { readonly candidates: number; readonly at: string }
    | null;
  readonly offer: {
    readonly state: "offered" | "picked" | "built" | "declined";
    readonly pickedOptionId?: string;
    readonly options: readonly SwampifyProgressOption[];
  } | null;
  readonly comparisons: readonly SwampifyProgressComparison[];
}

function tag(row: SwampifyListRow, key: string): string | undefined {
  const tags = row.tags;
  if (typeof tags !== "object" || tags === null) return undefined;
  const value = (tags as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function ofType(
  rows: readonly SwampifyProgressRow[],
  type: string,
): SwampifyProgressRow[] {
  return rows.filter((r) => tag(r, "type") === type);
}

function medianWeighted(tokens: {
  readonly input: SwampifyRange;
  readonly output: SwampifyRange;
  readonly cacheRead: SwampifyRange;
  readonly cacheWrite: SwampifyRange;
}): number {
  return Math.round(swampifyWeightedTokens({
    input: tokens.input.median,
    output: tokens.output.median,
    cacheRead: tokens.cacheRead.median,
    cacheWrite: tokens.cacheWrite.median,
  }));
}

/** never throws: an item it cannot read is left out */
export function summariseSwampifyProgress(
  all: readonly SwampifyProgressRow[],
): SwampifyProgress | null {
  const rows = all.filter((r) => r.name !== METHOD_SUMMARY_DATA_NAME);
  if (rows.length === 0) return null;
  const setRow = newestSwampifyItem(
    ofType(rows, SWAMPIFY_CANDIDATES_TYPE_TAG),
    SWAMPIFY_GENERATED_AT_TAG,
  );
  const set = setRow ? readSwampifyCandidateSet(setRow.content) : undefined;
  const candidates = new Map<string, SwampifyCandidate>();
  if (set?.kind === "record") {
    for (const c of set.record.candidates) candidates.set(c.id, c);
  }
  const offerRow = newestSwampifyItem(
    ofType(rows, SWAMPIFY_OFFER_TYPE_TAG),
    SWAMPIFY_UPDATED_AT_TAG,
  );
  const offer = offerRow ? readSwampifyOffer(offerRow.content) : undefined;
  const comparisons: SwampifyProgressComparison[] = [];
  const seen = new Set<string>();
  const comparisonRows = ofType(rows, SWAMPIFY_COMPARISON_TYPE_TAG)
    .sort((a, b) =>
      (tag(b, SWAMPIFY_GENERATED_AT_TAG) ?? "").localeCompare(
        tag(a, SWAMPIFY_GENERATED_AT_TAG) ?? "",
      )
    );
  for (const row of comparisonRows) {
    const optionId = tag(row, SWAMPIFY_OPTION_ID_TAG);
    if (optionId === undefined || seen.has(optionId)) continue;
    const reading = readSwampifyComparison(row.content);
    if (reading.kind !== "record") continue;
    seen.add(optionId);
    const c = reading.record;
    const run = "latestRun" in c && c.latestRun !== undefined
      ? c.latestRun
      : c.swampRun;
    comparisons.push({
      optionId: c.optionId,
      target: c.target,
      occurrences: c.history.occurrences,
      rawTokensEach: c.history.perOccurrence
        ? medianWeighted(c.history.perOccurrence.chore.tokens)
        : null,
      swampTokens: Math.round(swampifyWeightedTokens(run.tokens)),
      breakEven: c.breakEven,
    });
  }
  return {
    assessed: set?.kind === "record"
      ? { candidates: set.record.candidates.length, at: set.record.generatedAt }
      : null,
    offer: offer?.kind === "record"
      ? {
        state: offer.record.state.kind,
        ...(offer.record.state.kind === "picked" ||
            offer.record.state.kind === "built"
          ? { pickedOptionId: offer.record.state.optionId }
          : {}),
        options: offer.record.options.map((option) => {
          const found = option.candidateIds
            .map((id) => candidates.get(id))
            .filter((c): c is SwampifyCandidate => c !== undefined);
          const busiest = [...found].sort((a, b) =>
            b.occurrences - a.occurrences
          )[0];
          return {
            id: option.id,
            name: option.name,
            why: option.why,
            becomes: option.becomes,
            occurrences: found.reduce((n, c) => n + c.occurrences, 0),
            sessions: found.reduce((n, c) => n + c.sessions, 0),
            tokensEach: busiest
              ? Math.round(busiest.perOccurrence.weightedTokens.median)
              : null,
            excerpts: found.flatMap((c) => c.excerpts.map((e) => e.text))
              .slice(0, 3),
          };
        }),
      }
      : null,
    comparisons,
  };
}
