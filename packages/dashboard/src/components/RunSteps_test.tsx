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
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type ApprovalInfo,
  behaviorHref,
  type JobRun,
  outputPreview,
  RunJobList,
  RunJobPanel,
  skipReasonText,
  type StepContext,
  StepList,
  type StepRun,
} from "./RunSteps.tsx";
import { indexDefinition } from "./step_definition.ts";
import { buildRunGraph } from "./run_graph_model.ts";

const DECIDED_AT = "2026-11-12T15:00:00.000Z";

const ctx: StepContext = {
  runStatus: "succeeded",
  run: { workflowName: "nightly", runId: "run-1" },
  now: Date.parse(DECIDED_AT),
  onOpenItem: () => {},
  onNavigate: () => {},
};

function note(approval: ApprovalInfo): string {
  const html = renderToStaticMarkup(
    <StepList
      steps={[{
        name: "gate",
        status: approval.status === "approved" ? "succeeded" : "failed",
        approval,
      }]}
      jobName="review"
      ctx={ctx}
    />,
  );
  const match = html.match(/<div class="rs-note[^"]*">([^<]*)<\/div>/);
  assert(match, `no approval note in ${html}`);
  return match[1];
}

function approved(client?: string): ApprovalInfo {
  return {
    status: "approved",
    approvedBy: "user:alice",
    approvedAt: DECIDED_AT,
    ...(client !== undefined ? { client } : {}),
  };
}

function rejected(client?: string): ApprovalInfo {
  return {
    status: "rejected",
    rejectedBy: "user:alice",
    rejectedAt: DECIDED_AT,
    reason: "not today",
    ...(client !== undefined ? { client } : {}),
  };
}

Deno.test("StepList: an approval names the integration client it came through", () => {
  assertStringIncludes(
    note(approved("integration:slackwater")),
    "Approved by user:alice via integration:slackwater at ",
  );
});

Deno.test("StepList: a rejection names the integration client it came through", () => {
  const text = note(rejected("integration:slackwater"));
  assertStringIncludes(
    text,
    "Rejected by user:alice via integration:slackwater at ",
  );
  assert(text.endsWith(": not today"));
});

Deno.test("StepList: a decision through a direct client reads as before", () => {
  assertStringIncludes(
    note(approved("direct:dashboard")),
    "Approved by user:alice at ",
  );
  assertStringIncludes(
    note(rejected("direct:cli")),
    "Rejected by user:alice at ",
  );
});

Deno.test("StepList: a decision with no recorded client reads as before", () => {
  assertStringIncludes(note(approved()), "Approved by user:alice at ");
  assertStringIncludes(note(rejected()), "Rejected by user:alice at ");
});

Deno.test("StepList: a decision names who decided by the username serve recorded", () => {
  const approvedText = note({
    status: "approved",
    approvedBy: "user:0f3a-sub",
    approvedByUsername: "alice",
    approvedAt: DECIDED_AT,
    client: "integration:slackwater",
  });
  assertStringIncludes(
    approvedText,
    "Approved by user:alice via integration:slackwater at ",
  );
  assert(!approvedText.includes("0f3a-sub"));
  const rejectedText = note({
    status: "rejected",
    rejectedBy: "user:0f3a-sub",
    rejectedByUsername: "alice",
    rejectedAt: DECIDED_AT,
  });
  assertStringIncludes(rejectedText, "Rejected by user:alice at ");
  assert(!rejectedText.includes("0f3a-sub"));
});

Deno.test("skipReasonText: a guard skip shows what the guard returned", () => {
  assertEquals(
    skipReasonText({ kind: "guarded", expression: "x < 0.5", result: true }),
    "Skipped by its guard: x < 0.5 → true",
  );
});

Deno.test("skipReasonText: a guard skip recorded without a result shows only the expression", () => {
  assertEquals(
    skipReasonText({ kind: "guarded", expression: "x < 0.5" }),
    "Skipped by its guard: x < 0.5",
  );
});

const prDefinition = {
  jobs: [{
    name: "pr",
    description: "Fetch GitHub PR overview",
    steps: [{
      name: "pr",
      description: "Read the description, checks and commit IDs.",
      task: {
        type: "model_method",
        modelIdOrName: "github-pr",
        methodName: "get_pull_request_context",
        inputs: { repo: "${{ inputs.repo }}", number: "${{ inputs.pr }}" },
      },
    }],
  }],
};

const prStep: StepRun = { name: "pr", status: "succeeded" };

