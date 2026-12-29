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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import type { MouseEvent, ReactNode } from "react";
import type {
  BehaviorExecution,
  Execution,
  ExecutionKind,
  LiveRun,
  WorkflowExecution,
} from "../lib/executions.ts";
import {
  formatAbsoluteTime,
  formatDuration,
  formatRelativeTime,
  formatShortDateTime,
} from "../lib/format.ts";
import { FailureLink } from "./FailureLink.tsx";
import { RouteLink } from "./RouteLink.tsx";
import type { SkeletonColumn } from "./Skeleton.tsx";
import { StatusPill } from "./StatusPill.tsx";
import { TriggerBadge } from "./TriggerBadge.tsx";

/** Columns only one type of run fills show only when that type is listed. */
export function executionColumns(
  kinds: readonly ExecutionKind[],
  history: boolean,
): SkeletonColumn[] {
  const workflows = kinds.includes("workflow");
  const behaviors = kinds.includes("behavior");
  return [
    { header: "Run", cell: "mono" },
    ...(workflows && behaviors
      ? [{ header: "Type", cell: 56 } as SkeletonColumn]
      : []),
    {
      header: workflows ? behaviors ? "Name" : "Workflow" : "Behavior",
    },
    { header: "Status", cell: "pill" },
    ...(workflows
      ? [{ header: "Started by", cell: 56 } as SkeletonColumn]
      : []),
    ...(history
      ? [{ header: "Recent runs", cell: "strip" } as SkeletonColumn]
      : []),
    { header: "Duration", cell: 48 },
    ...(workflows ? [{ header: "Steps", cell: 32 } as SkeletonColumn] : []),
    { header: "Started", cell: 96 },
  ];
}

export function BehaviorName(
  { name, method, type }: { name?: string; method?: string; type?: string },
) {
  const detail = [method, type].filter(Boolean).join(" · ");
  return (
    <>
      {name
        ? (
          <RouteLink
            className="exec-workflow-link"
            title={name}
            to={{ view: "models", detail: { kind: "model", modelName: name } }}
          >
            {name}
          </RouteLink>
        )
        : <span className="exec-muted">Deleted behavior</span>}
      {detail && <span className="exec-type" title={detail}>{detail}</span>}
    </>
  );
}

function StartedCell({ startedAt }: { startedAt?: string }) {
  if (!startedAt) return <>—</>;
  return (
    <time
      className="exec-time"
      dateTime={startedAt}
      title={formatAbsoluteTime(startedAt)}
    >
      <span>{formatRelativeTime(startedAt)}</span>
      <span className="exec-muted">{formatShortDateTime(startedAt)}</span>
    </time>
  );
}

export function ExecutionTable(
  { runs, live, ended, columns, stale, historyOf, onOpenRun }: {
    runs: readonly Execution[];
    /** Behavior runs serve has not recorded yet, listed first. */
    live: readonly LiveRun[];
    ended: readonly LiveRun[];
    columns: readonly SkeletonColumn[];
    stale: boolean;
    historyOf: (run: WorkflowExecution) => ReactNode;
    onOpenRun?: (workflowName: string, runId: string) => void;
  },
) {
  const openRow = (
    e: MouseEvent<HTMLTableRowElement>,
    run: WorkflowExecution,
  ) => {
    // Links and buttons in the row handle their own clicks; a click on
    // selected text is a selection, not a navigation.
    if ((e.target as Element).closest("a, button")) return;
    if (globalThis.getSelection?.()?.toString()) return;
    onOpenRun?.(run.workflowName, run.runId);
  };
  const row = (cells: Record<string, ReactNode>) =>
    columns.map(({ header }) => (
      <td
        key={header}
        className={["Workflow", "Behavior", "Name"].includes(header)
          ? "exec-workflow"
          : header === "Recent runs"
          ? "exec-history"
          : ["Duration", "Steps"].includes(header)
          ? "mono exec-num"
          : undefined}
      >
        {header in cells ? cells[header] : cells.Name}
      </td>
    ));

  const workflowRow = (run: WorkflowExecution) => (
    <tr
      key={run.runId}
      className="exec-row"
      onClick={(e) => openRow(e, run)}
    >
      {row({
        Run: (
          <RouteLink
            className="mono exec-run-link"
            title={`Run ${run.runId}`}
            to={{
              view: "workflows",
              detail: {
                kind: "run",
                workflowName: run.workflowName,
                runId: run.runId,
              },
            }}
          >
            {run.runId.slice(0, 8)}
          </RouteLink>
        ),
        Type: <span className="exec-kind">Workflow</span>,
        Name: (
          <RouteLink
            className="exec-workflow-link"
            title={run.workflowName}
            to={{
              view: "workflows",
              detail: { kind: "workflow", workflowName: run.workflowName },
            }}
          >
            {run.workflowName}
          </RouteLink>
        ),
        Status: (
          <span className="exec-status">
            <StatusPill status={run.status} />
            {run.status === "failed" && (
              <FailureLink
                workflowName={run.workflowName}
                runId={run.runId}
              />
            )}
          </span>
        ),
        "Started by": <TriggerBadge trigger={run.triggerSource} />,
        "Recent runs": historyOf(run),
        Duration: formatDuration(run.durationMs),
        Steps: run.stepProgress
          ? `${run.stepProgress.completed}/${run.stepProgress.total}`
          : "—",
        Started: <StartedCell startedAt={run.startedAt} />,
      })}
    </tr>
  );

  const behaviorRow = (
    run: Pick<BehaviorExecution, "runId" | "modelName" | "durationMs"> & {
      methodName?: string;
      type?: string;
    },
    status: string,
    started: ReactNode,
    isLive: boolean,
  ) => (
    <tr key={run.runId} className={isLive ? "exec-live" : undefined}>
      {row({
        Run: (
          <span className="mono exec-num" title={`Run ${run.runId}`}>
            {run.runId.slice(0, 8)}
          </span>
        ),
        Type: <span className="exec-kind">Behavior</span>,
        Name: (
          <BehaviorName
            name={run.modelName}
            method={run.methodName}
            type={run.type}
          />
        ),
        Status: <StatusPill status={status} />,
        "Started by": <span className="exec-muted">—</span>,
        Duration: formatDuration(run.durationMs),
        Steps: "—",
        Started: started,
      })}
    </tr>
  );
  const unrecorded = (run: LiveRun, status: string, started: string) =>
    behaviorRow(
      { ...run, modelName: run.resourceName },
      status,
      <span className="exec-time">{started}</span>,
      true,
    );

  return (
    <div
      className={`table-wrap exec-table${stale ? " is-stale" : ""}`}
      aria-busy={stale}
    >
      <table className="data-table">
        <thead>
          <tr>
            {columns.map((c) => <th key={c.header} scope="col">{c.header}</th>)}
          </tr>
        </thead>
        <tbody>
          {live.map((run) => unrecorded(run, "running", "Running now"))}
          {ended.map((run) => unrecorded(run, "ended", "Just ended"))}
          {runs.map((run) =>
            run.kind === "workflow" ? workflowRow(run) : behaviorRow(
              run,
              run.status,
              <StartedCell startedAt={run.startedAt} />,
              false,
            )
          )}
        </tbody>
      </table>
    </div>
  );
}
