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
import { assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import type { Execution, ExecutionKind } from "../lib/executions.ts";
import { ExecutionKindToggles } from "./ExecutionKindToggles.tsx";
import { executionColumns, ExecutionTable } from "./ExecutionTable.tsx";

const behavior: Execution = {
  kind: "behavior",
  runId: "11111111-aaaa",
  modelName: "deploy",
  type: "command/shell",
  methodName: "execute",
  status: "failed",
  startedAt: "2026-01-02T00:00:00Z",
};
const workflow: Execution = {
  kind: "workflow",
  runId: "44444444-dddd",
  workflowName: "nightly",
  status: "succeeded",
  startedAt: "2026-01-01T00:00:00Z",
  stepProgress: { completed: 2, total: 3 },
};
const live = {
  runId: "22222222-bbbb",
  kind: "method-run",
  resourceName: "backup",
  methodName: "sync",
  durationMs: 1000,
};

function render(
  runs: Execution[],
  kinds: ExecutionKind[] = ["workflow", "behavior"],
) {
  return renderToStaticMarkup(
    <ExecutionTable
      runs={runs}
      live={[live]}
      ended={[{ ...live, runId: "33333333-cccc" }]}
      columns={executionColumns(kinds, false)}
      stale={false}
      historyOf={() => null}
    />,
  );
}

Deno.test("ExecutionTable: lists both types in order, live and just-ended behavior runs first", () => {
  const html = render([behavior, workflow]);
  const at = ["22222222", "33333333", "11111111", "44444444"].map((id) =>
    html.indexOf(`>${id}<`)
  );
  assertEquals(at, [...at].sort((a, b) => a - b));
  assertEquals(at.includes(-1), false);
  for (
    const text of [
      "Running now",
      "Just ended",
      ">Workflow<",
      ">Behavior<",
      "execute · command/shell",
      "2/3",
      "/dashboard/behaviors/deploy",
    ]
  ) assertStringIncludes(html, text);
});

Deno.test("ExecutionTable: a deleted behavior's run is listed without a link", () => {
  const { modelName: _name, ...unnamed } = behavior;
  const html = renderToStaticMarkup(
    <ExecutionTable
      runs={[unnamed]}
      live={[]}
      ended={[]}
      columns={executionColumns(["behavior"], false)}
      stale={false}
      historyOf={() => null}
    />,
  );
  assertStringIncludes(html, "Deleted behavior");
  assertEquals(html.includes("<a "), false);
});

Deno.test("executionColumns: one type drops the type column and what it never fills", () => {
  const headers = (kinds: ExecutionKind[], history = false) =>
    executionColumns(kinds, history).map((c) => c.header);
  assertEquals(headers(["behavior"]), [
    "Run",
    "Behavior",
    "Status",
    "Duration",
    "Started",
  ]);
  assertEquals(headers(["workflow"], true), [
    "Run",
    "Workflow",
    "Status",
    "Started by",
    "Recent runs",
    "Duration",
    "Steps",
    "Started",
  ]);
});

Deno.test("ExecutionKindToggles: the last type on cannot be turned off", () => {
  const html = renderToStaticMarkup(
    <ExecutionKindToggles kinds={["behavior"]} onToggle={() => {}} />,
  );
  assertStringIncludes(html, 'aria-pressed="false" aria-disabled="false"');
  assertStringIncludes(html, 'aria-pressed="true" aria-disabled="true"');
});
