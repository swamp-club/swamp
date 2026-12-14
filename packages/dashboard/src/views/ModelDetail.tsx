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

import * as yaml from "js-yaml";
import { useCallback, useEffect, useMemo } from "react";
import { useRequest } from "../client/useRequest.ts";
import { useModelOutputSearch } from "../client/model_outputs.ts";
import { extractArray, extractObject } from "../client/extract.ts";
import {
  describeTimeRange,
  useTimeBounds,
  useTimeRange,
} from "../client/time_range.ts";
import { CodeBlock } from "../components/CodeBlock.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { inspectKey, ModelDiagram } from "../components/ModelDiagram.tsx";
import { asNullableString, useQueryState } from "../client/useQueryState.ts";
import { ModelInspectPanel } from "./ModelInspectPanel.tsx";
import {
  inspectParam,
  type InspectTarget,
  parseInspect,
} from "./model_inspect.ts";
import { navigateTo } from "../hooks/useRouter.ts";
import { ModelDiagramSkeleton } from "../components/ModelDiagramSkeleton.tsx";
import {
  buildDiagramSpec,
  type ModelDataRow,
  type ModelInfo,
} from "../components/model_diagram_spec.ts";
import { RouteLink } from "../components/RouteLink.tsx";
import { RunHistoryBar } from "../components/RunHistoryBar.tsx";
import {
  Skeleton,
  SkeletonPanel,
  SkeletonRunHistory,
  SkeletonTable,
} from "../components/Skeleton.tsx";
import { StatusPill } from "../components/StatusPill.tsx";
import {
  formatAbsoluteTime,
  formatCount,
  formatDuration,
  formatRelativeTime,
} from "../lib/format.ts";
import { partitionModelData } from "./artifact_links.ts";
import { DATA_LIMIT, LinkPanel, SEARCH_FROM } from "./LinkPanel.tsx";
import {
  filterOutputs,
  type ModelOutput,
  outputPips,
  outputRunRoute,
} from "./model_executions.ts";
import "../styles/model-diagram.css";
import "../styles/models.css";

interface ModelDetailProps {
  modelName: string;
  onBack: () => void;
}

const STALE_TEXT: Record<string, string> = {
  upgradable: "Upgrade available",
  stranded: "Type missing",
  invalid: "Invalid",
  unknown: "Version unknown",
};

const EXECUTION_COLUMNS = [
  { header: "Method", cell: "mono" as const },
  { header: "Status", cell: "pill" as const },
  { header: "Duration", cell: 48 },
  { header: "Started", cell: 72 },
  { header: "Triggered by", cell: "40%" },
];

const keepRaw = (v: string | null): string | null => v;

/** An open popover closes on its own Escape, so the details panel waits its turn. */
function popoverOpen(): boolean {
  return document.querySelector(
    '[role="dialog"], [role="listbox"], .view-menu.is-open',
  ) !== null;
}

/** The diagram box for a target, in whichever orientation is showing. */
function visibleBox(key: string): HTMLElement | null {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) return null;
  const all = [...doc.querySelectorAll<HTMLElement>("[data-inspect]")]
    .filter((el) => el.getAttribute("data-inspect") === key);
  return all.find((el) => el.getClientRects().length > 0) ?? null;
}

