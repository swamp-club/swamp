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

import { useCallback, useEffect, useMemo, useState } from "react";
import { extractObject, extractTotal } from "../client/extract.ts";
import type { HealthSnapshot } from "../client/useHealthStream.ts";
import {
  useExecutionKinds,
  useExecutions,
  useLiveBehaviorRuns,
} from "../client/useExecutions.ts";
import { useWorkflowCatalog } from "../client/useWorkflowCatalog.ts";
import { useKeepPrevious } from "../client/useKeepPrevious.ts";
import { summariesByName, useRunSummary } from "../client/run_summary.ts";
import { useTimeRange } from "../client/time_range.ts";
import { useQueryList } from "../client/useQueryState.ts";
import { ExecutionKindToggles } from "../components/ExecutionKindToggles.tsx";
import {
  executionColumns,
  ExecutionTable,
} from "../components/ExecutionTable.tsx";
import { RefreshButton } from "../components/RefreshButton.tsx";
import { rangePhrase } from "./range_phrase.ts";
import { Pager } from "../components/Pager.tsx";
import { RunHistoryBar } from "../components/RunHistoryBar.tsx";
import { type Stat, StatPills } from "../components/StatPills.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { useWorkflowFilter, workflowFacets } from "../components/FilterBar.tsx";
import { SearchBar } from "../components/SearchBar.tsx";
import {
  SkeletonPills,
  SkeletonRunHistory,
  SkeletonTable,
} from "../components/Skeleton.tsx";
import {
  type ExecutionData,
  unrecordedRuns,
  type WorkflowExecution,
} from "../lib/executions.ts";
import { EMPTY_FILTER, isFilterActive } from "../lib/workflow_facets.ts";
import {
  isRunSource,
  isRunStatus,
  RUN_SOURCE_LABELS,
  RUN_SOURCES,
  RUN_STATUSES,
  runSearchWindow,
  splitWorkflowFilter,
  statusCounts,
  totalsOfWorkflows,
  workflowNamesForFilter,
} from "../lib/run_filters.ts";
import { formatCount, formatDuration } from "../lib/format.ts";
import "../styles/executions.css";

interface ExecutionsProps {
  /** Serve's live health snapshot: schedules and webhooks for the filters. */
  health?: HealthSnapshot | null;
  onOpenRun?: (workflowName: string, runId?: string) => void;
}

const PAGE_SIZE = 25;
const HISTORY_SLOTS = 12;
const QUERY_DELAY_MS = 250;

const STATUS_LABELS: Record<(typeof RUN_STATUSES)[number], string> = {
  succeeded: "Succeeded",
  failed: "Failed",
  running: "Running",
  suspended: "Suspended",
  cancelled: "Cancelled",
};

function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), QUERY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

