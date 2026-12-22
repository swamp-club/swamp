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
  activeRunsFrom,
  type WorkspaceActiveRun,
} from "../../domain/start/active_run.ts";

const QUERY_TIMEOUT_MS = 5_000;
// the page asks every few seconds; one answer serves every tab in that time
const FRESH_FOR_MS = 4_000;

export interface ActiveRunsQuery {
  runs(workspacePath: string): Promise<WorkspaceActiveRun[]>;
  /** stops any query still running and waits for it */
  close(): Promise<void>;
}

/**
 * Runs this binary's own `run history --active`, so every datastore reads the
 * same way; under `deno run` there is no swamp binary, so nothing is read.
 */
export function createActiveRunsQuery(
  execPath: string = Deno.execPath(),
  now: () => number = Date.now,
): ActiveRunsQuery {
  const cache = new Map<
    string,
    { done: number | null; runs: Promise<WorkspaceActiveRun[]> }
  >();
  const stop = new AbortController();
  const run = async (workspacePath: string) => {
    if (basename(execPath).startsWith("deno")) return [];
    const output = await new Deno.Command(execPath, {
      args: [
        "run",
        "history",
        "--active",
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
    if (!output.success) return [];
    return activeRunsFrom(
      JSON.parse(new TextDecoder().decode(output.stdout)),
      now(),
    );
  };
  return {
    // a query still running is shared, so slow queries never pile up
    runs: (workspacePath) => {
      if (stop.signal.aborted) return Promise.resolve([]);
      const hit = cache.get(workspacePath);
      if (hit && (hit.done === null || now() - hit.done < FRESH_FOR_MS)) {
        return hit.runs;
      }
      const entry: {
        done: number | null;
        runs: Promise<WorkspaceActiveRun[]>;
      } = { done: null, runs: Promise.resolve([]) };
      entry.runs = run(workspacePath).catch(() => []).then((runs) => {
        entry.done = now();
        return runs;
      });
      cache.set(workspacePath, entry);
      return entry.runs;
    },
    close: async () => {
      stop.abort();
      await Promise.allSettled([...cache.values()].map((e) => e.runs));
    },
  };
}
