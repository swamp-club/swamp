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

import { assertEquals } from "@std/assert";
import fc from "fast-check";
import {
  absoluteUrl,
  buildPath,
  type ClickLike,
  type DetailView,
  encodeSegment,
  isPlainLeftClick,
  isStartPath,
  legacyRedirectPath,
  parentOf,
  parseRoute,
  type RouteState,
  viewForDetail,
} from "./routes.ts";
import type { View } from "./types.ts";

// ── parseRoute ──────────────────────────────────────────────────────────

Deno.test("parseRoute: /dashboard defaults to overview", () => {
  assertEquals(parseRoute("/dashboard"), {
    view: "overview",
    detail: null,
  });
});

Deno.test("parseRoute: /dashboard/ defaults to overview", () => {
  assertEquals(parseRoute("/dashboard/"), {
    view: "overview",
    detail: null,
  });
});

Deno.test("parseRoute: /dashboard/overview parses as overview", () => {
  assertEquals(parseRoute("/dashboard/overview"), {
    view: "overview",
    detail: null,
  });
});

Deno.test("parseRoute: top-level views parse correctly", () => {
  const views = [
    "workflows",
    "executions",
    "models",
    "schedules",
    "webhooks",
    "approvals",
    "activity",
    "swampify",
    "agent-sessions",
    "data",
    "vaults",
    "extensions",
    "workers",
    "system",
  ] as const;

  for (const view of views) {
    assertEquals(parseRoute(`/dashboard/${view}`), {
      view,
      detail: null,
    });
  }
});

Deno.test("parseRoute: model detail", () => {
  assertEquals(parseRoute("/dashboard/models/my-model"), {
    view: "models",
    detail: { kind: "model", modelName: "my-model" },
  });
});

Deno.test("parseRoute: model detail with encoded name", () => {
  assertEquals(parseRoute("/dashboard/models/my%20model%2Fv2"), {
    view: "models",
    detail: { kind: "model", modelName: "my model/v2" },
  });
});

Deno.test("parseRoute: workflow detail", () => {
  assertEquals(parseRoute("/dashboard/workflows/deploy-pipeline"), {
    view: "workflows",
    detail: { kind: "workflow", workflowName: "deploy-pipeline" },
  });
});

Deno.test("parseRoute: run detail with runId", () => {
  assertEquals(
    parseRoute("/dashboard/workflows/deploy-pipeline/runs/abc-123"),
    {
      view: "workflows",
      detail: {
        kind: "run",
        workflowName: "deploy-pipeline",
        runId: "abc-123",
      },
    },
  );
});

Deno.test("parseRoute: unknown path falls back to overview", () => {
  assertEquals(parseRoute("/dashboard/nonexistent"), {
    view: "overview",
    detail: null,
  });
});

Deno.test("parseRoute: bare path without /dashboard prefix", () => {
  assertEquals(parseRoute("/models/my-model"), {
    view: "models",
    detail: { kind: "model", modelName: "my-model" },
  });
});

// ── buildPath ───────────────────────────────────────────────────────────

Deno.test("buildPath: overview produces /dashboard", () => {
  assertEquals(
    buildPath({ view: "overview", detail: null }),
    "/dashboard",
  );
});

Deno.test("buildPath: top-level view", () => {
  assertEquals(
    buildPath({ view: "workflows", detail: null }),
    "/dashboard/workflows",
  );
});

Deno.test("buildPath: model detail", () => {
  assertEquals(
    buildPath({
      view: "models",
      detail: { kind: "model", modelName: "my-model" },
    }),
    "/dashboard/behaviors/my-model",
  );
});

Deno.test("buildPath: workflow detail", () => {
  assertEquals(
    buildPath({
      view: "workflows",
      detail: { kind: "workflow", workflowName: "deploy" },
    }),
    "/dashboard/workflows/deploy",
  );
});

Deno.test("buildPath: run detail", () => {
  assertEquals(
    buildPath({
      view: "workflows",
      detail: { kind: "run", workflowName: "deploy", runId: "run-1" },
    }),
    "/dashboard/workflows/deploy/runs/run-1",
  );
});

Deno.test("buildPath: encodes special characters", () => {
  assertEquals(
    buildPath({
      view: "models",
      detail: { kind: "model", modelName: "my model/v2" },
    }),
    "/dashboard/behaviors/my%20model%2Fv2",
  );
});

