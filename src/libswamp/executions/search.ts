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

import type {
  DirectRun,
  DirectRunGroup,
  DirectRuns,
  DirectRunsState,
} from "../../domain/models/direct_run.ts";
import { TimeSlice } from "../../infrastructure/persistence/scan_permits.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import { type SwampError, validationFailed } from "../errors.ts";
import { parseInstant } from "../models/output_search.ts";
import type { ModelUsageOutputGroup } from "../models/usage_summary.ts";
import {
  pageOfSelection,
  runDuration,
  type RunStatusBucket,
  runStatusBucket,
  selectWorkflowRuns,
  type WorkflowRunSearchDeps,
} from "../workflows/run_search.ts";

export const EXECUTION_SEARCH_MAX_LIMIT = 100;
const DEFAULT_LIMIT = 25;
const HOUR_MS = 60 * 60 * 1000;

export const ExecutionKinds = ["workflow", "behavior"] as const;
export type ExecutionKind = typeof ExecutionKinds[number];

const STATUS_BUCKETS: readonly RunStatusBucket[] = [
  "succeeded",
  "failed",
  "cancelled",
  "running",
  "suspended",
];

export interface WorkflowExecution {
  kind: "workflow";
  runId: string;
  workflowId: string;
  workflowName: string;
  status: string;
  startedAt?: string;
  durationMs?: number;
  triggerSource?: string;
  stepProgress?: { completed: number; total: number };
  failedStep?: string;
  failureReason?: string;
}

/** a behavior run on its own, not as a workflow's step */
export interface BehaviorExecution {
  kind: "behavior";
  /** the run's output id, which a live run is tracked under too */
  runId: string;
  definitionId: string;
  /** absent once the behavior is deleted */
  modelName?: string;
  type: string;
  methodName: string;
  status: string;
  startedAt: string;
  durationMs?: number;
}

export type ExecutionSearchItem = WorkflowExecution | BehaviorExecution;

export interface ExecutionTotals {
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  running: number;
  suspended: number;
  /** finished runs only */
  durationMs: number;
}

export interface ExecutionTimelineBucket {
  /** top of the UTC hour */
  start: string;
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

export interface ExecutionSearchCompleted {
  kind: "completed";
  data: {
    results: ExecutionSearchItem[];
    /** every status, whatever `statuses` asks for */
    totals: ExecutionTotals;
    timeline?: ExecutionTimelineBucket[];
  };
  /** the runs the pages list: `totals.runs` narrowed by `statuses` */
  total: number;
  since?: string;
  oldestStartedAt?: string;
  /**
   * loading: the window's older behavior runs are not read yet, so counts are
   * low; refreshing: the newest may be missing. Absent when neither.
   */
  behaviorRuns?: Exclude<DirectRunsState, "current">;
}

export type ExecutionSearchEvent =
  | { kind: "resolving" }
  | ExecutionSearchCompleted
  | { kind: "error"; error: SwampError };

export interface ExecutionSearchDeps {
  workflows: Pick<
    WorkflowRunSearchDeps,
    "findAllWorkflows" | "runIndexOf" | "isReadable"
  >;
  /** newest first; those from sinceMs on are what the answer needs */
  directRuns(sinceMs?: number): Promise<DirectRuns>;
  /** in the order asked, undefined for a definition no longer there */
  resolveModelNames(
    keys: readonly DirectRunGroup[],
  ): Promise<ReadonlyArray<string | undefined>>;
  definitionNameById(id: string): Promise<string | undefined>;
  /** without it every direct run is readable, and unlisted ones go unnamed */
  isReadable?(group: ModelUsageOutputGroup): Promise<boolean>;
}

export interface ExecutionSearchInput {
  /** absent or empty asks for both */
  kinds?: readonly string[];
  /** contained in a run's id or status, or what it ran, ignoring case */
  query?: string;
  since?: string;
  until?: string;
  statuses?: readonly string[];
  /** either of these leaves behavior runs out, which have neither */
  workflows?: readonly string[];
  triggerSources?: readonly string[];
  offset?: number;
  /** 0 asks for the counts alone */
  limit?: number;
  timeline?: boolean;
}

class Counter {
  readonly totals: ExecutionTotals = {
    runs: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    running: 0,
    suspended: 0,
    durationMs: 0,
  };
  oldestMs: number | undefined;
  readonly #hours: Map<number, ExecutionTimelineBucket> | undefined;

  constructor(timeline: boolean) {
    this.#hours = timeline ? new Map() : undefined;
  }

