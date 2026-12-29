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
import { useEffect, useRef } from "react";
import { useRequest } from "../client/useRequest.ts";
import { extractObject } from "../client/extract.ts";
import { RouteLink } from "../components/RouteLink.tsx";
import { StatusPill } from "../components/StatusPill.tsx";
import type {
  DataOutputSpec,
  ModelInfo,
} from "../components/model_diagram_spec.ts";
import { formatAbsoluteTime, formatRelativeTime } from "../lib/format.ts";
import { type ModelOutput, outputRunRoute } from "./model_executions.ts";
import {
  argumentDetails,
  type ArgumentRow,
  methodDetails,
} from "./model_inspect.ts";
import type { InspectTarget } from "../components/inspect_target.ts";

const RECENT_RUNS = 5;

/**
 * A read-only side panel for one method or global argument of a behavior:
 * what it is, what it takes, and how it ran. Running stays elsewhere.
 */
export function ModelInspectPanel(
  { model, target, outputs, rangeText, onClose, onInspect, focusOnOpen = true }:
    {
      model: ModelInfo;
      target: InspectTarget;
      /** The page's runs of this behavior in its time range; null while loading. */
      outputs: readonly ModelOutput[] | null;
      rangeText: string;
      onClose: () => void;
      onInspect: (target: InspectTarget) => void;
      focusOnOpen?: boolean;
    },
) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const key = `${target.kind}:${target.name}`;
  useEffect(() => {
    if (focusOnOpen) headingRef.current?.focus();
  }, [key, focusOnOpen]);

  const title = target.kind === "method" ? `${target.name}()` : target.name;
  return (
    <aside className="mi-panel" aria-labelledby="mi-panel-title">
      <header className="mi-head">
        <div className="mi-title-wrap">
          <span className="mi-kind">
            {target.kind === "method" ? "Method" : "Argument"}
          </span>
          <h2
            id="mi-panel-title"
            className="mi-title mono"
            tabIndex={-1}
            ref={headingRef}
          >
            {title}
          </h2>
        </div>
        <button
          type="button"
          className="rj-close"
          aria-label="Close details"
          title="Close (Esc)"
          onClick={onClose}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path
              d="M3 3l8 8M11 3l-8 8"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      {target.kind === "method"
        ? (
          <MethodBody
            model={model}
            name={target.name}
            outputs={outputs}
            rangeText={rangeText}
          />
        )
        : (
          <ArgumentBody
            model={model}
            name={target.name}
            onInspect={onInspect}
          />
        )}
    </aside>
  );
}

function Missing({ what }: { what: string }) {
  return (
    <p className="mi-empty">
      This behavior has no {what}{" "}
      of that name. Its definition may have changed since the link was made.
    </p>
  );
}

function DefaultCell({ row }: { row: ArgumentRow }) {
  if (row.defaultHidden) {
    return <span className="mi-muted">set (sensitive)</span>;
  }
  return row.defaultText !== undefined
    ? <code>{row.defaultText}</code>
    : <span className="mi-muted">none</span>;
}

function ArgumentList({ rows }: { rows: ArgumentRow[] }) {
  if (rows.length === 0) {
    return <p className="mi-muted">Takes no arguments.</p>;
  }
  return (
    <ul className="mi-args">
      {rows.map((row) => (
        <li key={row.name}>
          <div className="mi-arg-head">
            <code>{row.name}</code>
            <span className="mi-arg-type mono">{row.type}</span>
            {row.required && <span className="mi-required">required</span>}
          </div>
          {row.description && (
            <div className="mi-arg-desc">{row.description}</div>
          )}
          <dl className="mi-arg-values">
            <div>
              <dt>Default</dt>
              <dd>
                <DefaultCell row={row} />
              </dd>
            </div>
            {row.setInDefinition !== undefined && (
              <div>
                <dt>Set in definition</dt>
                <dd>
                  <code>{row.setInDefinition}</code>
                </dd>
              </div>
            )}
          </dl>
        </li>
      ))}
    </ul>
  );
}