// ── Round-trips ─────────────────────────────────────────────────────────

Deno.test("round-trip: overview", () => {
  const state: RouteState = { view: "overview", detail: null };
  assertEquals(parseRoute(buildPath(state)), state);
});

Deno.test("round-trip: top-level view", () => {
  const state: RouteState = { view: "data", detail: null };
  assertEquals(parseRoute(buildPath(state)), state);
});

Deno.test("round-trip: model detail", () => {
  const state: RouteState = {
    view: "models",
    detail: { kind: "model", modelName: "platform-team-plt-1834" },
  };
  assertEquals(parseRoute(buildPath(state)), state);
});

Deno.test("round-trip: workflow detail", () => {
  const state: RouteState = {
    view: "workflows",
    detail: { kind: "workflow", workflowName: "nightly-sync" },
  };
  assertEquals(parseRoute(buildPath(state)), state);
});

Deno.test("round-trip: run detail", () => {
  const state: RouteState = {
    view: "workflows",
    detail: {
      kind: "run",
      workflowName: "nightly-sync",
      runId: "a1b2c3d4",
    },
  };
  assertEquals(parseRoute(buildPath(state)), state);
});

Deno.test("round-trip: model with special characters", () => {
  const state: RouteState = {
    view: "models",
    detail: { kind: "model", modelName: "org/model name (v2)" },
  };
  assertEquals(parseRoute(buildPath(state)), state);
});

// ── isPlainLeftClick ────────────────────────────────────────────────────

const PLAIN_CLICK: ClickLike = {
  button: 0,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  defaultPrevented: false,
};

Deno.test("isPlainLeftClick: unmodified primary click is plain", () => {
  assertEquals(isPlainLeftClick(PLAIN_CLICK), true);
});

Deno.test("isPlainLeftClick: any modifier key is not plain", () => {
  for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
    assertEquals(isPlainLeftClick({ ...PLAIN_CLICK, [key]: true }), false, key);
  }
});

Deno.test("isPlainLeftClick: non-primary buttons are not plain", () => {
  assertEquals(isPlainLeftClick({ ...PLAIN_CLICK, button: 1 }), false);
  assertEquals(isPlainLeftClick({ ...PLAIN_CLICK, button: 2 }), false);
});

Deno.test("isPlainLeftClick: an already-handled click is not plain", () => {
  assertEquals(
    isPlainLeftClick({ ...PLAIN_CLICK, defaultPrevented: true }),
    false,
  );
});

// ── deep links: data, versions and reports ─────────────────────────────

Deno.test("parseRoute: data item latest", () => {
  assertEquals(parseRoute("/dashboard/models/incidents/data/state"), {
    view: "models",
    detail: { kind: "data", modelName: "incidents", dataName: "state" },
  });
});

Deno.test("parseRoute: data item at a version", () => {
  assertEquals(
    parseRoute("/dashboard/models/incidents/data/state/versions/3"),
    {
      view: "models",
      detail: {
        kind: "data",
        modelName: "incidents",
        dataName: "state",
        version: 3,
      },
    },
  );
});

Deno.test("parseRoute: an invalid version segment parses as the latest", () => {
  for (const bad of ["0", "-1", "1.5", "v3", "01", "99999999999999999999"]) {
    assertEquals(
      parseRoute(`/dashboard/models/m/data/d/versions/${bad}`).detail,
      { kind: "data", modelName: "m", dataName: "d" },
      bad,
    );
  }
});

Deno.test("parseRoute: model report and variant", () => {
  assertEquals(
    parseRoute("/dashboard/models/m/reports/@swamp%2Fmethod-summary"),
    {
      view: "models",
      detail: {
        kind: "report",
        modelName: "m",
        reportName: "@swamp/method-summary",
      },
    },
  );
  assertEquals(
    parseRoute("/dashboard/models/m/reports/%40acme%2Fcost/variants/us-east"),
    {
      view: "models",
      detail: {
        kind: "report",
        modelName: "m",
        reportName: "@acme/cost",
        variant: "us-east",
      },
    },
  );
});

Deno.test("parseRoute: run report", () => {
  assertEquals(
    parseRoute(
      "/dashboard/workflows/investigate/runs/run-1/reports/@swamp%2Fworkflow-summary",
    ),
    {
      view: "workflows",
      detail: {
        kind: "runReport",
        workflowName: "investigate",
        runId: "run-1",
        reportName: "@swamp/workflow-summary",
      },
    },
  );
});