  add(
    bucket: RunStatusBucket | undefined,
    startMs: number | undefined,
    durationMs: number | undefined,
  ): void {
    const finished = bucket === "succeeded" || bucket === "failed" ||
      bucket === "cancelled";
    this.totals.runs++;
    if (bucket !== undefined) this.totals[bucket]++;
    if (finished) this.totals.durationMs += durationMs ?? 0;
    if (startMs === undefined) return;
    if (this.oldestMs === undefined || startMs < this.oldestMs) {
      this.oldestMs = startMs;
    }
    if (this.#hours === undefined) return;
    const hour = Math.floor(startMs / HOUR_MS) * HOUR_MS;
    let slot = this.#hours.get(hour);
    if (slot === undefined) {
      slot = {
        start: new Date(hour).toISOString(),
        runs: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
      };
      this.#hours.set(hour, slot);
    }
    slot.runs++;
    if (finished) slot[bucket]++;
  }

  timeline(): ExecutionTimelineBucket[] | undefined {
    return this.#hours && [...this.#hours.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, slot]) => slot);
  }
}

/** the first run started before ms, in a list newest first */
function firstStartedBefore(
  runs: readonly DirectRun[],
  ms: number | undefined,
  otherwise: number,
): number {
  if (ms === undefined) return otherwise;
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (runs[mid].startedMs < ms) high = mid;
    else low = mid + 1;
  }
  return low;
}

async function runNames(
  deps: ExecutionSearchDeps,
  groups: readonly DirectRunGroup[],
): Promise<Map<DirectRunGroup, string | undefined>> {
  const names = await deps.resolveModelNames(groups);
  const slice = new TimeSlice();
  const named = new Map<DirectRunGroup, string | undefined>();
  for (let i = 0; i < groups.length; i++) {
    if (slice.over) await slice.next();
    named.set(groups[i], names[i]);
  }
  return named;
}

/** a behavior whose type changed is still named, as its other listings do */
async function shownName(
  deps: ExecutionSearchDeps,
  group: DirectRunGroup,
  names: ReadonlyMap<DirectRunGroup, string | undefined>,
): Promise<string | undefined> {
  return names.get(group) ?? await deps.definitionNameById(group.definitionId);
}

/** the window's readable runs that match the query, each counted */
async function selectDirectRuns(
  deps: ExecutionSearchDeps,
  runs: readonly DirectRun[],
  needle: string,
  counter: Counter,
): Promise<DirectRun[]> {
  const slice = new TimeSlice();
  const groups = new Set<DirectRunGroup>();
  if (deps.isReadable !== undefined || needle !== "") {
    for (const run of runs) {
      if (slice.over) await slice.next();
      groups.add(run.group);
    }
  }
  const names = await runNames(deps, [...groups]);
  const denied = new Set<DirectRunGroup>();
  const matching = new Set<DirectRunGroup>();
  for (const group of groups) {
    if (slice.over) await slice.next();
    const readable = deps.isReadable === undefined || await deps.isReadable({
      type: group.type.normalized,
      definitionId: group.definitionId,
      methodName: group.methodName,
      modelName: names.get(group),
    });
    if (!readable) {
      denied.add(group);
      continue;
    }
    if (needle === "") continue;
    const texts = [
      await shownName(deps, group, names) ?? "",
      group.type.normalized,
      group.methodName,
    ];
    if (texts.some((text) => text.toLowerCase().includes(needle))) {
      matching.add(group);
    }
  }
  const kept: DirectRun[] = [];
  for (const run of runs) {
    if (slice.over) await slice.next();
    if (denied.has(run.group)) continue;
    if (
      needle !== "" && !matching.has(run.group) &&
      !run.id.toLowerCase().includes(needle) && !run.status.includes(needle)
    ) continue;
    counter.add(runStatusBucket(run.status), run.startedMs, run.durationMs);
    kept.push(run);
  }
  return kept;
}

function invalidInput(input: ExecutionSearchInput): SwampError | undefined {
  const { offset = 0, limit = DEFAULT_LIMIT } = input;
  if (
    !Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) ||
    limit < 0 || limit > EXECUTION_SEARCH_MAX_LIMIT
  ) {
    return validationFailed(
      `Invalid page: offset must be a non-negative integer and limit 0 to ${EXECUTION_SEARCH_MAX_LIMIT}`,
    );
  }
  for (
    const [field, values, known] of [
      ["kind", input.kinds, ExecutionKinds],
      ["status", input.statuses, STATUS_BUCKETS],
    ] as const
  ) {
    const unknown = (values ?? []).find((value) =>
      !(known as readonly string[]).includes(value)
    );
    if (unknown !== undefined) {
      return validationFailed(
        `Invalid ${field}: ${unknown} is not one of ${known.join(", ")}`,
      );
    }
  }
  return undefined;
}