export function Executions({ health, onOpenRun }: ExecutionsProps) {
  const [kinds, toggleKind] = useExecutionKinds();
  const workflowsOn = kinds.includes("workflow");
  const behaviorsOn = kinds.includes("behavior");
  const catalog = useWorkflowCatalog(health ?? null);
  const [filter, setFilter] = useWorkflowFilter();
  const [rawStatuses, setStatuses] = useQueryList("status");
  const [rawSources, setSources] = useQueryList("source");
  const statuses = useMemo(
    () => rawStatuses.filter(isRunStatus),
    [rawStatuses],
  );
  const sources = useMemo(
    () => rawSources.filter(isRunSource),
    [rawSources],
  );
  const { range } = useTimeRange();
  const searchWindow = runSearchWindow(range);

  // Behaviors have no prefix, trigger, webhook or source, so choosing one
  // lists workflows alone. With them listed, serve matches the text itself.
  const workflowOnlyFilter = workflowsOn &&
    (isFilterActive({ ...filter, query: "" }) || sources.length > 0);
  const listsBehaviors = behaviorsOn && !workflowOnlyFilter;
  const text = useSettled(filter.query);
  const query = listsBehaviors ? text : "";

  // Runs are paged on the server, so the workflow filter becomes the exact
  // workflow names it selects. Until the catalog is in, a filter cannot be
  // resolved and nothing is requested.
  const workflowFilterActive = !listsBehaviors && isFilterActive(filter);
  const resolvingFilter = workflowFilterActive && catalog.loading;
  const workflowNames = useMemo(
    () =>
      resolvingFilter || !workflowFilterActive
        ? null
        : workflowNamesForFilter(catalog.workflows, filter, catalog.facetsOf),
    [
      resolvingFilter,
      workflowFilterActive,
      catalog.workflows,
      catalog.facetsOf,
      filter,
    ],
  );
  const matchesNoWorkflow = workflowNames !== null &&
    workflowNames.length === 0;
  // Past serve's cap on a `workflows` filter, rows are filtered here.
  const { server: serverNames, local: localNames } = useMemo(
    () => splitWorkflowFilter(workflowNames),
    [workflowNames],
  );
  const enabled = !resolvingFilter && !matchesNoWorkflow;

  // Any change to what is listed starts again at the first page. Keyed on
  // the chosen range, not its resolved bounds, which move every minute.
  const filterKey = JSON.stringify([
    kinds,
    query,
    workflowNames,
    statuses,
    sources,
    range,
  ]);
  const [paging, setPaging] = useState({ key: filterKey, page: 0 });
  const page = paging.key === filterKey ? paging.page : 0;
  const setPage = useCallback(
    (next: number) => setPaging({ key: filterKey, page: next }),
    [filterKey],
  );

  const search = useExecutions({
    kinds: listsBehaviors ? kinds : ["workflow"],
    offset: page * PAGE_SIZE,
    limit: PAGE_SIZE,
    query,
    statuses,
    sources: workflowsOn ? sources : [],
    workflows: serverNames,
    ...searchWindow,
  }, { enabled });
  // A new page or filter keeps the rows on screen (dimmed) until the
  // reply lands, instead of flashing an empty table.
  const shown = useKeepPrevious(search.data, !enabled);
  const executions = extractObject<ExecutionData>(shown);
  const pageRuns = useMemo(() => executions?.results ?? [], [executions]);
  const runs = useMemo(
    () =>
      localNames
        ? pageRuns.filter((r) =>
          r.kind === "workflow" && localNames.has(r.workflowName)
        )
        : pageRuns,
    [pageRuns, localNames],
  );
  const total = extractTotal(shown) ?? pageRuns.length;
  const refreshing = search.loading && shown !== null;

  // Every status in the same filters and time range, counted by serve with
  // the page. A filter applied here is counted here too.
  const localTotals = useRunSummary(
    sources.length > 0 ? { triggerSources: [...sources] } : {},
    { enabled: enabled && localNames !== null },
  );
  const totals = localNames
    ? localTotals.summary &&
      totalsOfWorkflows(localTotals.summary.workflows, localNames)
    : executions?.totals ?? null;

  const { live, ended } = useLiveBehaviorRuns(health, search.data);
  const firstPage = listsBehaviors && page === 0;
  const liveRows = firstPage &&
      (statuses.length === 0 || statuses.includes("running"))
    ? unrecordedRuns(live, runs, query)
    : [];
  const endedRows = firstPage && statuses.length === 0
    ? unrecordedRuns(ended, runs, query)
    : [];

  // Recent runs of the workflows on this page, one strip per row.
  const pageWorkflows = useMemo(
    () =>
      behaviorsOn ? [] : [
        ...new Set(
          runs.flatMap((r) => r.kind === "workflow" ? [r.workflowName] : []),
        ),
      ].sort(),
    [runs, behaviorsOn],
  );
  const historyRequest = useRunSummary(
    { workflows: pageWorkflows, recentLimit: HISTORY_SLOTS },
    { enabled: pageWorkflows.length > 0 },
  );
  const history = summariesByName(useKeepPrevious(historyRequest.summary));
  const showHistory = !behaviorsOn && !historyRequest.error;
  const columns = executionColumns(kinds, showHistory);
  const historyOf = (run: WorkflowExecution) => {
    const recent = history.get(run.workflowName)?.recent;
    if (recent) {
      return (
        <RunHistoryBar
          runs={recent}
          workflowName={run.workflowName}
          slots={HISTORY_SLOTS}
          height={12}
          currentRunId={run.runId}
          noun={`runs of ${run.workflowName}`}
        />
      );
    }
    return historyRequest.loading
      ? <SkeletonRunHistory slots={HISTORY_SLOTS} height={12} />
      : null;
  };

  const refreshAll = useCallback(() => {
    search.refetch();
    localTotals.refetch();
    historyRequest.refetch();
  }, [search.refetch, localTotals.refetch, historyRequest.refetch]);

  const anyFilter = isFilterActive(filter) || statuses.length > 0 ||
    sources.length > 0;
  const clearAll = () => {
    setFilter(EMPTY_FILTER);
    setStatuses([]);
    setSources([]);
  };

  const running = (totals?.running ?? 0) + (listsBehaviors ? live.length : 0);
  const stats: Stat[] | null = totals
    ? [
      {
        label: "executions",
        value: formatCount(totals.runs),
      },
      {
        label: "passed",
        value: formatCount(totals.succeeded),
        tone: "success",
      },
      {
        label: "failed",
        value: formatCount(totals.failed),
        tone: totals.failed > 0 ? "danger" : "neutral",
      },
      {
        label: "running",
        value: formatCount(running),
        tone: running > 0 ? "running" : "neutral",
      },
      {
        label: "total time",
        value: formatDuration(totals.durationMs),
        title: "Summed duration of finished runs",
      },
    ]
    : null;

  let body;
  if (search.error && shown === null) {
    body = (
      <EmptyState
        title="Couldn't load executions"
        action={
          <button type="button" className="btn-sm" onClick={refreshAll}>
            Try again
          </button>
        }
      >
        {search.error}
      </EmptyState>
    );
  } else if (matchesNoWorkflow) {
    body = (
      <EmptyState
        title="No workflows match these filters"
        action={
          <button type="button" className="btn-sm" onClick={clearAll}>
            Clear filters
          </button>
        }
      >
        Executions are listed for the workflows the search and filters select.
      </EmptyState>
    );
  } else if (shown === null) {
    body = (
      <SkeletonTable
        columns={columns}
        rows={PAGE_SIZE / 2}
        label="Loading executions"
      />
    );
  } else if (runs.length === 0 && pageRuns.length > 0) {
    body = (
      <EmptyState title="No matching executions on this page">
        This filter selects too many workflows to send to serve, so it is
        applied to each page of runs here. Try the next page, or narrow the
        filter.
      </EmptyState>
    );
  } else if (runs.length + liveRows.length + endedRows.length === 0) {
    body = anyFilter
      ? (
        <EmptyState
          title="No executions match these filters"
          action={
            <button type="button" className="btn-sm" onClick={clearAll}>
              Clear filters
            </button>
          }
        >
          Nothing ran {rangePhrase(range)}{" "}
          that matches. Widen the time range or clear the filters.
        </EmptyState>
      )
      : (
        <EmptyState title={`No executions ${rangePhrase(range)}`}>
          {search.pending === "loading"
            ? "Behavior runs are still being read and will appear here shortly."
            : "Runs appear here as workflows and behaviors start."}
        </EmptyState>
      );
  } else {
    body = (
      <ExecutionTable
        runs={runs}
        live={liveRows}
        ended={endedRows}
        columns={columns}
        stale={refreshing}
        historyOf={historyOf}
        onOpenRun={onOpenRun}
      />
    );
  }

  const statusTotals = statusCounts(totals);
  return (
    <div className="executions-page">
      <div className="page-header">
        <div className="exec-title">
          <h1>Executions</h1>
          <ExecutionKindToggles kinds={kinds} onToggle={toggleKind} />
        </div>
        <div className="header-right">
          {stats
            ? <StatPills stats={stats} label="Executions summary" />
            : (search.loading || resolvingFilter) && (
              <SkeletonPills
                count={5}
              />
            )}
        </div>
      </div>

      <SearchBar
        query={filter.query}
        onQuery={(next) => setFilter({ ...filter, query: next })}
        placeholder="Search runs by name or filter by status…"
        shown={workflowNames?.length}
        total={workflowNames ? catalog.workflows.length : undefined}
        noun="workflows"
        onClear={clearAll}
        facets={[
          ...(workflowsOn
            ? workflowFacets(
              filter,
              setFilter,
              catalog.prefixes,
              catalog.webhookRoutes,
            )
            : []),
          {
            key: "status",
            label: "Status",
            description: "How the run ended, or that it's still going",
            values: RUN_STATUSES.map((st) => ({
              value: st,
              label: STATUS_LABELS[st],
              hint: statusTotals ? formatCount(statusTotals[st]) : undefined,
            })),
            selected: statuses,
            onSelect: setStatuses,
          },
          ...(workflowsOn
            ? [{
              key: "started",
              label: "Started by",
              description:
                "What started the run: schedule, webhook, API or CLI",
              values: RUN_SOURCES.map((src) => ({
                value: src,
                label: RUN_SOURCE_LABELS[src],
              })),
              selected: sources,
              onSelect: setSources,
            }]
            : []),
        ]}
      />

      <div className="panel">
        <div className="exec-toolbar">
          <span className="exec-muted exec-scope" role="status">
            {behaviorsOn && !listsBehaviors
              ? "Behavior runs are hidden: a chosen filter applies to workflows only."
              : listsBehaviors && search.pending === "loading"
              ? "Older behavior runs are still loading, so totals will rise…"
              : null}
          </span>
          <div className="exec-toolbar-right">
            {refreshing && (
              <span className="exec-updating" role="status">
                Updating…
              </span>
            )}
            <RefreshButton
              onClick={refreshAll}
              disabled={!enabled || search.loading}
            />
          </div>
        </div>
        {refreshing && <div className="exec-progress" aria-hidden="true" />}
        {body}
        {localNames && pageRuns.length > 0 && (
          <p className="exec-local-note">
            Filtered on this page: the filter selects more than 1,000 workflows,
            so pages may hold fewer rows.
          </p>
        )}
        {pageRuns.length > 0 && !matchesNoWorkflow && (
          <Pager
            page={page}
            pageSize={PAGE_SIZE}
            total={total}
            onPageChange={setPage}
          />
        )}
      </div>
    </div>
  );
}
