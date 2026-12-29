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

import { Select } from "../components/Select.tsx";
import { useEffect } from "react";
import { asString, useQueryState } from "../client/useQueryState.ts";
import { restoreSavedScroll } from "../hooks/back_target.ts";
import { useRequest } from "../client/useRequest.ts";
import { extractArray } from "../client/extract.ts";
import { RouteLink } from "../components/RouteLink.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { LoadError } from "../components/LoadError.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { loadState } from "../client/load_state.ts";
import { formatCount, pluralize } from "../lib/format.ts";
import {
  behaviorFilterOptions,
  dataRowLink,
  isWorkflowOwned,
} from "./artifact_links.ts";
import { DATA_COLUMNS, DataTableSkeleton } from "./PageSkeletons.tsx";
import {
  ALL_BEHAVIORS_LABEL,
  BEHAVIOR_COLUMN,
} from "../lib/behavior_labels.ts";

interface DataItem {
  name: string;
  modelName?: string;
  modelType?: string;
  type?: string;
  version?: number;
  tags?: Record<string, string>;
  contentType?: string;
}

const PAGE_SIZE = 25;

// 1-based in the URL, as the pager shows it
const asPage = (raw: string | null): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 1 ? n - 1 : 0;
};
const pageParam = (page: number): string => String(page + 1);

export function Data() {
  const [modelFilter, setModelFilter] = useQueryState(
    "behavior",
    "",
    asString,
  );
  const [page, setPage] = useQueryState("page", 0, asPage, pageParam);
  const payload: Record<string, unknown> = {};
  if (modelFilter) payload.model = modelFilter;

  const dataReq = useRequest("data.search", payload);
  const allItems = extractArray<DataItem>(dataReq.data);
  const state = loadState(dataReq, () => allItems.length === 0);

  const models = behaviorFilterOptions(allItems, modelFilter);
  const totalPages = Math.ceil(allItems.length / PAGE_SIZE);
  const items = allItems.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  useEffect(() => {
    if (state === "ready") restoreSavedScroll();
  }, [state]);

  const handleModelChange = (m: string) => {
    setModelFilter(m);
    setPage(0);
  };

  return (
    <>
      <div className="page-header">
        <h1>Data</h1>
        <div className="header-right">
          <Select
            value={modelFilter}
            onChange={handleModelChange}
            ariaLabel={BEHAVIOR_COLUMN}
            options={[
              { value: "", label: ALL_BEHAVIORS_LABEL },
              ...models.map((m) => ({ value: m, label: m })),
            ]}
          />
          {state === "loading"
            ? <Skeleton width={96} height={28} radius={20} />
            : (
              <div className="health-pill data-count-pill">
                {pluralize(allItems.length, "artifact")}
              </div>
            )}
        </div>
      </div>

      <div className="panel">
        {state === "loading" && <DataTableSkeleton />}
        {state === "error" && (
          <LoadError
            subject="data"
            message={dataReq.error}
            onRetry={dataReq.refetch}
            inset
          />
        )}
        {state === "empty" && (
          modelFilter
            ? (
              <EmptyState
                title={`No data from ${modelFilter}`}
                action={
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() => handleModelChange("")}
                  >
                    Show all behaviors
                  </button>
                }
              >
                This behavior hasn't written any data yet.
              </EmptyState>
            )
            : (
              <EmptyState title="No data yet">
                Behaviors write data — resources, files, reports — when their
                methods run, e.g.{" "}
                <code>swamp behavior run my-model create</code>.
              </EmptyState>
            )
        )}
        {state === "ready" && (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    {DATA_COLUMNS.map((c) => (
                      <th key={c.header}>{c.header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {items.map((item, i) => (
                    <tr key={`${item.name}-${item.modelName}-${page}-${i}`}>
                      <td className="data-name-cell">
                        {(() => {
                          const to = dataRowLink(item);
                          return to
                            ? <RouteLink to={to}>{item.name}</RouteLink>
                            : item.name;
                        })()}
                      </td>
                      {item.modelName && isWorkflowOwned(item)
                        ? (
                          <td className="mono data-source-cell">
                            <RouteLink
                              to={{
                                view: "workflows",
                                detail: {
                                  kind: "workflow",
                                  workflowName: item.modelName,
                                },
                              }}
                            >
                              {item.modelName}
                            </RouteLink>
                          </td>
                        )
                        : (
                          <td
                            className="mono data-source-cell data-model-link"
                            onClick={() =>
                              item.modelName &&
                              handleModelChange(item.modelName)}
                          >
                            {item.modelName ?? "—"}
                          </td>
                        )}
                      <td className="data-type-cell">
                        {item.type ?? "—"}
                      </td>
                      <td className="mono data-content-type-cell">
                        {item.contentType ?? "—"}
                      </td>
                      <td className="mono data-version-cell">
                        {item.version ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="data-pager">
                <span>
                  Showing {page * PAGE_SIZE + 1}–
                  {Math.min((page + 1) * PAGE_SIZE, allItems.length)} of{" "}
                  {formatCount(allItems.length)}
                </span>
                <div className="data-pager-buttons">
                  <button
                    type="button"
                    className="btn-sm data-pager-button"
                    disabled={page === 0}
                    onClick={() => setPage(page - 1)}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    className="btn-sm data-pager-button"
                    disabled={page >= totalPages - 1}
                    onClick={() => setPage(page + 1)}
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