/** one page of workflow and direct behavior runs, newest first, with counts */
export async function* executionSearch(
  _ctx: LibSwampContext,
  deps: ExecutionSearchDeps,
  input: ExecutionSearchInput,
): AsyncGenerator<ExecutionSearchEvent> {
  yield* withGeneratorSpan(
    "swamp.execution.search",
    {},
    (async function* (): AsyncGenerator<ExecutionSearchEvent> {
      yield { kind: "resolving" };

      const invalid = invalidInput(input);
      if (invalid !== undefined) {
        yield { kind: "error", error: invalid };
        return;
      }
      const now = Date.now();
      const since = parseInstant("since", input.since, now);
      if (since !== undefined && !(since instanceof Date)) {
        yield { kind: "error", error: since };
        return;
      }
      const until = parseInstant("until", input.until, now);
      if (until !== undefined && !(until instanceof Date)) {
        yield { kind: "error", error: until };
        return;
      }
      const kinds = new Set(input.kinds?.length ? input.kinds : ExecutionKinds);
      const workflowsOnly = (input.workflows?.length ?? 0) > 0 ||
        (input.triggerSources?.length ?? 0) > 0;
      const needle = input.query?.trim().toLowerCase() ?? "";
      const wanted = new Set(input.statuses ?? []);
      const listed = (status: string) => {
        if (wanted.size === 0) return true;
        const bucket = runStatusBucket(status);
        return bucket !== undefined && wanted.has(bucket);
      };
      const counter = new Counter(input.timeline ?? false);

      let behaviorRuns: DirectRunsState = "current";
      let direct: DirectRun[] = [];
      if (kinds.has("behavior") && !workflowsOnly) {
        const { runs, state } = await deps.directRuns(
          since?.getTime(),
        );
        behaviorRuns = state;
        const window = runs.slice(
          firstStartedBefore(runs, until?.getTime(), 0),
          firstStartedBefore(runs, since?.getTime(), runs.length),
        );
        direct = (await selectDirectRuns(deps, window, needle, counter))
          .filter((run) => listed(run.status));
      }

      const groups = kinds.has("workflow")
        ? (await selectWorkflowRuns(
          deps.workflows,
          await deps.workflows.findAllWorkflows(),
          {
            sinceMs: since?.getTime(),
            untilMs: until?.getTime(),
            workflows: input.workflows ? [...input.workflows] : undefined,
            triggerSources: input.triggerSources
              ? [...input.triggerSources]
              : undefined,
            query: needle || undefined,
          },
        )).groups.map((group) => {
          for (const run of group.runs) {
            counter.add(
              runStatusBucket(run.summary.status),
              run.startMs,
              runDuration(run),
            );
          }
          return {
            ...group,
            runs: group.runs.filter((run) => listed(run.summary.status)),
          };
        })
        : [];

      const offset = input.offset ?? 0;
      const end = offset + (input.limit ?? DEFAULT_LIMIT);
      const total = direct.length +
        groups.reduce((sum, group) => sum + group.runs.length, 0);
      const workflowRuns = end > offset && offset < total
        ? pageOfSelection(groups, 0, end)
        : [];
      const page: Array<WorkflowExecution | DirectRun> = [];
      let w = 0;
      let d = 0;
      while (w + d < end && (w < workflowRuns.length || d < direct.length)) {
        const at = w + d;
        const run = workflowRuns[w]?.run;
        if (
          run !== undefined &&
          (d >= direct.length || (run.startMs ?? 0) >= direct[d].startedMs)
        ) {
          w++;
          if (at < offset) continue;
          const { summary } = run;
          const durationMs = runDuration(run);
          page.push({
            kind: "workflow",
            runId: summary.id,
            workflowId: summary.workflowId,
            workflowName: summary.workflowName,
            status: summary.status,
            ...(run.startedAt ? { startedAt: run.startedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(summary.triggerSource
              ? { triggerSource: summary.triggerSource }
              : {}),
            ...(summary.stepProgress
              ? { stepProgress: { ...summary.stepProgress } }
              : {}),
            ...(summary.failedStep ? { failedStep: summary.failedStep } : {}),
            ...(summary.failureReason
              ? { failureReason: summary.failureReason }
              : {}),
          });
        } else {
          const next = direct[d++];
          if (at >= offset) page.push(next);
        }
      }
      const names = await runNames(deps, [
        ...new Set(page.flatMap((run) => "group" in run ? [run.group] : [])),
      ]);
      const results: ExecutionSearchItem[] = [];
      for (const run of page) {
        if (!("group" in run)) {
          results.push(run);
          continue;
        }
        const modelName = await shownName(deps, run.group, names);
        results.push({
          kind: "behavior",
          runId: run.id,
          definitionId: run.group.definitionId,
          ...(modelName !== undefined ? { modelName } : {}),
          type: run.group.type.normalized,
          methodName: run.group.methodName,
          status: run.status,
          startedAt: new Date(run.startedMs).toISOString(),
          ...(run.durationMs !== undefined
            ? { durationMs: run.durationMs }
            : {}),
        });
      }

      const timeline = counter.timeline();
      yield {
        kind: "completed",
        data: {
          results,
          totals: counter.totals,
          ...(timeline ? { timeline } : {}),
        },
        total,
        ...(since ? { since: since.toISOString() } : {}),
        ...(since && counter.oldestMs !== undefined
          ? { oldestStartedAt: new Date(counter.oldestMs).toISOString() }
          : {}),
        ...(behaviorRuns !== "current" ? { behaviorRuns } : {}),
      };
    })(),
  );
}