export function ModelDetail({ modelName, onBack }: ModelDetailProps) {
  const [inspectRaw, setInspectRaw] = useQueryState<string | null>(
    "inspect",
    null,
    asNullableString,
    keepRaw,
  );
  const target = parseInspect(inspectRaw);
  const inspect = useCallback(
    (next: InspectTarget) => setInspectRaw(inspectParam(next)),
    [setInspectRaw],
  );
  const closeInspect = useCallback(() => {
    const key = inspectRaw;
    setInspectRaw(null);
    if (!key) return;
    // back to the box that opened it, once the panel has gone
    requestAnimationFrame(() => visibleBox(key)?.focus());
  }, [inspectRaw, setInspectRaw]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || popoverOpen()) return;
      // ahead of the page's own Escape, which would leave the behavior page
      e.preventDefault();
      e.stopPropagation();
      closeInspect();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [target, closeInspect]);

  const { range } = useTimeRange();
  const bounds = useTimeBounds();
  const outputSearch = useModelOutputSearch({
    model: modelName,
    limit: EXECUTION_LIMIT,
  });

  const { data, error, errorInfo, refetch } = useRequest(
    "model.get",
    { modelIdOrName: modelName },
  );
  const model = extractObject<ModelInfo>(data);
  const { data: searchData, error: dataError } = useRequest(
    "data.search",
    { model: modelName, limit: DATA_LIMIT },
  );
  const rows = useMemo(
    () => extractArray<ModelDataRow>(searchData),
    [searchData],
  );
  const { data: items, reports } = useMemo(
    () => partitionModelData(modelName, rows),
    [modelName, rows],
  );
  // The diagram's outputs and reports fall back to the model's data, so
  // it waits for that too rather than flashing "No outputs yet".
  const dataSettled = searchData !== null || dataError !== null;
  const spec = useMemo(
    () => (model && dataSettled ? buildDiagramSpec(model, rows) : null),
    [model, rows, dataSettled],
  );
  const outputs = useMemo(
    () =>
      outputSearch.data === null ? null : filterOutputs(
        extractArray<ModelOutput>(outputSearch.data),
        { modelName, modelId: model?.id, ...bounds },
      ),
    [outputSearch.data, modelName, model?.id, bounds],
  );

  const stale = model?.staleness && model.staleness !== "current"
    ? STALE_TEXT[model.staleness] ?? model.staleness
    : null;

  return (
    <>
      <div className="page-header model-header">
        <div className="model-title">
          <button type="button" className="back-button" onClick={onBack}>
            &larr; Back
          </button>
          <div className="model-title-text">
            <h1>{modelName}</h1>
            <div className="model-subtitle">
              {model
                ? (
                  <>
                    <span className="mono">{model.type}</span>
                    {model.version !== undefined && (
                      <span className="model-badge">v{model.version}</span>
                    )}
                    {stale && (
                      <span
                        className="model-badge tone-warning"
                        title={model.typeVersion && model.currentTypeVersion
                          ? `Written for ${model.typeVersion}; current type is ${model.currentTypeVersion}`
                          : undefined}
                      >
                        {stale}
                      </span>
                    )}
                  </>
                )
                : !error && <Skeleton width={160} height={12} />}
            </div>
          </div>
        </div>
      </div>

      {error
        ? (
          <div className="panel">
            <EmptyState
              title={errorInfo?.code === "not_found"
                ? `Behavior "${modelName}" was not found`
                : "Couldn't load this behavior"}
              action={
                <span className="model-error-actions">
                  <button type="button" className="btn-sm" onClick={refetch}>
                    Retry
                  </button>
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() => navigateTo({ view: "models", detail: null })}
                  >
                    Back to behaviors
                  </button>
                </span>
              }
            >
              {error}
            </EmptyState>
          </div>
        )
        : !model || !spec
        ? <ModelDetailSkeleton />
        : (
          <>
            <section className="panel model-diagram-panel">
              <div className="panel-header">
                <h2 className="panel-title">Inputs and outputs</h2>
                {items.length >= SEARCH_FROM && (
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() => focusDataFilter()}
                  >
                    Search {formatCount(items.length)} saved items
                  </button>
                )}
              </div>
              <div
                className={`model-diagram-body${target ? " has-inspect" : ""}`}
              >
                <ModelDiagram
                  spec={spec}
                  onNavigate={navigateTo}
                  onInspect={inspect}
                  selected={target
                    ? inspectKey({ kind: target.kind, name: target.name })
                    : null}
                />
                {target && (
                  <ModelInspectPanel
                    model={model}
                    target={target}
                    outputs={outputs}
                    rangeText={describeTimeRange(range)}
                    onClose={closeInspect}
                    onInspect={inspect}
                  />
                )}
              </div>
            </section>

            <ModelExecutions
              modelName={modelName}
              modelId={model.id}
              search={outputSearch}
            />

            {(reports.length > 0 || items.length > 0) && (
              <div className="panels-grid model-section">
                <LinkPanel title="Reports" links={reports} />
                <LinkPanel
                  title="Saved items"
                  links={items}
                  filterId={DATA_FILTER_ID}
                  capped={rows.length >= DATA_LIMIT}
                />
              </div>
            )}

            <section className="panel model-section">
              <div className="panel-header">
                <h2 className="panel-title">Definition</h2>
                <span className="panel-count">{model.type}</span>
              </div>
              <CodeBlock
                code={model.definition ??
                  yaml.dump(model, { lineWidth: -1, noRefs: true })}
                language="yaml"
              />
            </section>
          </>
        )}
    </>
  );
}

function ModelDetailSkeleton() {
  return (
    <>
      <section className="panel model-diagram-panel">
        <div className="panel-header">
          <h2 className="panel-title">Inputs and outputs</h2>
        </div>
        <ModelDiagramSkeleton />
      </section>
      <section className="panel model-section">
        <div className="panel-header">
          <h2 className="panel-title">Runs</h2>
        </div>
        <div className="model-exec-summary">
          <SkeletonRunHistory slots={40} height={18} />
        </div>
        <SkeletonTable
          columns={EXECUTION_COLUMNS}
          rows={5}
          label="Loading executions"
        />
      </section>
      <div className="panels-grid model-section">
        <SkeletonPanel title="Reports" rows={2} label="Loading reports" />
        <SkeletonPanel title="Saved items" rows={3} label="Loading data" />
      </div>
    </>
  );
}

function TriggeredBy({ output }: { output: ModelOutput }) {
  const to = outputRunRoute(output);
  if (to && output.workflowName) {
    return (
      <RouteLink to={to} title={`Open run ${output.workflowRunId}`}>
        {output.workflowName}
        {output.stepName && (
          <span className="model-exec-step">› {output.stepName}</span>
        )}
      </RouteLink>
    );
  }
  if (output.triggeredBy === "workflow") {
    return <span className="model-muted">workflow</span>;
  }
  return <span className="model-muted">{output.triggeredBy ?? "manual"}</span>;
}

