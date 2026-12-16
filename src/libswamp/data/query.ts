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

import { getLogger } from "@logtape/logtape";
import type { LibSwampContext } from "../context.ts";
import { type SwampError, validationFailed } from "../errors.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import {
  formatSpecCollisionWarning,
  type SpecCollision,
} from "../../domain/data/spec_collision.ts";
import type { SpecNameFallback } from "../../domain/data/query_predicate.ts";
import {
  isUnreadableContentError,
  UNREADABLE_CONTENT_CODE,
} from "../../domain/datastore/unreadable_content.ts";
import {
  isRecordContentTooLargeError,
  RECORD_CONTENT_TOO_LARGE_CODE,
} from "../../domain/data/data_record_mapper.ts";
import { ResourceTooLargeToLoadError } from "../../domain/data/resource_load_guard.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import {
  createQuerySort,
  decodeQueryCursor,
  encodeQueryCursor,
  MAX_QUERY_RESULTS,
  type QueryCursorPosition,
  type QuerySort,
} from "../../domain/data/query_sort.ts";

// the CLI and serve's data.query both take a limit; other query callers do not
const PAGE_REMEDY =
  "read fewer items at once, with a smaller limit (--limit on swamp data query)";

export { parseQuerySort } from "../../domain/data/query_sort.ts";
export type {
  QuerySort,
  QuerySortDirection,
} from "../../domain/data/query_sort.ts";

const logger = getLogger(["swamp", "data", "query"]);

export type ProjectedData =
  | { shape: "scalar"; values: unknown[] }
  | { shape: "map"; columns: string[]; rows: Record<string, unknown>[] }
  | { shape: "list"; rows: unknown[][] };

export interface SpecNameHint {
  suggestedPredicate: string;
  otherFiltersDropped: boolean;
}

export interface DataQueryData {
  predicate: string;
  select?: string;
  results: DataRecord[];
  projected?: ProjectedData;
  total: number;
  limited: boolean;
  specNameHint?: SpecNameHint;
  /** a query by name that returned records of more than one spec */
  warnings?: string[];
  /**
   * With a sort, the cursor for the page after this one: set only when the
   * page filled its limit. Pass it back as `cursor` with the same sort.
   */
  nextCursor?: string;
}

export type DataQueryEvent =
  | { kind: "resolving" }
  | { kind: "match"; record: DataRecord }
  | { kind: "projected_match"; value: unknown }
  | { kind: "completed"; data: DataQueryData }
  | { kind: "error"; error: SwampError };

export interface DataQueryDeps {
  query(
    predicate: string,
    options?: {
      limit?: number;
      select?: string;
      include?: (record: DataRecord) => Promise<boolean>;
      pageRemedy?: string;
    },
  ): Promise<DataRecord[] | unknown[]>;
  /**
   * A query, sorted from after a cursor position when given one, returning the
   * last row's position and any spec collisions with the results. Without it,
   * a sorted query is refused and no collision is reported.
   */
  queryPage?(
    predicate: string,
    options: {
      limit?: number;
      select?: string;
      include?: (record: DataRecord) => Promise<boolean>;
      sort?: QuerySort;
      after?: QueryCursorPosition;
      pageRemedy?: string;
    },
  ): Promise<{
    results: DataRecord[] | unknown[];
    last?: QueryCursorPosition;
    specCollisions?: SpecCollision[];
  }>;
  specNameFallback?(predicate: string): SpecNameFallback | null;
}

export interface DataQueryInput {
  predicate: string;
  select?: string;
  limit?: number;
  /**
   * Requires exactly one match: zero or several matches yield an error event
   * instead of `completed`. Cannot be combined with `limit`.
   */
  single?: boolean;
  include?: (record: DataRecord) => Promise<boolean>;
  /**
   * Orders the matches by `createdAt` or `tags.<key>`, compared as strings,
   * or `size`, compared as a number, with the item identity as the tie-break.
   * A sorted query with no limit is capped at MAX_QUERY_RESULTS. Cannot be
   * combined with `single`.
   */
  sort?: { field: string; direction: string };
  cursor?: string;
}

