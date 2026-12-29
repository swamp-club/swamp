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
import {
  behaviorFilterOptions,
  dataRowLink,
  displayDataName,
  isWorkflowOwned,
  partitionModelData,
  stepArtifactLink,
  workflowReportLinks,
} from "./artifact_links.ts";

const METHOD_SUMMARY = {
  type: "report",
  reportName: "@swamp/method-summary",
  reportScope: "method",
  modelName: "collector",
};

const RUN = { workflowName: "@ops/investigate", runId: "run-1" };

Deno.test("stepArtifactLink: in a run, links the exact version the run recorded by its data id", () => {
  assertEquals(
    stepArtifactLink({
      dataId: "d1",
      name: "log",
      version: 3,
      tags: { type: "file", modelName: "sh" },
    }, RUN),
    {
      label: "log · v3",
      to: {
        view: "workflows",
        detail: {
          kind: "runData",
          workflowName: "@ops/investigate",
          runId: "run-1",
          dataName: "log",
          version: 3,
          dataId: "d1",
        },
      },
    },
  );
});

Deno.test("stepArtifactLink: in a run, a step report links run-scoped and data without an owner gets a link", () => {
  assertEquals(
    stepArtifactLink({
      dataId: "a",
      name: "report-swamp-method-summary",
      version: 1,
      tags: METHOD_SUMMARY,
    }, RUN)?.to?.detail,
    {
      kind: "runData",
      workflowName: "@ops/investigate",
      runId: "run-1",
      dataName: "report-swamp-method-summary",
      version: 1,
      dataId: "a",
    },
  );
  assertEquals(
    stepArtifactLink({ dataId: "x", name: "out", version: 2, tags: {} }, RUN)
      ?.to?.detail?.kind,
    "runData",
  );
});

Deno.test("stepArtifactLink: in a run, a JSON half stays hidden and a workflow report stays plain", () => {
  assertEquals(
    stepArtifactLink({
      dataId: "j",
      name: "report-swamp-method-summary-json",
      version: 1,
      tags: METHOD_SUMMARY,
    }, RUN),
    null,
  );
  assertEquals(
    stepArtifactLink({
      dataId: "x",
      name: "report-swamp-workflow-summary",
      version: 2,
      tags: {
        type: "report",
        reportName: "@swamp/workflow-summary",
        reportScope: "workflow",
        modelName: "investigate",
      },
    }, RUN)?.to,
    null,
  );
});

Deno.test("stepArtifactLink: an artifact without a data id falls back to its owner", () => {
  assertEquals(
    stepArtifactLink({
      dataId: "",
      name: "state",
      version: 7,
      tags: { type: "resource", modelName: "incidents" },
    }, RUN)?.to?.detail?.kind,
    "data",
  );
});

Deno.test("stepArtifactLink: without a run, model data links to its owner's exact version", () => {
  assertEquals(
    stepArtifactLink({
      dataId: "d1",
      name: "state",
      version: 7,
      tags: { type: "resource", modelName: "incidents" },
    }),
    {
      label: "state · v7",
      to: {
        view: "models",
        detail: {
          kind: "data",
          modelName: "incidents",
          dataName: "state",
          version: 7,
        },
      },
    },
  );
});

Deno.test("stepArtifactLink: each step's method summary links to its own model", () => {
  const a = stepArtifactLink({
    dataId: "a",
    name: "report-swamp-method-summary",
    version: 1,
    tags: METHOD_SUMMARY,
  });
  const b = stepArtifactLink({
    dataId: "b",
    name: "report-swamp-method-summary",
    version: 1,
    tags: { ...METHOD_SUMMARY, modelName: "notifier" },
  });
  assertEquals(a?.label, "@swamp/method-summary");
  assertEquals(
    a?.to?.detail,
    {
      kind: "data",
      modelName: "collector",
      dataName: "report-swamp-method-summary",
      version: 1,
    },
  );
  assertEquals(
    b?.to?.detail?.kind === "data" && b.to.detail.modelName,
    "notifier",
  );
});

Deno.test("stepArtifactLink: a report's JSON half is hidden", () => {
  assertEquals(
    stepArtifactLink({
      dataId: "j",
      name: "report-swamp-method-summary-json",
      version: 1,
      tags: METHOD_SUMMARY,
    }),
    null,
  );
});

Deno.test("stepArtifactLink: a report whose own name ends in json is kept", () => {
  const tags = { ...METHOD_SUMMARY, reportName: "@acme/export-json" };
  assertEquals(
    stepArtifactLink({
      dataId: "m",
      name: "report-acme-export-json",
      version: 1,
      tags,
    })?.label,
    "@acme/export-json",
  );
  assertEquals(
    stepArtifactLink({
      dataId: "j",
      name: "report-acme-export-json-json",
      version: 1,
      tags,
    }),
    null,
  );
});

Deno.test("stepArtifactLink: without a run, no owner or workflow scope gives a plain label", () => {
  assertEquals(
    stepArtifactLink({ dataId: "x", name: "out", version: 2, tags: {} }),
    { label: "out · v2", to: null },
  );
  assertEquals(
    stepArtifactLink({
      dataId: "x",
      name: "report-swamp-workflow-summary",
      version: 2,
      tags: {
        type: "report",
        reportName: "@swamp/workflow-summary",
        reportScope: "workflow",
        modelName: "investigate",
      },
    })?.to,
    null,
  );
});

