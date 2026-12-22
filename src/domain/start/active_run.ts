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

export interface WorkspaceActiveRun {
  readonly runKind: "model_method" | "workflow";
  readonly modelType: string | null;
  readonly methodName: string | null;
  readonly workflowName: string | null;
  /** how long it has run, on the server's clock, when it was read */
  readonly elapsedMs: number;
}

/** a running run as read, before it is timed */
export interface ActiveRunRow extends Omit<WorkspaceActiveRun, "elapsedMs"> {
  readonly startedAt: number;
}

/**
 * The running, live rows of `swamp run history --active --json`, newest
 * first; anything else in the answer is dropped.
 */
export function activeRunRowsFrom(parsed: unknown): ActiveRunRow[] {
  const rows = typeof parsed === "object" && parsed !== null &&
      "runs" in parsed && Array.isArray(parsed.runs)
    ? parsed.runs as unknown[]
    : [];
  const runs: ActiveRunRow[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    if (r.status !== "running" || r.stale === true) continue;
    if (r.runKind !== "model_method" && r.runKind !== "workflow") continue;
    const startedAt = typeof r.startedAt === "string"
      ? Date.parse(r.startedAt)
      : NaN;
    if (Number.isNaN(startedAt)) continue;
    const text = (v: unknown) => typeof v === "string" && v !== "" ? v : null;
    runs.push({
      runKind: r.runKind,
      modelType: text(r.modelType),
      methodName: text(r.methodName),
      workflowName: text(r.workflowName),
      startedAt,
    });
  }
  return runs.sort((a, b) => b.startedAt - a.startedAt);
}

/** timed at `now`, so a read kept for a while still counts up */
export function timedRuns(
  rows: readonly ActiveRunRow[],
  now: number,
): WorkspaceActiveRun[] {
  return rows.map(({ startedAt, ...run }) => ({
    ...run,
    elapsedMs: Math.max(0, now - startedAt),
  }));
}

export function activeRunsFrom(
  parsed: unknown,
  now: number,
): WorkspaceActiveRun[] {
  return timedRuns(activeRunRowsFrom(parsed), now);
}