export function requireSingleResult(
  data: { predicate: string; total: number; specNameHint?: SpecNameHint },
): SwampError | undefined {
  if (data.total === 1) return undefined;
  if (data.total > 1) {
    return {
      code: "QUERY_MULTIPLE_MATCHES",
      message: "More than one data artifact matched the predicate:\n" +
        `  ${data.predicate}\n` +
        "Narrow it to one, for example by adding the data name or a version, " +
        "or run the query without --single to see the matches.",
    };
  }
  // Zero, or a count missing from a malformed server response.
  return {
    code: "QUERY_NO_MATCH",
    message: "No data artifact matched the predicate:\n" +
      `  ${data.predicate}\n` +
      "Check the names and values in it. Only each artifact's latest version " +
      "(its newest of a spec the predicate names with specName ==) is " +
      "matched unless the predicate names version or isLatest." +
      (data.specNameHint
        ? "\nNo data matched that instance name, but data with that spec " +
          `name exists. Match it with:\n  ${data.specNameHint.suggestedPredicate}` +
          (data.specNameHint.otherFiltersDropped
            ? "\n(some conditions from your query were not carried over)"
            : "")
        : ""),
  };
}

function classifyProjection(
  value: unknown,
): "scalar" | "map" | "list" {
  if (Array.isArray(value)) return "list";
  if (value !== null && typeof value === "object") return "map";
  return "scalar";
}

/**
 * Checks whether a query that matched nothing would match by spec name. The
 * probes apply the caller's `include`, so the hint never reveals data the
 * caller may not read. A failed probe only omits the hint.
 */
async function findSpecNameHint(
  deps: DataQueryDeps,
  input: DataQueryInput,
): Promise<SpecNameHint | undefined> {
  const matches = async (predicate: string) =>
    (await deps.query(predicate, { limit: 1, include: input.include }))
      .length > 0;
  try {
    const fallback = deps.specNameFallback?.(input.predicate);
    if (!fallback) return undefined;
    // Data with this instance name in the same scope means a dropped
    // condition excluded it, not the name: a spec-name hint would mislead.
    if (fallback.droppedConjuncts && await matches(fallback.namePredicate)) {
      return undefined;
    }
    if (!await matches(fallback.specNamePredicate)) return undefined;
    return {
      suggestedPredicate: fallback.specNamePredicate,
      otherFiltersDropped: fallback.droppedConjuncts,
    };
  } catch (error) {
    logger.debug`Spec-name fallback for ${input.predicate} failed: ${error}`;
    return undefined;
  }
}