Deno.test("workflowReportLinks: one run-scoped link per workflow report", () => {
  const tags = {
    type: "report",
    reportName: "@swamp/workflow-summary",
    reportScope: "workflow",
  };
  assertEquals(
    workflowReportLinks(
      [
        {
          dataId: "m",
          name: "report-swamp-workflow-summary",
          version: 3,
          tags,
        },
        {
          dataId: "j",
          name: "report-swamp-workflow-summary-json",
          version: 3,
          tags,
        },
        { dataId: "o", name: "other", version: 1, tags: { type: "resource" } },
      ],
      "investigate",
      "run-1",
    ),
    [{
      label: "@swamp/workflow-summary",
      to: {
        view: "workflows",
        detail: {
          kind: "runReport",
          workflowName: "investigate",
          runId: "run-1",
          reportName: "@swamp/workflow-summary",
        },
      },
    }],
  );
  assertEquals(workflowReportLinks(undefined, "w", "r"), []);
});

Deno.test("dataRowLink: only model-owned rows with a name get a link", () => {
  assertEquals(
    dataRowLink({ name: "state", modelName: "incidents", modelType: "x/y" }),
    {
      view: "models",
      detail: {
        kind: "data",
        modelName: "incidents",
        modelType: "x/y",
        dataName: "state",
      },
    },
  );
  assertEquals(dataRowLink({ name: "state", modelName: "" }), null);
  assertEquals(
    dataRowLink({ name: "r", modelName: "wf", modelType: "workflow" }),
    null,
  );
});

Deno.test("isWorkflowOwned: only workflow-scope rows", () => {
  assertEquals(
    isWorkflowOwned({ name: "r", modelName: "wf", modelType: "workflow" }),
    true,
  );
  assertEquals(
    isWorkflowOwned({ name: "s", modelName: "m", modelType: "command/shell" }),
    false,
  );
  assertEquals(isWorkflowOwned({ name: "s" }), false);
});

Deno.test("behaviorFilterOptions: behavior names only, deduplicated, selection kept", () => {
  const rows = [
    { name: "result", modelName: "echoer", modelType: "command/shell" },
    { name: "log", modelName: "echoer", modelType: "command/shell" },
    {
      name: "report-swamp-workflow-summary",
      modelName: "scan-wf",
      modelType: "workflow",
    },
    { name: "orphan" },
    { name: "state", modelName: "inventory", modelType: "x/y" },
  ];
  assertEquals(behaviorFilterOptions(rows, ""), ["echoer", "inventory"]);
  // A chosen behavior stays selectable while its filtered rows load.
  assertEquals(behaviorFilterOptions([], "inventory"), ["inventory"]);
  assertEquals(behaviorFilterOptions(rows, "inventory"), [
    "inventory",
    "echoer",
  ]);
});

Deno.test("partitionModelData: reports by name and variant, JSON halves hidden", () => {
  const { data, reports } = partitionModelData("collector", [
    { name: "state", tags: { type: "resource" } },
    { name: "report-swamp-method-summary", tags: METHOD_SUMMARY },
    { name: "report-swamp-method-summary-json", tags: METHOD_SUMMARY },
    {
      name: "report-acme-cost-eu",
      tags: {
        type: "report",
        reportName: "@acme/cost",
        varySuffix: "eu",
      },
    },
  ]);
  assertEquals(data.map((d) => d.label), ["state"]);
  assertEquals(reports.map((r) => r.label), [
    "@acme/cost · eu",
    "@swamp/method-summary",
  ]);
  assertEquals(reports[0].to?.detail, {
    kind: "report",
    modelName: "collector",
    reportName: "@acme/cost",
    variant: "eu",
  });
});

Deno.test("displayDataName: decodes percent-escapes for display", () => {
  assertEquals(displayDataName("example%2Fshop"), "example/shop");
  assertEquals(displayDataName("plain-name"), "plain-name");
});

Deno.test("displayDataName: a malformed escape shows the raw name", () => {
  assertEquals(displayDataName("bad%E0%A4%A"), "bad%E0%A4%A");
  assertEquals(displayDataName("100%"), "100%");
});

Deno.test("displayDataName: a name that decodes to control or bidi characters stays raw", () => {
  assertEquals(displayDataName("evil%E2%80%AEtxt.exe"), "evil%E2%80%AEtxt.exe");
  assertEquals(displayDataName("line%0Abreak"), "line%0Abreak");
  assertEquals(displayDataName("a%E2%81%A0b"), "a%E2%81%A0b");
  assertEquals(displayDataName("a%E1%A0%8Eb"), "a%E1%A0%8Eb");
  assertEquals(displayDataName("a%C2%ADb"), "a%C2%ADb");
  assertEquals(displayDataName("a%F3%A0%80%81b"), "a%F3%A0%80%81b");
  assertEquals(displayDataName("a%EF%B8%8Fb"), "a%EF%B8%8Fb");
  assertEquals(displayDataName("caf%C3%A9"), "café");
});

Deno.test("stepArtifactLink: an escaped name reads decoded but links by its raw name", () => {
  const link = stepArtifactLink({
    dataId: "d",
    name: "example%2Fshop",
    version: 3,
    tags: { modelName: "shop" },
  });
  assertEquals(link?.label, "example/shop · v3");
  assertEquals(link?.to, {
    view: "models",
    detail: {
      kind: "data",
      modelName: "shop",
      dataName: "example%2Fshop",
      version: 3,
    },
  });
});

Deno.test("partitionModelData: each link takes its own row's type when the name's rows belong to several types", () => {
  const { data } = partitionModelData("edge-1", [
    { name: "member", modelName: "edge-1", modelType: "swamp/serve-member" },
    { name: "share-1", modelName: "edge-1", modelType: "swamp/serve-share" },
  ]);
  assertEquals(
    data.map((link) => link.to?.detail),
    [
      {
        kind: "data",
        modelName: "edge-1",
        modelType: "swamp/serve-member",
        dataName: "member",
      },
      {
        kind: "data",
        modelName: "edge-1",
        modelType: "swamp/serve-share",
        dataName: "share-1",
      },
    ],
  );
});