const RECENT_ROWS = 10;
/** Executions asked for; a full page means there may be more in range. */
const EXECUTION_LIMIT = 200;
const PIP_SLOTS = 40;

/** The model's recent method runs within the dashboard time range. */
export function ModelExecutions(
  { modelName, modelId, search }: {
    modelName: string;
    modelId?: string;
    /** The page's `model.output.search`, shared with the details panel. */
    search: ReturnType<typeof useModelOutputSearch>;
  },
) {
  const bounds = useTimeBounds();
  const { range } = useTimeRange();
  const { data, error, refetch } = search;
  const outputs = useMemo(
    () =>
      filterOutputs(extractArray<ModelOutput>(data), {
        modelName,
        modelId,
        ...bounds,
      }),
    [data, modelName, modelId, bounds],
  );
  // Nothing in range: ask once more without the window, for "Last used".
  // A refetch keeps its data, so this holds (and the answer stays) while
  // the search is re-read on run activity.
  const needLastUsed = data !== null && outputs.length === 0;
  const { data: lastData } = useRequest(
    "model.output.search",
    { model: modelName, limit: 1 },
    { enabled: needLastUsed },
  );
  const lastUsed = outputs[0]?.startedAt ??
    filterOutputs(extractArray<ModelOutput>(lastData), {
      modelName,
      modelId,
    })[0]
      ?.startedAt ??
    null;

  const failed = outputs.filter((o) => o.status === "failed").length;
  // Older servers ignore the limit and send everything, so only a server
  // that honoured it can have cut the list short.
  const capped = outputs.length === EXECUTION_LIMIT;
  const total = `${formatCount(outputs.length)}${capped ? "+" : ""}`;
  const rangeText = describeTimeRange(range);
  const emptyTitle = range.kind === "preset" && range.preset === "all"
    ? "No executions yet"
    : range.kind === "preset"
    ? `No executions in the ${rangeText.toLowerCase()}`
    : `No executions between ${rangeText}`;

  return (
    <section className="panel model-section" aria-labelledby="model-exec-title">
      <div className="panel-header">
        <h2 className="panel-title" id="model-exec-title">
          Runs · {rangeText}
          {data !== null && <span className="panel-count">{total}</span>}
        </h2>
        {lastUsed && (
          <span
            className="model-last-used"
            title={formatAbsoluteTime(lastUsed)}
          >
            Last used{" "}
            <time dateTime={lastUsed}>{formatRelativeTime(lastUsed)}</time>
          </span>
        )}
      </div>
      {error
        ? (
          <EmptyState
            title="Couldn't load executions"
            action={
              <button type="button" className="btn-sm" onClick={refetch}>
                Retry
              </button>
            }
          >
            {error}
          </EmptyState>
        )
        : data === null
        ? (
          <>
            <div className="model-exec-summary">
              <SkeletonRunHistory slots={PIP_SLOTS} height={18} />
            </div>
            <SkeletonTable
              columns={EXECUTION_COLUMNS}
              rows={5}
              label="Loading executions"
            />
          </>
        )
        : outputs.length === 0
        ? (
          <EmptyState title={emptyTitle}>
            {lastUsed
              ? `This behavior last ran ${
                formatRelativeTime(lastUsed)
              }. Widen the time range to see it.`
              : "Run one of its methods, directly or from a workflow, and it shows up here."}
          </EmptyState>
        )
        : (
          <>
            <div className="model-exec-summary">
              <RunHistoryBar
                runs={outputPips(outputs)}
                slots={PIP_SLOTS}
                height={18}
                noun="executions"
              />
              <span className="model-exec-counts">
                {total} {outputs.length === 1 ? "execution" : "executions"} ·
                {" "}
                {rangeText}
                {failed > 0 && (
                  <span className="model-exec-failed">
                    {` · ${formatCount(failed)} failed`}
                  </span>
                )}
              </span>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    {EXECUTION_COLUMNS.map((c) => (
                      <th key={c.header} scope="col">{c.header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {outputs.slice(0, RECENT_ROWS).map((o) => (
                    <tr key={o.id}>
                      <td className="mono">{o.methodName}</td>
                      <td>
                        <StatusPill status={o.status} />
                      </td>
                      <td className="mono">{formatDuration(o.durationMs)}</td>
                      <td title={formatAbsoluteTime(o.startedAt)}>
                        <time dateTime={o.startedAt}>
                          {formatRelativeTime(o.startedAt)}
                        </time>
                      </td>
                      <td>
                        <TriggeredBy output={o} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
    </section>
  );
}

const DATA_FILTER_ID = "behavior-data-filter";

function focusDataFilter(): void {
  const input = (globalThis as { document?: Document }).document
    ?.getElementById(DATA_FILTER_ID);
  input?.scrollIntoView({ block: "center" });
  input?.focus();
}