Deno.test("parseRoute: a model literally named data is still a model", () => {
  assertEquals(parseRoute("/dashboard/models/data").detail, {
    kind: "model",
    modelName: "data",
  });
});

Deno.test("parseRoute: incomplete deep links fall back to the parent", () => {
  assertEquals(parseRoute("/dashboard/models/m/data").detail, {
    kind: "model",
    modelName: "m",
  });
  assertEquals(parseRoute("/dashboard/workflows/w/runs/r/reports").detail, {
    kind: "run",
    workflowName: "w",
    runId: "r",
  });
});

Deno.test("parseRoute: a malformed escape lands on the nearest valid parent", () => {
  assertEquals(parseRoute("/dashboard/models/m/data/state%E2%8").detail, {
    kind: "model",
    modelName: "m",
  });
  assertEquals(parseRoute("/dashboard/models/%E2%8"), {
    view: "models",
    detail: null,
  });
  assertEquals(parseRoute("/dashboard/%"), {
    view: "overview",
    detail: null,
  });
});

Deno.test("encodeSegment: keeps @ readable and encodes slashes", () => {
  assertEquals(
    encodeSegment("@swamp/workflow-summary"),
    "@swamp%2Fworkflow-summary",
  );
  assertEquals(encodeSegment("my model"), "my%20model");
});

Deno.test("buildPath: deep-link kinds", () => {
  assertEquals(
    buildPath({
      view: "models",
      detail: { kind: "data", modelName: "m", dataName: "d", version: 4 },
    }),
    "/dashboard/behaviors/m/data/d/versions/4",
  );
  assertEquals(
    buildPath({
      view: "models",
      detail: {
        kind: "report",
        modelName: "m",
        reportName: "@a/b",
        variant: "x/y",
      },
    }),
    "/dashboard/behaviors/m/reports/@a%2Fb/variants/x%2Fy",
  );
  assertEquals(
    buildPath({
      view: "workflows",
      detail: {
        kind: "runReport",
        workflowName: "@ops/investigate",
        runId: "r1",
        reportName: "@swamp/workflow-summary",
      },
    }),
    "/dashboard/workflows/@ops%2Finvestigate/runs/r1/reports/@swamp%2Fworkflow-summary",
  );
});

Deno.test("round-trip: every deep-link kind", () => {
  const states: RouteState[] = [
    {
      view: "models",
      detail: { kind: "data", modelName: "@a/m", dataName: "d x" },
    },
    {
      view: "models",
      detail: { kind: "data", modelName: "m", dataName: "d", version: 12 },
    },
    {
      view: "models",
      detail: { kind: "report", modelName: "m", reportName: "@a/r" },
    },
    {
      view: "models",
      detail: {
        kind: "report",
        modelName: "m",
        reportName: "@a/r",
        variant: "v",
      },
    },
    {
      view: "workflows",
      detail: {
        kind: "runReport",
        workflowName: "w",
        runId: "r",
        reportName: "@a/r",
      },
    },
    {
      view: "workflows",
      detail: {
        kind: "runData",
        workflowName: "@a/w",
        runId: "r",
        dataName: "d x",
        version: 3,
        dataId: "id/1",
      },
    },
  ];
  for (const state of states) {
    assertEquals(parseRoute(buildPath(state)), state);
  }
});

Deno.test("round-trip: legacy fully-encoded @ still parses", () => {
  assertEquals(parseRoute("/dashboard/models/%40acme%2Fm").detail, {
    kind: "model",
    modelName: "@acme/m",
  });
});

Deno.test("viewForDetail: model kinds to models, run kinds to workflows", () => {
  assertEquals(
    viewForDetail({ kind: "data", modelName: "m", dataName: "d" }),
    "models",
  );
  assertEquals(
    viewForDetail({ kind: "report", modelName: "m", reportName: "r" }),
    "models",
  );
  assertEquals(
    viewForDetail({
      kind: "runReport",
      workflowName: "w",
      runId: "r",
      reportName: "x",
    }),
    "workflows",
  );
});

Deno.test("parentOf: deep links return to their model or run", () => {
  assertEquals(parentOf({ kind: "data", modelName: "m", dataName: "d" }), {
    kind: "model",
    modelName: "m",
  });
  assertEquals(
    parentOf({ kind: "report", modelName: "m", reportName: "r" }),
    { kind: "model", modelName: "m" },
  );
  assertEquals(
    parentOf({
      kind: "runReport",
      workflowName: "w",
      runId: "r",
      reportName: "x",
    }),
    { kind: "run", workflowName: "w", runId: "r" },
  );
});

