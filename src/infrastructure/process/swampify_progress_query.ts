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
// longer than the page's 4-second poll, counted from when the query ends
const FRESH_FOR_MS = 5_000;

function isRow(value: unknown): value is SwampifyProgressRow {
  return typeof value === "object" && value !== null && "name" in value &&
    "modelName" in value && "tags" in value;
}

/**
 * Runs this binary's own `data query`, so every datastore format reads the
 * same way; under `deno run` there is no swamp binary, so nothing is read.
 */
export function createWorkspaceActivityQuery(
  execPath: string = Deno.execPath(),
): (workspacePath: string) => Promise<SwampifyProgressRow[]> {
  const cache = new Map<
    string,
    { done: number | null; rows: Promise<SwampifyProgressRow[]> }
  >();
  const run = async (workspacePath: string) => {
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
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    }).output();
    if (!output.success) return [];
    const parsed: unknown = JSON.parse(new TextDecoder().decode(output.stdout));
    const results = typeof parsed === "object" && parsed !== null &&
        "results" in parsed && Array.isArray(parsed.results)
      ? parsed.results
      : [];
    return results.filter(isRow);
  };
  // a query still running is shared, so slow queries never pile up
  return (workspacePath) => {
    const hit = cache.get(workspacePath);
    if (hit && (hit.done === null || Date.now() - hit.done < FRESH_FOR_MS)) {
      return hit.rows;
    }
    const entry: {
      done: number | null;
      rows: Promise<SwampifyProgressRow[]>;
    } = { done: null, rows: Promise.resolve([]) };
    entry.rows = run(workspacePath).catch(() => []).then((rows) => {
      entry.done = Date.now();
      return rows;
    });
    cache.set(workspacePath, entry);
    return entry.rows;
  };
}