function steps(step: StepRun, definition: unknown = prDefinition): string {
  return renderToStaticMarkup(
    <StepList
      steps={[step]}
      jobName="pr"
      ctx={{
        ...ctx,
        definition: indexDefinition(
          definition as Parameters<typeof indexDefinition>[0],
        ),
      }}
    />,
  );
}

Deno.test("StepList: a step shows its description, behavior, method and input names", () => {
  const html = steps(prStep);
  assertStringIncludes(
    html,
    '<div class="rs-step-desc">Read the description, checks and commit IDs.</div>',
  );
  assertStringIncludes(
    html,
    `href="${behaviorHref("github-pr", "get_pull_request_context")}"`,
  );
  assertStringIncludes(html, "<code>get_pull_request_context</code>");
  assertStringIncludes(html, ">repo, number</span>");
  assert(!html.includes("inputs.repo"), "input values stay out of the panel");
});

Deno.test("behaviorHref: opens the behavior page on the method's details", () => {
  assertEquals(
    behaviorHref("github-pr", "get_pull_request_context"),
    "/dashboard/behaviors/github-pr?inspect=method%3Aget_pull_request_context",
  );
  assertEquals(behaviorHref("github-pr"), "/dashboard/behaviors/github-pr");
});

Deno.test("StepList: without a definition a step reads as before", () => {
  const html = steps(prStep, null);
  assert(!html.includes("rs-step-desc"));
  assert(!html.includes("rs-step-what"));
});

Deno.test("StepList: what a step produced is labelled output, saved and report", () => {
  const html = steps({
    ...prStep,
    outputs: { url: "u", number: 7, title: "t", head: "h", base: "b" },
    dataArtifacts: [
      {
        dataId: "d1",
        name: "pull%2Frequest",
        version: 1,
        tags: { modelName: "github-pr" },
      },
      {
        dataId: "r1",
        name: "report-swamp-method-summary",
        version: 4,
        tags: {
          type: "report",
          reportName: "@swamp/method-summary",
          reportScope: "method",
          modelName: "github-pr",
          methodName: "get_pull_request_context",
        },
      },
    ],
  });
  assertStringIncludes(html, ">Step output</span>");
  assertStringIncludes(html, "{ url, number, title, head, … }");
  assertStringIncludes(html, ">View JSON</span>");
  assertStringIncludes(html, ">Saved</span>");
  assertStringIncludes(html, ">pull/request · v1</a>");
  assertStringIncludes(html, 'title="Open pull%2Frequest v1"');
  assertStringIncludes(html, ">Step report</span>");
  assertStringIncludes(html, ">@swamp/method-summary</a>");
  assert(!html.includes(">Outputs<"), "the old label is gone");
});

Deno.test("StepList: a saved item links to the version the run recorded, not to its behavior's name", () => {
  const html = renderToStaticMarkup(
    <StepList
      steps={[{
        name: "s",
        status: "succeeded",
        dataArtifacts: [{
          dataId: "d-1",
          name: "result",
          version: 2,
          tags: { type: "resource", modelName: "shared" },
        }],
      }]}
      jobName="review"
      ctx={ctx}
    />,
  );
  assertStringIncludes(
    html,
    "/workflows/nightly/runs/run-1/data/result/versions/2/id/d-1",
  );
  assert(!html.includes("behaviors/shared/data"));
});

Deno.test("outputPreview: lists up to four keys", () => {
  assertEquals(outputPreview({ a: 1, b: 2 }), "{ a, b }");
  assertEquals(
    outputPreview({ a: 1, b: 2, c: 3, d: 4, e: 5 }),
    "{ a, b, c, d, … }",
  );
});

const prJob: JobRun = { name: "pr", status: "succeeded", steps: [prStep] };
const prGraph = buildRunGraph(
  { status: "succeeded", jobs: [prJob] },
  prDefinition,
);

Deno.test("RunJobPanel: the job keeps its name as heading and shows its description", () => {
  const html = renderToStaticMarkup(
    <RunJobPanel
      job={prJob}
      graph={prGraph}
      ctx={{ ...ctx, definition: indexDefinition(prDefinition) }}
      onClose={() => {}}
    />,
  );
  assertStringIncludes(html, ">pr</h2>");
  assertStringIncludes(
    html,
    '<p class="rj-desc">Fetch GitHub PR overview</p>',
  );
});

Deno.test("RunJobList: each job shows its description", () => {
  const html = renderToStaticMarkup(
    <RunJobList
      jobs={[prJob]}
      graph={prGraph}
      ctx={{ ...ctx, definition: indexDefinition(prDefinition) }}
    />,
  );
  assertStringIncludes(
    html,
    '<p class="rj-desc">Fetch GitHub PR overview</p>',
  );
});
