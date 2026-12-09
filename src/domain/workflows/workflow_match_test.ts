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
import { matchWorkflow } from "./workflow_match.ts";
import { parseWorkflowQuery } from "./workflow_query.ts";
import {
  createWorkflowSummary,
  type WorkflowSummaryProps,
} from "./workflow_summary.ts";

const DEPLOY: WorkflowSummaryProps = {
  id: "wf-1",
  name: "deploy-web",
  description: "Deploy the web tier to production",
  tags: { env: "Prod", team: "platform" },
  references: {
    definitions: ["web-server"],
    types: ["@swamp/aws/ec2"],
    workflows: ["notify-slack"],
  },
};

function matches(text: string, props: WorkflowSummaryProps = DEPLOY) {
  return matchWorkflow(parseWorkflowQuery(text), createWorkflowSummary(props));
}

Deno.test("matchWorkflow: every term must match id, name, description or a tag value", () => {
  assertEquals(matches("deploy production"), true);
  assertEquals(matches("WEB prod"), true);
  assertEquals(matches("platform"), true);
  assertEquals(matches("wf-1"), true);
  assertEquals(matches("deploy staging"), false);
  assertEquals(matches('"deploy production"'), false);
});

Deno.test("matchWorkflow: a term never matches a tag key or a reference", () => {
  assertEquals(matches("team"), false);
  assertEquals(matches("notify-slack"), false);
});

Deno.test("matchWorkflow: tag filters match key and value ignoring case", () => {
  assertEquals(matches("tag:env=prod"), true);
  assertEquals(matches("tag:ENV"), true);
  assertEquals(matches("tag:env=staging"), false);
  assertEquals(matches("tag:owner"), false);
});

Deno.test("matchWorkflow: uses: matches a definition name ignoring case", () => {
  assertEquals(matches("uses:web-server"), true);
  assertEquals(matches("uses:WEB-SERVER"), true);
  assertEquals(matches("uses:web"), false);
});

Deno.test("matchWorkflow: uses: matches a type or a type above it", () => {
  assertEquals(matches("uses:@swamp/aws/ec2"), true);
  assertEquals(matches("uses:@swamp/aws"), true);
  assertEquals(matches("uses:@swamp::aws"), true);
  assertEquals(matches("uses:@swamp/aw"), false);
  assertEquals(matches("uses:@swamp/aws/ec2/instance"), false);
});

Deno.test("matchWorkflow: uses: matches a type a step reaches through a definition", () => {
  const summary = {
    ...createWorkflowSummary(DEPLOY),
    typesFromDefinitions: ["@swamp/kubernetes/deployment"],
  };
  const hit = (text: string) =>
    matchWorkflow(parseWorkflowQuery(text), summary);
  assertEquals(hit("uses:@swamp/kubernetes/deployment"), true);
  assertEquals(hit("uses:@swamp/kubernetes"), true);
  assertEquals(hit("uses:@swamp::Kubernetes::Deployment"), true);
  assertEquals(hit("uses:@swamp/kube"), false);
  assertEquals(matches("uses:@swamp/kubernetes/deployment"), false);
});

Deno.test("matchWorkflow: uses: matches a nested workflow name, one level deep", () => {
  assertEquals(matches("uses:notify-slack"), true);
  assertEquals(matches("uses:Notify-Slack"), true);
});

Deno.test("matchWorkflow: workspace: holds only for a registered repo of that name", () => {
  const registered = { ...DEPLOY, workspace: { name: "Infra", folder: "/r" } };
  assertEquals(matches("workspace:infra", registered), true);
  assertEquals(matches("workspace:other", registered), false);
  assertEquals(matches("workspace:infra"), false);
});

Deno.test("matchWorkflow: type: is free text in a workflow query", () => {
  assertEquals(matches("type:aws"), false);
  assertEquals(
    matches("type:aws", { ...DEPLOY, description: "runs type:aws steps" }),
    true,
  );
});

Deno.test("matchWorkflow: an empty query matches every workflow", () => {
  assertEquals(matches(""), true);
  assertEquals(matches("", { id: "x", name: "y" }), true);
});
