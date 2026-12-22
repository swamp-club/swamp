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

import type { TimelineBucket } from "../client/run_summary.ts";

export const EXECUTION_KINDS = ["workflow", "behavior"] as const;
export type ExecutionKind = typeof EXECUTION_KINDS[number];

export interface WorkflowExecution {
  kind: "workflow";
  runId: string;
  workflowName: string;
  status: string;
  startedAt?: string;
  durationMs?: number;
  triggerSource?: string;
  stepProgress?: { completed: number; total: number };
  failedStep?: string;
  failureReason?: string;
}

/** A behavior run on its own, not as a workflow's step. */
export interface BehaviorExecution {
  kind: "behavior";
  runId: string;
  /** Absent once the behavior is deleted. */
  modelName?: string;
  type: string;
  methodName: string;
  status: string;
  startedAt: string;
  durationMs?: number;
}

export type Execution = WorkflowExecution | BehaviorExecution;

export interface ExecutionCounts {
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  running: number;
  suspended: number;
  durationMs: number;
}

/** The `data` of serve's `execution.search`. */
export interface ExecutionData {
  results: Execution[];
  totals: ExecutionCounts;
  timeline?: TimelineBucket[];
}

export interface ExecutionQuery {
  kinds: readonly ExecutionKind[];
  limit: number;
  offset?: number;
  query?: string;
  statuses?: readonly string[];
  sources?: readonly string[];
  /** Null sends no workflow filter. */
  workflows?: readonly string[] | null;
  since?: string;
  until?: string;
  timeline?: boolean;
}

const MAX_QUERY_LENGTH = 256;

export function executionPayload(q: ExecutionQuery): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    kinds: [...q.kinds],
    limit: q.limit,
  };
  const query = q.query?.trim().slice(0, MAX_QUERY_LENGTH);
  if (q.offset) payload.offset = q.offset;
  if (query) payload.query = query;
  if (q.statuses?.length) payload.statuses = [...q.statuses];
  if (q.sources?.length) payload.triggerSources = [...q.sources];
  if (q.workflows) payload.workflows = [...q.workflows];
  if (q.since) payload.since = q.since;
  if (q.until) payload.until = q.until;
  if (q.timeline) payload.timeline = true;
  return payload;
}

/** Why serve's answer may lack behavior runs; null when it has them all. */
export function behaviorRunsPending(
  payload: unknown,
): "loading" | "refreshing" | null {
  const state = (payload as { behaviorRuns?: unknown } | null)?.behaviorRuns;
  return state === "loading" || state === "refreshing" ? state : null;
}

export interface LiveRun {
  runId: string;
  kind: string;
  resourceName: string;
  methodName?: string;
  durationMs: number;
}

export function liveBehaviorRuns<T extends LiveRun>(
  activeRuns: readonly T[] | undefined,
): T[] {
  return (activeRuns ?? []).filter((run) => run.kind === "method-run");
}

/** The live runs to list above the recorded ones, never the same run twice. */
export function unrecordedRuns<T extends LiveRun>(
  live: readonly T[],
  recorded: readonly { runId: string }[],
  query: string,
): T[] {
  const ids = new Set(recorded.map((run) => run.runId));
  const needle = query.trim().toLowerCase();
  return live.filter((run) =>
    !ids.has(run.runId) &&
    (needle === "" || run.resourceName.toLowerCase().includes(needle) ||
      (run.methodName ?? "").toLowerCase().includes(needle))
  );
}

/** Runs of `previous` that stopped being live, kept until serve lists them. */
export function endedRuns<T extends LiveRun>(
  previous: readonly T[],
  current: readonly { runId: string }[],
): T[] {
  const ids = new Set(current.map((run) => run.runId));
  return previous.filter((run) => !ids.has(run.runId));
}