Deno.test("runData: builds and parses the run-scoped data path", () => {
  const detail = {
    kind: "runData" as const,
    workflowName: "@ops/investigate",
    runId: "r1",
    dataName: "log",
    version: 2,
    dataId: "9172a063",
  };
  const path =
    "/dashboard/workflows/@ops%2Finvestigate/runs/r1/data/log/versions/2/id/9172a063";
  assertEquals(buildPath({ view: "workflows", detail }), path);
  assertEquals(parseRoute(path), { view: "workflows", detail });
  assertEquals(viewForDetail(detail), "workflows");
  assertEquals(parentOf(detail), {
    kind: "run",
    workflowName: "@ops/investigate",
    runId: "r1",
  });
});

Deno.test("runData: a truncated or malformed link lands on the run", () => {
  const run: RouteState = {
    view: "workflows",
    detail: { kind: "run", workflowName: "w", runId: "r1" },
  };
  for (
    const path of [
      "/dashboard/workflows/w/runs/r1/data/log",
      "/dashboard/workflows/w/runs/r1/data/log/versions/2",
      "/dashboard/workflows/w/runs/r1/data/log/versions/2/id",
      "/dashboard/workflows/w/runs/r1/data/log/versions/0/id/x",
      "/dashboard/workflows/w/runs/r1/data/log/versions/2/id/x/extra",
      "/dashboard/workflows/w/runs/r1/data/log/versions/two/id/x",
      "/dashboard/workflows/w/runs/r1/data/log/versions/2/id/%E0%A4%A",
    ]
  ) {
    assertEquals(parseRoute(path), run, path);
  }
});

Deno.test("parentOf: existing details have no parent", () => {
  assertEquals(parentOf({ kind: "model", modelName: "m" }), null);
  assertEquals(parentOf({ kind: "run", workflowName: "w", runId: "r" }), null);
  assertEquals(parentOf(null), null);
});

// ── Schedules and webhooks ──────────────────────────────────────────────

Deno.test("parseRoute: schedule detail", () => {
  assertEquals(parseRoute("/dashboard/schedules/nightly-backup"), {
    view: "schedules",
    detail: { kind: "schedule", workflowName: "nightly-backup" },
  });
});

Deno.test("parseRoute: schedule detail of a scoped workflow", () => {
  assertEquals(parseRoute("/dashboard/schedules/@acme%2Fquota-reset"), {
    view: "schedules",
    detail: { kind: "schedule", workflowName: "@acme/quota-reset" },
  });
});

Deno.test("parseRoute: a Swampify option's review has its own path, under Swampify", () => {
  const state = {
    view: "swampify" as const,
    detail: { kind: "swampifyOption" as const, optionId: "a1b2c3d4" },
  };
  assertEquals(buildPath(state), "/dashboard/swampify/options/a1b2c3d4");
  assertEquals(parseRoute("/dashboard/swampify/options/a1b2c3d4"), state);
  assertEquals(parseRoute("/dashboard/swampify/options"), {
    view: "swampify",
    detail: null,
  });
  assertEquals(parentOf(state.detail), null);
});

Deno.test("parseRoute: webhook detail decodes the route's slashes", () => {
  assertEquals(parseRoute("/dashboard/webhooks/%2Fhooks%2Fgithub-push"), {
    view: "webhooks",
    detail: { kind: "webhook", route: "/hooks/github-push" },
  });
});

Deno.test("parseRoute: an unencoded webhook route keeps its first segment", () => {
  assertEquals(parseRoute("/dashboard/webhooks/hooks/github-push"), {
    view: "webhooks",
    detail: { kind: "webhook", route: "hooks" },
  });
});

Deno.test("parseRoute: a garbled webhook link lands on the webhook list", () => {
  assertEquals(parseRoute("/dashboard/webhooks/%E0%A4%A"), {
    view: "webhooks",
    detail: null,
  });
});