export async function* dataQuery(
  _ctx: LibSwampContext,
  deps: DataQueryDeps,
  input: DataQueryInput,
): AsyncGenerator<DataQueryEvent> {
  yield* withGeneratorSpan(
    "swamp.data.query",
    { "query.predicate": input.predicate },
    (async function* () {
      yield { kind: "resolving" as const };

      if (input.single && input.limit !== undefined) {
        yield {
          kind: "error" as const,
          error: validationFailed(
            "A single-result query cannot also set a limit.",
          ),
        };
        return;
      }

      let sort: QuerySort | undefined;
      let after: QueryCursorPosition | undefined;
      if (input.sort || input.cursor !== undefined) {
        const refusal = input.single
          ? "A single-result query cannot also set a sort or a cursor."
          : !input.sort
          ? "A query cursor needs the sort it was made with."
          : !deps.queryPage
          ? "Sorted queries are not supported here."
          : undefined;
        if (refusal) {
          yield { kind: "error" as const, error: validationFailed(refusal) };
          return;
        }
        try {
          sort = createQuerySort(input.sort!.field, input.sort!.direction);
          if (input.cursor !== undefined) {
            after = decodeQueryCursor(input.cursor, sort);
          }
        } catch (error) {
          yield {
            kind: "error" as const,
            error: validationFailed(
              error instanceof Error ? error.message : String(error),
            ),
          };
          return;
        }
      }

      // Unlimited by default; callers pass a limit to cap. limited reflects
      // whether the service hit the limit. A sorted query is always bounded.
      const limit = input.single
        ? undefined
        : sort
        ? input.limit ?? MAX_QUERY_RESULTS
        : input.limit;

      try {
        let rawResults: DataRecord[] | unknown[];
        let last: QueryCursorPosition | undefined;
        let specCollisions: SpecCollision[] | undefined;
        if (deps.queryPage) {
          ({ results: rawResults, last, specCollisions } = await deps
            .queryPage(
              input.predicate,
              {
                limit,
                select: input.select,
                include: input.include,
                sort,
                after,
                pageRemedy: PAGE_REMEDY,
              },
            ));
        } else {
          rawResults = await deps.query(input.predicate, {
            limit,
            select: input.select,
            include: input.include,
            pageRemedy: PAGE_REMEDY,
          });
        }
        const total = rawResults.length;
        const limited = limit !== undefined && total >= limit;
        const pageCursor = sort && limited && last
          ? { nextCursor: encodeQueryCursor(sort, last) }
          : {};
        // A zero limit returns nothing by construction, and a page after a
        // cursor is empty once the matches run out; neither is a miss to
        // explain.
        const specNameHint = total === 0 && limit !== 0 && !after
          ? await findSpecNameHint(deps, input)
          : undefined;
        const hint = {
          ...(specNameHint && { specNameHint }),
          ...(specCollisions?.length && {
            warnings: [formatSpecCollisionWarning(specCollisions)],
          }),
        };

        if (input.single) {
          const error = requireSingleResult({
            predicate: input.predicate,
            total,
            specNameHint,
          });
          if (error) {
            yield { kind: "error" as const, error };
            return;
          }
        }

        if (!input.select) {
          const results = rawResults as DataRecord[];
          for (const record of results) {
            yield { kind: "match" as const, record };
          }
          yield {
            kind: "completed" as const,
            data: {
              predicate: input.predicate,
              results,
              total,
              limited,
              ...hint,
              ...pageCursor,
            },
          };
          return;
        }

        const projected = rawResults as unknown[];
        for (const value of projected) {
          yield { kind: "projected_match" as const, value };
        }

        // Find first non-null value to determine shape — null values come
        // from records where the projection failed (e.g. missing attribute key)
        const firstNonNull = projected.find((v) => v != null);
        const shape = firstNonNull !== undefined
          ? classifyProjection(firstNonNull)
          : "scalar";

        let projectedData: ProjectedData;
        switch (shape) {
          case "map": {
            const firstObj = firstNonNull as Record<string, unknown>;
            const columns = Object.keys(firstObj);
            const rows = projected.map((v) =>
              (v ?? {}) as Record<string, unknown>
            );
            projectedData = { shape: "map", columns, rows };
            break;
          }
          case "list": {
            const rows = projected.map((v) => v as unknown[]);
            projectedData = { shape: "list", rows };
            break;
          }
          default: {
            projectedData = { shape: "scalar", values: projected };
            break;
          }
        }

        yield {
          kind: "completed" as const,
          data: {
            predicate: input.predicate,
            select: input.select,
            results: [],
            projected: projectedData,
            total,
            limited,
            ...hint,
            ...pageCursor,
          },
        };
      } catch (error) {
        yield {
          kind: "error" as const,
          error: {
            // a record the datastore could not materialise keeps its own code,
            // as data get reports it
            code: isUnreadableContentError(error)
              ? UNREADABLE_CONTENT_CODE
              : isRecordContentTooLargeError(error)
              ? RECORD_CONTENT_TOO_LARGE_CODE
              : error instanceof ResourceTooLargeToLoadError
              ? error.code ?? "QUERY_FAILED"
              : "QUERY_FAILED",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    })(),
  );
}