function MethodBody(
  { model, name, outputs, rangeText }: {
    model: ModelInfo;
    name: string;
    outputs: readonly ModelOutput[] | null;
    rangeText: string;
  },
) {
  const details = methodDetails(model, name, outputs ?? []);
  const describe = useRequest(
    "model.method.describe",
    { modelIdOrName: model.id ?? model.name, methodName: name },
    { enabled: details !== null },
  );
  if (!details) return <Missing what="method" />;
  const specs = describe.error
    ? null
    : extractObject<{ dataOutputSpecs?: DataOutputSpec[] }>(describe.data)
      ?.dataOutputSpecs ?? null;
  const runs = details.recentRuns.slice(0, RECENT_RUNS);
  return (
    <div className="mi-body">
      {details.description
        ? <p className="mi-desc">{details.description}</p>
        : <p className="mi-muted">No description.</p>}
      {details.kind && (
        <p className="mi-fact">
          <span className="mi-label">Kind</span> {details.kind}
        </p>
      )}
      <h3 className="mi-section">Arguments</h3>
      <ArgumentList rows={details.arguments} />
      <p className="mi-note">
        Defaults come from the behavior type; <em>Set in definition</em>{" "}
        is what this behavior's definition passes. A run can pass other values.
      </p>
      <h3 className="mi-section">Data this behavior can save</h3>
      {describe.error
        ? <p className="mi-muted">Couldn't load what it can save.</p>
        : describe.data === null
        ? <p className="mi-muted">Loading…</p>
        : specs && specs.length > 0
        ? (
          <ul className="mi-specs">
            {specs.map((spec) => (
              <li key={spec.specName}>
                <code>{spec.specName}</code>{" "}
                <span className="mi-muted">
                  {spec.kind}
                  {spec.contentType ? ` · ${spec.contentType}` : ""}
                </span>
                {spec.description && (
                  <div className="mi-arg-desc">{spec.description}</div>
                )}
              </li>
            ))}
          </ul>
        )
        : <p className="mi-muted">Its type declares none.</p>}
      <p className="mi-note">
        Declared for the whole behavior, not per method.
      </p>
      <h3 className="mi-section">Recent runs · {rangeText}</h3>
      {outputs === null
        ? <p className="mi-muted">Loading…</p>
        : runs.length === 0
        ? <p className="mi-muted">No runs of this method in this range.</p>
        : (
          <ul className="mi-runs">
            {runs.map((o) => {
              const to = outputRunRoute(o);
              return (
                <li key={o.id}>
                  <StatusPill status={o.status} />
                  <time
                    dateTime={o.startedAt}
                    title={formatAbsoluteTime(o.startedAt)}
                  >
                    {formatRelativeTime(o.startedAt)}
                  </time>
                  {to && o.workflowName
                    ? (
                      <RouteLink to={to}>
                        {o.workflowName}
                        {o.stepName && ` › ${o.stepName}`}
                      </RouteLink>
                    )
                    : (
                      <span className="mi-muted">
                        {o.triggeredBy === "workflow"
                          ? "workflow"
                          : "run directly"}
                      </span>
                    )}
                </li>
              );
            })}
          </ul>
        )}
    </div>
  );
}

function ArgumentBody(
  { model, name, onInspect }: {
    model: ModelInfo;
    name: string;
    onInspect: (target: InspectTarget) => void;
  },
) {
  const details = argumentDetails(model, name);
  if (!details) return <Missing what="argument" />;
  return (
    <div className="mi-body">
      {details.description
        ? <p className="mi-desc">{details.description}</p>
        : <p className="mi-muted">No description.</p>}
      <dl className="mi-facts">
        <div>
          <dt>Type</dt>
          <dd className="mono">{details.type}</dd>
        </div>
        <div>
          <dt>Required</dt>
          <dd>{details.required ? "yes" : "no"}</dd>
        </div>
        <div>
          <dt>Default</dt>
          <dd>
            <DefaultCell row={details} />
          </dd>
        </div>
        <div>
          <dt>Set in definition</dt>
          <dd>
            {details.setInDefinition !== undefined
              ? <code>{details.setInDefinition}</code>
              : <span className="mi-muted">not set</span>}
          </dd>
        </div>
      </dl>
      <p className="mi-note">
        A global argument: every method of this behavior runs with it.
      </p>
      {details.alsoDeclaredBy.length > 0 && (
        <p className="mi-fact">
          <span className="mi-label">Also an argument of</span>{" "}
          {details.alsoDeclaredBy.map((m, i) => (
            <span key={m}>
              {i > 0 && ", "}
              <button
                type="button"
                className="mi-link"
                onClick={() => onInspect({ kind: "method", name: m })}
              >
                {m}()
              </button>
            </span>
          ))}
        </p>
      )}
    </div>
  );
}