Deno.test("buildPath: schedule and webhook details", () => {
  assertEquals(
    buildPath({
      view: "schedules",
      detail: { kind: "schedule", workflowName: "@acme/quota-reset" },
    }),
    "/dashboard/schedules/@acme%2Fquota-reset",
  );
  assertEquals(
    buildPath({
      view: "webhooks",
      detail: { kind: "webhook", route: "/hooks/github-push" },
    }),
    "/dashboard/webhooks/%2Fhooks%2Fgithub-push",
  );
});

Deno.test("round-trip: schedule and webhook details", () => {
  const states: RouteState[] = [
    {
      view: "schedules",
      detail: { kind: "schedule", workflowName: "deploy api/v2" },
    },
    {
      view: "webhooks",
      detail: { kind: "webhook", route: "/hooks/stripe events?x=1#y" },
    },
  ];
  for (const state of states) {
    assertEquals(parseRoute(buildPath(state)), state);
  }
});

Deno.test("viewForDetail: schedule and webhook details keep their pages", () => {
  assertEquals(
    viewForDetail({ kind: "schedule", workflowName: "w" }),
    "schedules",
  );
  assertEquals(viewForDetail({ kind: "webhook", route: "/h" }), "webhooks");
});

Deno.test("parentOf: schedule and webhook details close to their list", () => {
  assertEquals(parentOf({ kind: "schedule", workflowName: "w" }), null);
  assertEquals(parentOf({ kind: "webhook", route: "/h" }), null);
});

Deno.test("absoluteUrl: prefixes the origin", () => {
  assertEquals(
    absoluteUrl(
      {
        view: "models",
        detail: { kind: "data", modelName: "m", dataName: "d", version: 2 },
      },
      "https://ops.example.com",
    ),
    "https://ops.example.com/dashboard/behaviors/m/data/d/versions/2",
  );
});

Deno.test("isStartPath: matches the start page with or without a slash", () => {
  assertEquals(isStartPath("/dashboard/start"), true);
  assertEquals(isStartPath("/dashboard/start/"), true);
});

Deno.test("isStartPath: rejects every other path", () => {
  assertEquals(isStartPath("/dashboard"), false);
  assertEquals(isStartPath("/dashboard/"), false);
  assertEquals(isStartPath("/dashboard/starts"), false);
  assertEquals(isStartPath("/dashboard/start/x"), false);
  assertEquals(isStartPath("/dashboard/models/start"), false);
  assertEquals(isStartPath("/start"), false);
});

Deno.test("isStartPath: the start path is not a serve view", () => {
  assertEquals(parseRoute("/dashboard/start"), {
    view: "overview",
    detail: null,
  });
});

// ── behaviors: the canonical segment, and every old link ───────────────
//
// The parseRoute("/dashboard/models/...") assertions above stay as the
// old-link regression suite. Each one is repeated here for the canonical
// `behaviors` segment and the `behaviours` spelling, which must resolve to
// the same route.

const BEHAVIOR_LINKS: [string, RouteState][] = [
  ["", { view: "models", detail: null }],
  ["/", { view: "models", detail: null }],
  ["/my-model", {
    view: "models",
    detail: { kind: "model", modelName: "my-model" },
  }],
  ["/my%20model%2Fv2", {
    view: "models",
    detail: { kind: "model", modelName: "my model/v2" },
  }],
  ["/incidents/data/state", {
    view: "models",
    detail: { kind: "data", modelName: "incidents", dataName: "state" },
  }],
  ["/incidents/data/state/versions/3", {
    view: "models",
    detail: {
      kind: "data",
      modelName: "incidents",
      dataName: "state",
      version: 3,
    },
  }],
  ["/m/data/d/versions/01", {
    view: "models",
    detail: { kind: "data", modelName: "m", dataName: "d" },
  }],
  ["/m/reports/@swamp%2Fmethod-summary", {
    view: "models",
    detail: {
      kind: "report",
      modelName: "m",
      reportName: "@swamp/method-summary",
    },
  }],
  ["/m/reports/%40acme%2Fcost/variants/us-east", {
    view: "models",
    detail: {
      kind: "report",
      modelName: "m",
      reportName: "@acme/cost",
      variant: "us-east",
    },
  }],
  ["/data", { view: "models", detail: { kind: "model", modelName: "data" } }],
  ["/m/data", { view: "models", detail: { kind: "model", modelName: "m" } }],
  ["/m/data/state%E2%8", {
    view: "models",
    detail: { kind: "model", modelName: "m" },
  }],
  ["/%E2%8", { view: "models", detail: null }],
  ["/%40acme%2Fm", {
    view: "models",
    detail: { kind: "model", modelName: "@acme/m" },
  }],
];

