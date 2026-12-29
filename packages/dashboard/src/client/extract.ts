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

/**
 * Safely extract an array from a WS response payload.
 * The serve protocol wraps responses as { data: ... } where the inner data
 * can be an array directly, an object with array values, or something else.
 * This helper handles all shapes defensively.
 */
export function extractArray<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    // { data: { results: [...] } } — workflow.run.search, workflow.search, model.search
    if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
      const inner = obj.data as Record<string, unknown>;
      if (Array.isArray(inner.results)) return inner.results as T[];
      if (Array.isArray(inner.items)) return inner.items as T[];
      const innerValues = Object.values(inner);
      for (const v of innerValues) {
        if (Array.isArray(v)) return v as T[];
      }
    }
    // { data: [...] } — direct array in data
    if (Array.isArray(obj.data)) return obj.data as T[];
    // { results: [...] } — top-level results
    if (Array.isArray(obj.results)) return obj.results as T[];
    if (Array.isArray(obj.items)) return obj.items as T[];
  }
  return [];
}

/**
 * Extract the server-side match count from a paged search response
 * (`{ data, total }`). Returns null when the server did not report one.
 */
export function extractTotal(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const total = (payload as Record<string, unknown>).total;
  return typeof total === "number" ? total : null;
}

/**
 * Extract a run search's window from a paged response: serve's resolved
 * `since` and the oldest match's start, beside `total`. Older serves send
 * neither.
 */
export function extractSearchWindow(
  payload: unknown,
): { since?: string; oldestStartedAt?: string } {
  if (!payload || typeof payload !== "object") return {};
  const { since, oldestStartedAt } = payload as Record<string, unknown>;
  return {
    ...(typeof since === "string" ? { since } : {}),
    ...(typeof oldestStartedAt === "string" ? { oldestStartedAt } : {}),
  };
}

/**
 * Extract a single object from a WS response payload.
 */
export function extractObject<T>(payload: unknown): T | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    return obj.data as T;
  }
  return obj as unknown as T;
}

/** The rows of a `data.query` reply with a select, which answers in `projected.rows`, not `results`. */
export function extractProjectedRows(
  payload: unknown,
): Record<string, unknown>[] {
  const data = (payload as { data?: { projected?: { rows?: unknown } } } | null)
    ?.data;
  const rows = data?.projected?.rows;
  return Array.isArray(rows)
    ? rows.filter((row): row is Record<string, unknown> =>
      !!row && typeof row === "object" && !Array.isArray(row)
    )
    : [];
}

/**
 * A queried item's content as text: a JSON item's content arrives parsed, and
 * null means the item is stored but its content is not on this host.
 */
export function queriedContent(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value == null) return null;
  return JSON.stringify(value, null, 2);
}
