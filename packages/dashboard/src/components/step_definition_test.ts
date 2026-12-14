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
import { indexDefinition, stepFacts } from "./step_definition.ts";

const definition = {
  jobs: [
    {
      name: "fetch",
      description: "Fetch the PR",
      steps: [{
        name: "run",
        description: "Read the overview",
        task: {
          type: "model_method",
          modelIdOrName: "github-pr",
          methodName: "get_context",
          inputs: { repo: "x", number: "y" },
        },
      }],
    },
    {
      name: "review",
      steps: [
        {
          name: "run",
          task: {
            type: "model_method",
            modelIdOrName: "reviewer",
            methodName: "review",
          },
        },
        { name: "gate", task: { type: "manual_approval" } },
        {
          name: "direct",
          task: {
            type: "model_method",
            modelName: "scratch",
            methodName: "go",
          },
        },
      ],
    },
  ],
};

const index = indexDefinition(definition);

Deno.test("indexDefinition: steps are kept per job, so a shared step name does not collide", () => {
  assertEquals(
    stepFacts(index, "fetch", { name: "run" })?.behavior,
    "github-pr",
  );
  assertEquals(
    stepFacts(index, "review", { name: "run" })?.behavior,
    "reviewer",
  );
  assertEquals(index.get("fetch")?.description, "Fetch the PR");
  assertEquals(index.get("review")?.description, undefined);
});

Deno.test("stepFacts: a behavior step gives its description, method and input names", () => {
  assertEquals(stepFacts(index, "fetch", { name: "run" }), {
    description: "Read the overview",
    taskType: "model_method",
    behavior: "github-pr",
    method: "get_context",
    inputs: ["repo", "number"],
  });
});

Deno.test("stepFacts: a direct type execution names its behavior by modelName", () => {
  assertEquals(
    stepFacts(index, "review", { name: "direct" })?.behavior,
    "scratch",
  );
});

Deno.test("stepFacts: a non-behavior step has a task type and no behavior", () => {
  const facts = stepFacts(index, "review", { name: "gate" });
  assertEquals(facts?.taskType, "manual_approval");
  assertEquals(facts?.behavior, undefined);
  assertEquals(facts?.inputs, []);
});

Deno.test("stepFacts: a step the definition lacks, such as a forEach expansion, gets nothing", () => {
  assertEquals(stepFacts(index, "fetch", { name: "run-eu-west-1" }), undefined);
  assertEquals(
    stepFacts(indexDefinition(null), "fetch", { name: "run" }),
    undefined,
  );
});

Deno.test("stepFacts: the run's own tags name the behavior and method over the definition", () => {
  const facts = stepFacts(index, "fetch", {
    name: "run",
    dataArtifacts: [
      {
        dataId: "a",
        name: "pr",
        version: 1,
        tags: { modelName: "github-pr-v2" },
      },
      {
        dataId: "b",
        name: "report-swamp-method-summary",
        version: 1,
        tags: {
          type: "report",
          reportName: "@swamp/method-summary",
          reportScope: "method",
          modelName: "github-pr-v2",
          methodName: "get_context_v2",
        },
      },
    ],
  });
  assertEquals(facts?.behavior, "github-pr-v2");
  assertEquals(facts?.method, "get_context_v2");
  assertEquals(facts?.description, "Read the overview");
});

Deno.test("stepFacts: a saved item without a method report takes the method from the definition", () => {
  const facts = stepFacts(index, "fetch", {
    name: "run",
    dataArtifacts: [
      { dataId: "a", name: "pr", version: 1, tags: { modelName: "github-pr" } },
    ],
  });
  assertEquals(facts?.method, "get_context");
});

Deno.test("stepFacts: conflicting or workflow-scope tags fall back to the definition", () => {
  const facts = stepFacts(index, "fetch", {
    name: "run",
    dataArtifacts: [
      { dataId: "a", name: "x", version: 1, tags: { modelName: "one" } },
      { dataId: "b", name: "y", version: 1, tags: { modelName: "two" } },
      {
        dataId: "c",
        name: "report-swamp-workflow-summary",
        version: 1,
        tags: { type: "report", reportScope: "workflow", modelName: "wf" },
      },
    ],
  });
  assertEquals(facts?.behavior, "github-pr");
});

Deno.test("stepFacts: an expanded step that saved data still names its behavior", () => {
  const facts = stepFacts(index, "fetch", {
    name: "run-eu-west-1",
    dataArtifacts: [
      { dataId: "a", name: "x", version: 1, tags: { modelName: "github-pr" } },
    ],
  });
  assertEquals(facts, {
    description: undefined,
    taskType: undefined,
    behavior: "github-pr",
    method: undefined,
    inputs: [],
  });
});

Deno.test("stepFacts: an expression for the behavior or method names nothing", () => {
  const facts = stepFacts(
    indexDefinition({
      jobs: [{
        name: "j",
        steps: [{
          name: "s",
          task: {
            type: "model_method",
            modelIdOrName: "${{ inputs.model }}",
            methodName: "${{ inputs.method }}",
            inputs: { a: 1 },
          },
        }],
      }],
    }),
    "j",
    { name: "s" },
  );
  assertEquals(facts?.behavior, undefined);
  assertEquals(facts?.method, undefined);
  assertEquals(facts?.inputs, ["a"]);
});

Deno.test("stepFacts: a report's method is not paired with the definition's behavior", () => {
  const facts = stepFacts(index, "fetch", {
    name: "run",
    dataArtifacts: [
      { dataId: "a", name: "x", version: 1, tags: { modelName: "one" } },
      { dataId: "b", name: "y", version: 1, tags: { modelName: "two" } },
      {
        dataId: "c",
        name: "report-swamp-method-summary",
        version: 1,
        tags: {
          type: "report",
          reportScope: "method",
          modelName: "one",
          methodName: "other_method",
        },
      },
    ],
  });
  assertEquals(facts?.behavior, "github-pr");
  assertEquals(facts?.method, "get_context");
});

Deno.test("stepFacts: a definition's method is not paired with a different behavior from tags", () => {
  const facts = stepFacts(index, "fetch", {
    name: "run",
    dataArtifacts: [
      { dataId: "a", name: "x", version: 1, tags: { modelName: "legacy-pr" } },
    ],
  });
  assertEquals(facts?.behavior, "legacy-pr");
  assertEquals(facts?.method, undefined);
});

Deno.test("stepFacts: a definition naming its behavior by id keeps its method beside the tags' name", () => {
  const byId = indexDefinition({
    jobs: [{
      name: "j",
      steps: [{
        name: "s",
        task: {
          type: "model_method",
          modelIdOrName: "832e6eb7-ba99-4bb0-af27-42bad1898900",
          methodName: "execute",
        },
      }],
    }],
  });
  const facts = stepFacts(byId, "j", {
    name: "s",
    dataArtifacts: [
      { dataId: "a", name: "x", version: 1, tags: { modelName: "github-pr" } },
    ],
  });
  assertEquals(facts?.behavior, "github-pr");
  assertEquals(facts?.method, "execute");
});