Deno.test("parseRoute: behaviors, models and behaviours links resolve alike", () => {
  for (const segment of ["behaviors", "models", "behaviours"]) {
    for (const [rest, expected] of BEHAVIOR_LINKS) {
      const path = `/dashboard/${segment}${rest}`;
      assertEquals(parseRoute(path), expected, path);
    }
  }
});

Deno.test("parseRoute: bare behaviors path without /dashboard prefix", () => {
  assertEquals(parseRoute("/behaviors/my-model"), {
    view: "models",
    detail: { kind: "model", modelName: "my-model" },
  });
});

Deno.test("buildPath: the behaviors list and its details use behaviors", () => {
  assertEquals(
    buildPath({ view: "models", detail: null }),
    "/dashboard/behaviors",
  );
  assertEquals(
    buildPath({
      view: "models",
      detail: { kind: "report", modelName: "m", reportName: "r" },
    }),
    "/dashboard/behaviors/m/reports/r",
  );
  assertEquals(
    buildPath({
      view: "models",
      detail: { kind: "data", modelName: "@a/m", dataName: "d" },
    }),
    "/dashboard/behaviors/@a%2Fm/data/d",
  );
});

Deno.test("buildPath: every other list view keeps its own segment", () => {
  const views: View[] = [
    "workflows",
    "executions",
    "schedules",
    "webhooks",
    "approvals",
    "activity",
    "swampify",
    "agent-sessions",
    "data",
    "vaults",
    "extensions",
    "workers",
    "system",
  ];
  for (const view of views) {
    assertEquals(buildPath({ view, detail: null }), `/dashboard/${view}`);
  }
});

const ALL_VIEWS: View[] = [
  "overview",
  "workflows",
  "executions",
  "models",
  "schedules",
  "webhooks",
  "approvals",
  "activity",
  "swampify",
  "agent-sessions",
  "data",
  "vaults",
  "extensions",
  "workers",
  "system",
];

const name = fc.fullUnicodeString({ minLength: 1, maxLength: 24 });

const detailArb: fc.Arbitrary<NonNullable<DetailView>> = fc.oneof(
  fc.record({ kind: fc.constant("model" as const), modelName: name }),
  fc.record({ kind: fc.constant("workflow" as const), workflowName: name }),
  fc.record({
    kind: fc.constant("run" as const),
    workflowName: name,
    runId: name,
  }),
  fc.record(
    {
      kind: fc.constant("data" as const),
      modelName: name,
      modelType: name,
      dataName: name,
      version: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
    },
    { requiredKeys: ["kind", "modelName", "dataName"] },
  ),
  fc.record(
    {
      kind: fc.constant("report" as const),
      modelName: name,
      modelType: name,
      reportName: name,
      variant: name,
    },
    { requiredKeys: ["kind", "modelName", "reportName"] },
  ),
  fc.record({
    kind: fc.constant("runReport" as const),
    workflowName: name,
    runId: name,
    reportName: name,
  }),
  fc.record({
    kind: fc.constant("runData" as const),
    workflowName: name,
    runId: name,
    dataName: name,
    version: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
    dataId: name,
  }),
  fc.record({ kind: fc.constant("schedule" as const), workflowName: name }),
  fc.record({ kind: fc.constant("webhook" as const), route: name }),
  fc.record({ kind: fc.constant("swampifyOption" as const), optionId: name }),
);

const routeArb: fc.Arbitrary<RouteState> = fc.oneof(
  fc.constantFrom(...ALL_VIEWS).map((view) => ({ view, detail: null })),
  detailArb.map((detail) => ({ view: viewForDetail(detail), detail })),
);

Deno.test("round-trip property: parseRoute(buildPath(s)) is s", () => {
  fc.assert(
    fc.property(routeArb, (state) => {
      assertEquals(parseRoute(buildPath(state)), state);
    }),
  );
});

Deno.test("round-trip property: a model-era link redirects to the same route", () => {
  fc.assert(
    fc.property(
      routeArb.filter((state) => state.view === "models"),
      (state) => {
        const path = buildPath(state);
        const legacy = path.replace(
          /^\/dashboard\/behaviors/,
          "/dashboard/models",
        );
        assertEquals(parseRoute(legacy), state);
        assertEquals(legacyRedirectPath(legacy), path);
      },
    ),
  );
});

