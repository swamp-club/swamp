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

/** a swamp run in progress in a workspace, as the page shows it */
export interface WorkspaceActiveRun {
  readonly runKind: "model_method" | "workflow";
  readonly modelType: string | null;
  readonly methodName: string | null;
  readonly workflowName: string | null;
  /** how long it has run, on the server's clock, when it was read */
  readonly elapsedMs: number;
}

/**
 * The running, live rows of `swamp run history --active --json`, newest
 * first; anything else in the answer is dropped.
 */
export function activeRunsFrom(
  parsed: unknown,
  now: number,
): WorkspaceActiveRun[] {
  const rows = typeof parsed === "object" && parsed !== null &&
      "runs" in parsed && Array.isArray(parsed.runs)
    ? parsed.runs as unknown[]
    : [];
  const runs: Array<WorkspaceActiveRun & { startedAt: number }> = [];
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
      elapsedMs: Math.max(0, now - startedAt),
      startedAt,
    });
  }
  runs.sort((a, b) => b.startedAt - a.startedAt);
  return runs.map(({ startedAt: _startedAt, ...run }) => run);
}
