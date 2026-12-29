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

import { basename } from "@std/path";
import {
  type SwampifyProgressRow,
  WORKSPACE_ACTIVITY_PREDICATE,
  WORKSPACE_ACTIVITY_SELECT,
} from "../../domain/start/swampify_progress.ts";

const QUERY_TIMEOUT_MS = 10_000;
// longer than the page's poll, counted from when the query ends
const FRESH_FOR_MS = 5_000;

function isRow(value: unknown): value is SwampifyProgressRow {
  return typeof value === "object" && value !== null && "name" in value &&
    "modelName" in value && "tags" in value;
}

export interface WorkspaceActivityQuery {
  rows(workspacePath: string): Promise<SwampifyProgressRow[]>;
  /** stops any query still running and waits for it */
  close(): Promise<void>;
}

interface Entry {
  rows: SwampifyProgressRow[] | null;
  done: number | null;
  refreshing: Promise<SwampifyProgressRow[]> | null;
}

/**
 * Runs this binary's own `data query`, so every datastore format reads the
 * same way; under `deno run` there is no swamp binary, so nothing is read.
 */
export function createWorkspaceActivityQuery(
  execPath: string = Deno.execPath(),
  options: {
    /**
     * a long-lived caller gets the last rows at once while a refresh runs,
     * and waits at most this long when a workspace has none yet; without
     * it every read waits for the query
     */
    firstWaitMs?: number;
    now?: () => number;
  } = {},
): WorkspaceActivityQuery {
  const now = options.now ?? Date.now;
  const cache = new Map<string, Entry>();
  const stop = new AbortController();
  const run = async (
    workspacePath: string,
  ): Promise<SwampifyProgressRow[] | null> => {
    if (basename(execPath).startsWith("deno")) return [];
    const output = await new Deno.Command(execPath, {
      args: [
        "data",
        "query",
        WORKSPACE_ACTIVITY_PREDICATE,
        "--select",
        WORKSPACE_ACTIVITY_SELECT,
        "--json",
        "--no-telemetry",
        "--repo-dir",
        workspacePath,
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
      signal: AbortSignal.any([
        stop.signal,
        AbortSignal.timeout(QUERY_TIMEOUT_MS),
      ]),
    }).output();
    if (!output.success) return null;
    const parsed: unknown = JSON.parse(new TextDecoder().decode(output.stdout));
    const results = typeof parsed === "object" && parsed !== null &&
        "results" in parsed && Array.isArray(parsed.results)
      ? parsed.results
      : [];
    return results.filter(isRow);
  };
  // a query still running is shared, so slow queries never pile up
  const refresh = (workspacePath: string, entry: Entry) => {
    entry.refreshing ??= run(workspacePath).catch(() => null).then((rows) => {
      // a failed refresh keeps the rows read before it
      entry.rows = rows ?? entry.rows ?? [];
      entry.done = now();
      entry.refreshing = null;
      return entry.rows;
    });
    return entry.refreshing;
  };
  const waitAtMost = async (
    rows: Promise<SwampifyProgressRow[]>,
    ms: number,
  ): Promise<SwampifyProgressRow[]> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<SwampifyProgressRow[]>((resolve) => {
      timer = setTimeout(() => resolve([]), ms);
    });
    try {
      return await Promise.race([rows, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    rows: (workspacePath) => {
      if (stop.signal.aborted) return Promise.resolve([]);
      let entry = cache.get(workspacePath);
      if (!entry) {
        entry = { rows: null, done: null, refreshing: null };
        cache.set(workspacePath, entry);
      }
      if (
        entry.rows !== null && entry.done !== null &&
        now() - entry.done < FRESH_FOR_MS
      ) {
        return Promise.resolve(entry.rows);
      }
      const fresh = refresh(workspacePath, entry);
      if (options.firstWaitMs === undefined) return fresh;
      if (entry.rows !== null) return Promise.resolve(entry.rows);
      return waitAtMost(fresh, options.firstWaitMs);
    },
    close: async () => {
      stop.abort();
      await Promise.allSettled(
        [...cache.values()].flatMap((e) => e.refreshing ?? []),
      );
    },
  };
}