Deno.test("parseRoute and buildPath: a data or report link names its behavior's type in a type section", () => {
  const data: DetailView = {
    kind: "data",
    modelName: "edge-1",
    modelType: "swamp/serve-share",
    dataName: "share-1",
    version: 2,
  };
  const report: DetailView = {
    kind: "report",
    modelName: "edge-1",
    modelType: "@acme/thing",
    reportName: "summary",
  };
  assertEquals(
    buildPath({ view: "models", detail: data }),
    "/dashboard/behaviors/edge-1/type/swamp%2Fserve-share/data/share-1/versions/2",
  );
  assertEquals(
    buildPath({ view: "models", detail: report }),
    "/dashboard/behaviors/edge-1/type/@acme%2Fthing/reports/summary",
  );
  assertEquals(
    parseRoute(
      "/dashboard/behaviors/edge-1/type/swamp%2Fserve-share/data/share-1/versions/2",
    ).detail,
    data,
  );
});

Deno.test("parseRoute: an untyped data link and a data item named type still parse as before", () => {
  assertEquals(parseRoute("/dashboard/behaviors/edge-1/data/type").detail, {
    kind: "data",
    modelName: "edge-1",
    dataName: "type",
  });
  assertEquals(parseRoute("/dashboard/behaviors/edge-1/type/x").detail, {
    kind: "model",
    modelName: "edge-1",
  });
});

// ── legacyRedirectPath ──────────────────────────────────────────────────

Deno.test("legacyRedirectPath: rewrites only the leading models segment", () => {
  const cases: [string, string][] = [
    ["/dashboard/models", "/dashboard/behaviors"],
    ["/dashboard/models/", "/dashboard/behaviors/"],
    ["/dashboard/models/my-model", "/dashboard/behaviors/my-model"],
    [
      "/dashboard/models/incidents/data/state/versions/3",
      "/dashboard/behaviors/incidents/data/state/versions/3",
    ],
    [
      "/dashboard/models/m/reports/%40acme%2Fcost/variants/us-east",
      "/dashboard/behaviors/m/reports/%40acme%2Fcost/variants/us-east",
    ],
    [
      "/dashboard/models/@swamp%2Fecho/data/log",
      "/dashboard/behaviors/@swamp%2Fecho/data/log",
    ],
    ["/dashboard/models/data", "/dashboard/behaviors/data"],
    ["/dashboard/models/models", "/dashboard/behaviors/models"],
    ["/dashboard/models/%E2%8", "/dashboard/behaviors/%E2%8"],
    ["/dashboard/behaviours", "/dashboard/behaviors"],
    ["/dashboard/behaviours/m/data/d", "/dashboard/behaviors/m/data/d"],
  ];
  for (const [from, to] of cases) {
    assertEquals(legacyRedirectPath(from), to, from);
    assertEquals(parseRoute(to), parseRoute(from), from);
  }
});

Deno.test("legacyRedirectPath: leaves every other path alone", () => {
  for (
    const path of [
      "/dashboard",
      "/dashboard/",
      "/dashboard/behaviors",
      "/dashboard/behaviors/m",
      "/dashboard/modelsx",
      "/dashboard/models-x/m",
      "/dashboard/behavioursx",
      "/dashboard/workflows/models",
      "/dashboard/data",
      "/dashboard/start",
      "/models/m",
      "/dashboardx/models",
      "/dashboard/Models",
      "/dashboard/model%73",
    ]
  ) {
    assertEquals(legacyRedirectPath(path), null, path);
  }
});

Deno.test("parseRoute: an app keeps its scoped name and its own path", () => {
  assertEquals(parseRoute("/dashboard/apps/@acme%2Fcost/reports/monthly"), {
    view: "apps",
    detail: { kind: "app", appName: "@acme/cost", path: "/reports/monthly" },
  });
});

Deno.test("parseRoute: the bare apps path is the admin panel", () => {
  assertEquals(parseRoute("/dashboard/apps"), { view: "apps", detail: null });
});

Deno.test("buildPath: an app's route round-trips", () => {
  const state = {
    view: "apps" as const,
    detail: { kind: "app" as const, appName: "@acme/cost", path: "/a/b" },
  };
  assertEquals(buildPath(state), "/dashboard/apps/@acme%2Fcost/a/b");
  assertEquals(parseRoute(buildPath(state)), state);
});
