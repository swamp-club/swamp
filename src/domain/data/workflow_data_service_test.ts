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
import { WorkflowDataService } from "./workflow_data_service.ts";
import { Data } from "./data.ts";
import { ModelType } from "../models/model_type.ts";
import { WorkflowRun } from "../workflows/workflow_run.ts";
import type { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import type { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { computeDefinitionHash } from "../models/model_output.ts";
import {
  type createDefinitionId,
  Definition,
} from "../definitions/definition.ts";

import "../models/models.ts";

async function createTestData(
  name: string,
  tags: Record<string, string> = { type: "resource" },
): Promise<Data> {
  const definitionHash = await computeDefinitionHash({
    type: "model-method",
    ref: "test:create",
  });
  return Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags,
    ownerDefinition: {
      definitionHash,
      ownerType: "model-method",
      ownerRef: "test:create",
    },
  });
}

function createMockDataRepo(
  globalData: Array<{ data: Data; modelType: ModelType; modelId: string }>,
  storedVersions: Array<
    { data: Data; modelType: ModelType; modelId: string }
  > = globalData,
): FileSystemUnifiedDataRepository {
  return {
    findAllGlobal: () => Promise.resolve(globalData),
    findByName: (
      type: ModelType,
      modelId: string,
      dataName: string,
      version?: number,
    ) => {
      const matches = storedVersions.filter((item) =>
        item.modelType.normalized === type.normalized &&
        item.modelId === modelId && item.data.name === dataName
      );
      if (version !== undefined) {
        return Promise.resolve(
          matches.find((item) => item.data.version === version)?.data ?? null,
        );
      }
      const latest = matches.sort((a, b) => b.data.version - a.data.version)[0];
      return Promise.resolve(latest?.data ?? null);
    },
    getContentPath: (
      type: ModelType,
      modelId: string,
      dataName: string,
      version: number,
    ) => `.swamp/data/${type.normalized}/${modelId}/${dataName}/${version}/raw`,
  } as unknown as FileSystemUnifiedDataRepository;
}

function createMockDefinitionRepo(
  definitions: Map<string, Definition> = new Map(),
): YamlDefinitionRepository {
  return {
    findById: (_type: ModelType, id: ReturnType<typeof createDefinitionId>) => {
      return Promise.resolve(definitions.get(id as string) ?? null);
    },
  } as unknown as YamlDefinitionRepository;
}

const TEST_RUN_ID = "550e8400-e29b-41d4-a716-446655440001";
const TEST_WORKFLOW_ID = "550e8400-e29b-41d4-a716-446655440002";
const TEST_GC_DATA_ID = "550e8400-e29b-41d4-a716-446655440099";
const TEST_MODEL_ID = "550e8400-e29b-41d4-a716-446655440003";

function createTestRun(
  steps: Array<{
    stepName: string;
    artifacts: Array<
      {
        dataId: string;
        name: string;
        version: number;
        tags: Record<string, string>;
      }
    >;
  }>,
): WorkflowRun {
  return WorkflowRun.fromData({
    id: TEST_RUN_ID,
    workflowId: TEST_WORKFLOW_ID,
    workflowName: "test-workflow",
    status: "succeeded",
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    jobs: [{
      jobName: "main",
      status: "succeeded",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      steps: steps.map((s) => ({
        stepName: s.stepName,
        status: "succeeded",
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        dataArtifacts: s.artifacts,
      })),
    }],
  });
}

Deno.test("WorkflowDataService.findAllForWorkflowRun returns data from run artifacts", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const data1 = await createTestData("vpc-state", {
    type: "resource",
    workflow: "test",
    step: "create",
  });
  const data2 = await createTestData("vpc-log", {
    type: "log",
    workflow: "test",
    step: "create",
  });

  const globalData = [
    { data: data1, modelType, modelId: TEST_MODEL_ID },
    { data: data2, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [
      {
        dataId: data1.id,
        name: "vpc-state",
        version: 1,
        tags: { type: "resource", workflow: "test", step: "create" },
      },
      {
        dataId: data2.id,
        name: "vpc-log",
        version: 1,
        tags: { type: "log", workflow: "test", step: "create" },
      },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 2);
  assertEquals(result[0].data.name, "vpc-state");
  assertEquals(result[1].data.name, "vpc-log");
  assertEquals(result[0].jobName, "main");
  assertEquals(result[0].stepName, "create");
});

Deno.test("WorkflowDataService.findAllForWorkflowRun skips GC'd data", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const data1 = await createTestData("vpc-state");

  // Only data1 exists in the repo; data2 (dataId "gc-removed") was GC'd
  const globalData = [
    { data: data1, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [
      {
        dataId: data1.id,
        name: "vpc-state",
        version: 1,
        tags: { type: "resource" },
      },
      {
        dataId: TEST_GC_DATA_ID,
        name: "deleted-data",
        version: 1,
        tags: { type: "data" },
      },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].data.name, "vpc-state");
});

Deno.test("WorkflowDataService.findAllForWorkflowRun returns empty for runs with no artifacts", async () => {
  const run = createTestRun([{
    stepName: "shell-step",
    artifacts: [],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo([]),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 0);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun resolves model names", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const data1 = await createTestData("vpc-state");

  const definitions = new Map<string, Definition>();
  definitions.set(
    TEST_MODEL_ID,
    Definition.fromData({
      id: TEST_MODEL_ID,
      name: "my-vpc",
      version: 1,
      tags: {},
      globalArguments: {},
      methods: {},
      inputs: undefined,
    }),
  );

  const globalData = [
    { data: data1, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [
      {
        dataId: data1.id,
        name: "vpc-state",
        version: 1,
        tags: { type: "resource" },
      },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(definitions),
    createMockDataRepo(globalData),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].modelName, "my-vpc");
});

async function namedOwnerResult(
  tags: Record<string, string>,
  definitions: Map<string, Definition> = new Map(),
) {
  const modelType = ModelType.create("command/shell");
  const data = await createTestData("log", tags);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(definitions),
    createMockDataRepo([{ data, modelType, modelId: TEST_MODEL_ID }]),
  );
  return await service.findAllForWorkflowRun(
    createTestRun([{ stepName: "run", artifacts: [refFor(data)] }]),
  );
}

Deno.test("WorkflowDataService.findAllForWorkflowRun: a deleted definition's data is named as it recorded, not by id", async () => {
  const result = await namedOwnerResult({
    type: "resource",
    modelName: "echoer",
  });
  assertEquals(result.length, 1);
  assertEquals(result[0].modelId, TEST_MODEL_ID);
  assertEquals(result[0].modelName, "echoer");
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: a deleted definition's data with no recorded name is named by id", async () => {
  const untagged: Record<string, string>[] = [
    { type: "resource" },
    { type: "resource", modelName: "" },
  ];
  for (const tags of untagged) {
    const result = await namedOwnerResult(tags);
    assertEquals(result[0].modelName, TEST_MODEL_ID, JSON.stringify(tags));
  }
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: a renamed definition names its data by the current name, not the recorded one", async () => {
  const definitions = new Map<string, Definition>([[
    TEST_MODEL_ID,
    Definition.fromData({
      id: TEST_MODEL_ID,
      name: "renamed-echoer",
      version: 1,
      tags: {},
      globalArguments: {},
      methods: {},
      inputs: undefined,
    }),
  ]]);
  const result = await namedOwnerResult(
    { type: "resource", modelName: "echoer" },
    definitions,
  );
  assertEquals(result[0].modelName, "renamed-echoer");
});

Deno.test("WorkflowDataService.findByNameInWorkflowRun finds data by name", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const data1 = await createTestData("vpc-state");
  const data2 = await createTestData("vpc-log");

  const globalData = [
    { data: data1, modelType, modelId: TEST_MODEL_ID },
    { data: data2, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [
      {
        dataId: data1.id,
        name: "vpc-state",
        version: 1,
        tags: { type: "resource" },
      },
      { dataId: data2.id, name: "vpc-log", version: 1, tags: { type: "log" } },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findByNameInWorkflowRun(run, "vpc-state");
  assertEquals(result !== null, true);
  assertEquals(result!.data.name, "vpc-state");
});

Deno.test("WorkflowDataService.findByNameInWorkflowRun returns null for non-existent name", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const data1 = await createTestData("vpc-state");

  const globalData = [
    { data: data1, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [
      {
        dataId: data1.id,
        name: "vpc-state",
        version: 1,
        tags: { type: "resource" },
      },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findByNameInWorkflowRun(run, "nonexistent");
  assertEquals(result, null);
});

Deno.test("WorkflowDataService.findByNameInWorkflowRun: falls back to specName tag when instance name differs", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const data1 = await createTestData("classification-main", {
    type: "resource",
    specName: "classification",
  });

  const globalData = [
    { data: data1, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "classify",
    artifacts: [
      {
        dataId: data1.id,
        name: "classification-main",
        version: 1,
        tags: { type: "resource", specName: "classification" },
      },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findByNameInWorkflowRun(run, "classification");
  assertEquals(result !== null, true);
  assertEquals(result!.data.name, "classification-main");
  assertEquals(result!.stepName, "classify");
});

Deno.test("WorkflowDataService.findByNameInWorkflowRun: exact name match takes priority over specName", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const exactMatch = await createTestData("classification", {
    type: "resource",
    specName: "something-else",
  });
  const specMatch = await createTestData("classification-main", {
    type: "resource",
    specName: "classification",
  });

  const globalData = [
    { data: exactMatch, modelType, modelId: TEST_MODEL_ID },
    { data: specMatch, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "step1",
    artifacts: [
      {
        dataId: exactMatch.id,
        name: "classification",
        version: 1,
        tags: { type: "resource", specName: "something-else" },
      },
      {
        dataId: specMatch.id,
        name: "classification-main",
        version: 1,
        tags: { type: "resource", specName: "classification" },
      },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findByNameInWorkflowRun(run, "classification");
  assertEquals(result !== null, true);
  assertEquals(result!.data.name, "classification");
});

Deno.test("WorkflowDataService.findByNameInWorkflowRun: specName fallback skips data without specName tag", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const data1 = await createTestData("some-data", {
    type: "resource",
  });

  const globalData = [
    { data: data1, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "step1",
    artifacts: [
      {
        dataId: data1.id,
        name: "some-data",
        version: 1,
        tags: { type: "resource" },
      },
    ],
  }]);

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findByNameInWorkflowRun(run, "nonexistent");
  assertEquals(result, null);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun resolves workflow-scope artifacts", async () => {
  const workflowModelType = ModelType.create("workflow");
  const wfReportData = await createTestData("report-swamp-workflow-summary", {
    type: "report",
    reportName: "@swamp/workflow-summary",
    reportScope: "workflow",
  });

  const globalData = [
    {
      data: wfReportData,
      modelType: workflowModelType,
      modelId: TEST_WORKFLOW_ID,
    },
  ];

  const run = WorkflowRun.fromData({
    id: TEST_RUN_ID,
    workflowId: TEST_WORKFLOW_ID,
    workflowName: "test-workflow",
    status: "succeeded",
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    jobs: [{
      jobName: "main",
      status: "succeeded",
      steps: [{ stepName: "noop", status: "succeeded" }],
    }],
    workflowDataArtifacts: [{
      dataId: wfReportData.id,
      name: "report-swamp-workflow-summary",
      version: 1,
      tags: {
        type: "report",
        reportName: "@swamp/workflow-summary",
        reportScope: "workflow",
      },
    }],
  });

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].data.name, "report-swamp-workflow-summary");
  assertEquals(result[0].modelType.normalized, "workflow");
  // named by the workflow, not its id, matching the tags.modelName search that
  // authorization relies on
  assertEquals(result[0].modelName, "test-workflow");
  assertEquals(result[0].modelId, TEST_WORKFLOW_ID);
  assertEquals(result[0].jobName, undefined);
  assertEquals(result[0].stepName, undefined);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun returns both step and workflow-scope artifacts", async () => {
  const stepModelType = ModelType.create("aws/ec2/vpc");
  const stepData = await createTestData("vpc-state");
  const wfModelType = ModelType.create("workflow");
  const wfReportData = await createTestData("report-swamp-workflow-summary", {
    type: "report",
    reportScope: "workflow",
  });

  const globalData = [
    { data: stepData, modelType: stepModelType, modelId: TEST_MODEL_ID },
    {
      data: wfReportData,
      modelType: wfModelType,
      modelId: TEST_WORKFLOW_ID,
    },
  ];

  const run = WorkflowRun.fromData({
    id: TEST_RUN_ID,
    workflowId: TEST_WORKFLOW_ID,
    workflowName: "test-workflow",
    status: "succeeded",
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    jobs: [{
      jobName: "main",
      status: "succeeded",
      steps: [{
        stepName: "create",
        status: "succeeded",
        dataArtifacts: [{
          dataId: stepData.id,
          name: "vpc-state",
          version: 1,
          tags: { type: "resource" },
        }],
      }],
    }],
    workflowDataArtifacts: [{
      dataId: wfReportData.id,
      name: "report-swamp-workflow-summary",
      version: 1,
      tags: { type: "report", reportScope: "workflow" },
    }],
  });

  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(globalData),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 2);

  const stepItem = result.find((r) => r.data.name === "vpc-state");
  if (!stepItem) throw new Error("expected step artifact");
  assertEquals(stepItem.jobName, "main");
  assertEquals(stepItem.stepName, "create");

  const wfItem = result.find((r) =>
    r.data.name === "report-swamp-workflow-summary"
  );
  if (!wfItem) throw new Error("expected workflow-scope artifact");
  assertEquals(wfItem.jobName, undefined);
  assertEquals(wfItem.stepName, undefined);
});

const OTHER_MODEL_ID = "550e8400-e29b-41d4-a716-446655440004";
const OTHER_RUN_ID = "550e8400-e29b-41d4-a716-446655440005";

async function createRunData(
  name: string,
  runId: string,
  version = 1,
  extraTags: Record<string, string> = {},
): Promise<Data> {
  const definitionHash = await computeDefinitionHash({
    type: "model-method",
    ref: "test:create",
  });
  return Data.create({
    name,
    version,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: {
      type: "resource",
      specName: name,
      workflowRunId: runId,
      ...extraTags,
    },
    ownerDefinition: {
      definitionHash,
      ownerType: "model-method",
      ownerRef: "test:create",
      workflowRunId: runId,
    },
  });
}

function refFor(data: Data) {
  return {
    dataId: data.id,
    name: data.name,
    version: data.version,
    tags: { ...data.tags },
  };
}

Deno.test("WorkflowDataService.findAllForWorkflowRun: resolves an older run's artifact at its recorded version", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const v1 = await createRunData("result", TEST_RUN_ID, 1);
  const v2 = await createRunData("result", OTHER_RUN_ID, 2);
  const latest = [{ data: v2, modelType, modelId: TEST_MODEL_ID }];
  const stored = [{ data: v1, modelType, modelId: TEST_MODEL_ID }, ...latest];

  const run = createTestRun([{ stepName: "create", artifacts: [refFor(v1)] }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(latest, stored),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].data.version, 1);
  assertEquals(result[0].data.id, v1.id);
  assertEquals(
    result[0].contentPath,
    `.swamp/data/aws/ec2/vpc/${TEST_MODEL_ID}/result/1/raw`,
  );
});

Deno.test("WorkflowDataService.findByNameInWorkflowRun: explicit version selects the run's own version", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const v1 = await createRunData("result", TEST_RUN_ID, 1);
  const v2 = await createRunData("result", OTHER_RUN_ID, 2);
  const latest = [{ data: v2, modelType, modelId: TEST_MODEL_ID }];
  const stored = [{ data: v1, modelType, modelId: TEST_MODEL_ID }, ...latest];

  const run = createTestRun([{ stepName: "create", artifacts: [refFor(v1)] }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(latest, stored),
  );

  const found = await service.findByNameInWorkflowRun(run, "result", 1);
  assertEquals(found?.data.version, 1);

  // Version 2 exists on disk but was produced by a different run.
  const other = await service.findByNameInWorkflowRun(run, "result", 2);
  assertEquals(other, null);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: never returns a same-named item from another model", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const ours = await createRunData("result", TEST_RUN_ID, 1);
  const theirs = await createRunData("result", OTHER_RUN_ID, 1);
  // Our recorded version was GC'd; only the other model's v1 remains.
  const global = [{ data: theirs, modelType, modelId: OTHER_MODEL_ID }];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [refFor(ours)],
  }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 0);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: picks the owning model when several share a data name", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const theirs = await createRunData("result", OTHER_RUN_ID, 1);
  const ours = await createRunData("result", TEST_RUN_ID, 1);
  const global = [
    { data: theirs, modelType, modelId: OTHER_MODEL_ID },
    { data: ours, modelType, modelId: TEST_MODEL_ID },
  ];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [refFor(ours)],
  }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].modelId, TEST_MODEL_ID);
  assertEquals(result[0].data.id, ours.id);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: versions sharing one id resolve to the recorded version", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const v1 = await createRunData("result", TEST_RUN_ID, 1);
  // withNewVersion keeps the id, so id alone cannot identify the version.
  const v2 = v1.withNewVersion({ version: 2 });
  const latest = [{ data: v2, modelType, modelId: TEST_MODEL_ID }];
  const stored = [{ data: v1, modelType, modelId: TEST_MODEL_ID }, ...latest];

  const run = createTestRun([{ stepName: "create", artifacts: [refFor(v1)] }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(latest, stored),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].data.version, 1);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: accepts a recorded version owned by the run when the dataId differs", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const stored = await createRunData("result", TEST_RUN_ID, 1);
  const global = [{ data: stored, modelType, modelId: TEST_MODEL_ID }];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [{ ...refFor(stored), dataId: TEST_GC_DATA_ID }],
  }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].data.id, stored.id);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: a GC'd recorded version does not fall back to the latest", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const v1 = await createRunData("result", TEST_RUN_ID, 1);
  const v2 = await createRunData("result", OTHER_RUN_ID, 2);
  // v1 was garbage-collected; only v2 remains on disk.
  const global = [{ data: v2, modelType, modelId: TEST_MODEL_ID }];

  const run = createTestRun([{ stepName: "create", artifacts: [refFor(v1)] }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  assertEquals((await service.findAllForWorkflowRun(run)).length, 0);
  assertEquals(await service.findByNameInWorkflowRun(run, "result"), null);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: workflow-scope artifacts resolve at the recorded version", async () => {
  const workflowModelType = ModelType.create("workflow");
  const v1 = await createRunData("report-summary", TEST_RUN_ID, 1);
  const v2 = await createRunData("report-summary", OTHER_RUN_ID, 2);
  const latest = [{
    data: v2,
    modelType: workflowModelType,
    modelId: TEST_WORKFLOW_ID,
  }];
  const stored = [{
    data: v1,
    modelType: workflowModelType,
    modelId: TEST_WORKFLOW_ID,
  }, ...latest];

  const run = WorkflowRun.fromData({
    id: TEST_RUN_ID,
    workflowId: TEST_WORKFLOW_ID,
    workflowName: "test-workflow",
    status: "succeeded",
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    jobs: [],
    workflowDataArtifacts: [refFor(v1)],
  });
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(latest, stored),
  );

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].data.version, 1);
  assertEquals(result[0].modelType.normalized, "workflow");
  assertEquals(result[0].modelId, TEST_WORKFLOW_ID);
});

Deno.test("WorkflowDataService.findByNameInWorkflowRun: without a version, the run's highest recorded version wins", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const v1 = await createRunData("result", TEST_RUN_ID, 1);
  const v2 = await createRunData("result", TEST_RUN_ID, 2);
  const latest = [{ data: v2, modelType, modelId: TEST_MODEL_ID }];
  const stored = [{ data: v1, modelType, modelId: TEST_MODEL_ID }, ...latest];

  const run = createTestRun([
    { stepName: "first", artifacts: [refFor(v1)] },
    { stepName: "second", artifacts: [refFor(v2)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(latest, stored),
  );

  const found = await service.findByNameInWorkflowRun(run, "result");
  assertEquals(found?.data.version, 2);
  assertEquals(found?.stepName, "second");
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: an ambiguous run-id-only match is not returned", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  // Two models wrote "result" v1 in the same run; the step's own v1 is gone.
  const ours = await createRunData("result", TEST_RUN_ID, 1);
  const theirs = await createRunData("result", TEST_RUN_ID, 1);
  const alsoTheirs = await createRunData("result", TEST_RUN_ID, 1);
  const global = [
    { data: theirs, modelType, modelId: OTHER_MODEL_ID },
    { data: alsoTheirs, modelType, modelId: TEST_WORKFLOW_ID },
  ];

  const run = createTestRun([{
    stepName: "create",
    artifacts: [refFor(ours)],
  }]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  assertEquals((await service.findAllForWorkflowRun(run)).length, 0);
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: an unreadable candidate in another model is skipped", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const ours = await createRunData("result", TEST_RUN_ID, 1);
  const theirs = await createRunData("result", OTHER_RUN_ID, 1);
  const global = [
    { data: theirs, modelType, modelId: OTHER_MODEL_ID },
    { data: ours, modelType, modelId: TEST_MODEL_ID },
  ];
  const repo = createMockDataRepo(global);
  const findByName = repo.findByName.bind(repo);
  repo.findByName = (type, modelId, name, version) =>
    modelId === OTHER_MODEL_ID
      ? Promise.reject(new SyntaxError("corrupt metadata"))
      : findByName(type, modelId, name, version);

  const run = createTestRun([{
    stepName: "create",
    artifacts: [refFor(ours)],
  }]);
  const service = new WorkflowDataService(createMockDefinitionRepo(), repo);

  const result = await service.findAllForWorkflowRun(run);
  assertEquals(result.length, 1);
  assertEquals(result[0].modelId, TEST_MODEL_ID);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: reports other steps that wrote the same name", async () => {
  const modelType = ModelType.create("command/shell");
  const first = await createRunData("result", TEST_RUN_ID, 1);
  const second = await createRunData("result", TEST_RUN_ID, 1);
  const global = [
    { data: first, modelType, modelId: TEST_MODEL_ID },
    { data: second, modelType, modelId: OTHER_MODEL_ID },
  ];

  const run = createTestRun([
    { stepName: "checkout", artifacts: [refFor(first)] },
    { stepName: "review", artifacts: [refFor(second)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.stepName, "checkout");
  assertEquals(match?.otherProducers.map((item) => item.stepName), [
    "review",
  ]);
  assertEquals(match?.otherProducers[0].modelId, OTHER_MODEL_ID);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: another producer whose definition is gone is named as its data recorded", async () => {
  const modelType = ModelType.create("command/shell");
  const first = await createRunData("result", TEST_RUN_ID, 1);
  const recordedSecond = await createRunData("result", TEST_RUN_ID, 1, {
    modelName: "reviewer",
  });
  const global = [
    { data: first, modelType, modelId: TEST_MODEL_ID },
    { data: recordedSecond, modelType, modelId: OTHER_MODEL_ID },
  ];

  const run = createTestRun([
    { stepName: "checkout", artifacts: [refFor(first)] },
    { stepName: "review", artifacts: [refFor(recordedSecond)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.otherProducers.map((item) => item.modelName), [
    "reviewer",
  ]);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: a name only one step wrote has no other producers", async () => {
  const modelType = ModelType.create("command/shell");
  const ours = await createRunData("result", TEST_RUN_ID, 1);
  const log = await createRunData("log", TEST_RUN_ID, 1);
  const global = [
    { data: ours, modelType, modelId: TEST_MODEL_ID },
    { data: log, modelType, modelId: OTHER_MODEL_ID },
  ];

  const run = createTestRun([
    { stepName: "checkout", artifacts: [refFor(ours)] },
    { stepName: "review", artifacts: [refFor(log)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.data.id, ours.id);
  assertEquals(match?.otherProducers, []);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: several versions from one step are not other producers", async () => {
  const modelType = ModelType.create("command/shell");
  const v1 = await createRunData("result", TEST_RUN_ID, 1);
  const v2 = v1.withNewVersion({ version: 2 });
  const latest = [{ data: v2, modelType, modelId: TEST_MODEL_ID }];
  const stored = [{ data: v1, modelType, modelId: TEST_MODEL_ID }, ...latest];

  const run = createTestRun([
    { stepName: "retry", artifacts: [refFor(v1), refFor(v2)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(latest, stored),
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.data.version, 2);
  assertEquals(match?.otherProducers, []);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: with a version, only producers holding that version count", async () => {
  const modelType = ModelType.create("command/shell");
  const first = await createRunData("result", TEST_RUN_ID, 1);
  const second = await createRunData("result", TEST_RUN_ID, 2);
  const global = [
    { data: first, modelType, modelId: TEST_MODEL_ID },
    { data: second, modelType, modelId: OTHER_MODEL_ID },
  ];

  const run = createTestRun([
    { stepName: "checkout", artifacts: [refFor(first)] },
    { stepName: "review", artifacts: [refFor(second)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const match = await service.matchByNameInWorkflowRun(run, "result", 1);
  assertEquals(match?.item.stepName, "checkout");
  assertEquals(match?.otherProducers, []);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: the specName fallback also reports other producers", async () => {
  const modelType = ModelType.create("command/shell");
  const first = await createRunData("classification-a", TEST_RUN_ID, 1);
  const second = await createRunData("classification-b", TEST_RUN_ID, 1);
  const specTagged = (data: Data) => ({
    ...refFor(data),
    tags: { ...data.tags, specName: "classification" },
  });
  const withSpec = (data: Data) =>
    Data.fromData({
      ...data.toData(),
      tags: { ...data.tags, specName: "classification" },
    });
  const global = [
    { data: withSpec(first), modelType, modelId: TEST_MODEL_ID },
    { data: withSpec(second), modelType, modelId: OTHER_MODEL_ID },
  ];

  const run = createTestRun([
    { stepName: "classify-a", artifacts: [specTagged(first)] },
    { stepName: "classify-b", artifacts: [specTagged(second)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  const match = await service.matchByNameInWorkflowRun(run, "classification");
  assertEquals(match?.item.stepName, "classify-a");
  assertEquals(match?.otherProducers.map((item) => item.stepName), [
    "classify-b",
  ]);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: one model writing the name from two steps is two producers", async () => {
  const modelType = ModelType.create("command/shell");
  const first = await createRunData("result", TEST_RUN_ID, 1);
  const second = await createRunData("result", TEST_RUN_ID, 2);
  const latest = [{ data: second, modelType, modelId: TEST_MODEL_ID }];
  const stored = [
    { data: first, modelType, modelId: TEST_MODEL_ID },
    ...latest,
  ];

  const run = createTestRun([
    { stepName: "build-a", artifacts: [refFor(first)] },
    { stepName: "build-b", artifacts: [refFor(second)] },
  ]);
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(latest, stored),
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.stepName, "build-b");
  assertEquals(match?.otherProducers.map((item) => item.stepName), [
    "build-a",
  ]);
});

function countingDataRepo(repo: FileSystemUnifiedDataRepository) {
  const calls = { findAllGlobal: 0, findByName: [] as string[] };
  const counted = {
    ...repo,
    findAllGlobal: () => {
      calls.findAllGlobal++;
      return repo.findAllGlobal();
    },
    findByName: (
      type: ModelType,
      modelId: string,
      dataName: string,
      version?: number,
    ) => {
      calls.findByName.push(dataName);
      return repo.findByName(type, modelId, dataName, version);
    },
  } as unknown as FileSystemUnifiedDataRepository;
  return { repo: counted, calls };
}

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: a workflow-scope report is found without walking the repo's data", async () => {
  const stepType = ModelType.create("command/shell");
  const stepData = await createRunData("result", TEST_RUN_ID, 1);
  const report = await createRunData(
    "report-swamp-workflow-summary",
    TEST_RUN_ID,
    1,
    { type: "report", reportScope: "workflow" },
  );
  const global = [
    { data: stepData, modelType: stepType, modelId: TEST_MODEL_ID },
    {
      data: report,
      modelType: ModelType.create("workflow"),
      modelId: TEST_WORKFLOW_ID,
    },
  ];
  const run = WorkflowRun.fromData({
    ...createTestRun([{ stepName: "build", artifacts: [refFor(stepData)] }])
      .toData(),
    workflowDataArtifacts: [refFor(report)],
  });
  const { repo, calls } = countingDataRepo(createMockDataRepo(global));
  const service = new WorkflowDataService(createMockDefinitionRepo(), repo);

  const match = await service.matchByNameInWorkflowRun(
    run,
    "report-swamp-workflow-summary",
  );
  assertEquals(match?.item.data.id, report.id);
  assertEquals(match?.item.modelName, "test-workflow");
  assertEquals(match?.otherProducers, []);
  assertEquals(calls.findAllGlobal, 0);
  assertEquals(calls.findByName, ["report-swamp-workflow-summary"]);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: only the run's refs of the asked name are looked up", async () => {
  const modelType = ModelType.create("command/shell");
  const wanted = await createRunData("wanted", TEST_RUN_ID, 1);
  const other = await createRunData("other", TEST_RUN_ID, 1);
  const third = await createRunData("third", TEST_RUN_ID, 1);
  const global = [wanted, other, third].map((data) => ({
    data,
    modelType,
    modelId: TEST_MODEL_ID,
  }));
  const run = createTestRun([
    { stepName: "a", artifacts: [refFor(other)] },
    { stepName: "b", artifacts: [refFor(wanted), refFor(third)] },
  ]);
  const { repo, calls } = countingDataRepo(createMockDataRepo(global));
  const service = new WorkflowDataService(createMockDefinitionRepo(), repo);

  const match = await service.matchByNameInWorkflowRun(run, "wanted");
  assertEquals(match?.item.data.id, wanted.id);
  assertEquals(match?.item.stepName, "b");
  assertEquals(calls.findByName, ["wanted"]);
  assertEquals(calls.findAllGlobal, 1);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: the specName fallback walks the repo's data once", async () => {
  const modelType = ModelType.create("command/shell");
  const gone = await createRunData("classification", TEST_RUN_ID, 1);
  const bySpec = await createRunData("classification-main", TEST_RUN_ID, 1, {
    specName: "classification",
  });
  const global = [{ data: bySpec, modelType, modelId: TEST_MODEL_ID }];
  const run = createTestRun([
    { stepName: "first", artifacts: [refFor(gone)] },
    { stepName: "second", artifacts: [refFor(bySpec)] },
  ]);
  const { repo, calls } = countingDataRepo(createMockDataRepo(global));
  const service = new WorkflowDataService(createMockDefinitionRepo(), repo);

  const match = await service.matchByNameInWorkflowRun(run, "classification");
  assertEquals(match?.item.data.id, bySpec.id);
  assertEquals(match?.item.stepName, "second");
  assertEquals(calls.findAllGlobal, 1);
});

function fakeOwnerLookup(
  owners: Record<string, Array<{ modelType: ModelType; modelId: string }>>,
) {
  const asked: string[] = [];
  const lookup = (modelName: string, dataName: string) => {
    asked.push(`${modelName}/${dataName}`);
    return Promise.resolve(owners[`${modelName}/${dataName}`] ?? []);
  };
  return { lookup, asked };
}

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: a step artifact the index nominates is found without walking the repo's data", async () => {
  const modelType = ModelType.create("command/shell");
  const ours = await createRunData("result", TEST_RUN_ID, 1, {
    modelName: "build",
  });
  const unrelated = await createRunData("result", OTHER_RUN_ID, 1);
  const global = [
    { data: ours, modelType, modelId: TEST_MODEL_ID },
    { data: unrelated, modelType, modelId: OTHER_MODEL_ID },
  ];
  const run = createTestRun([{ stepName: "build", artifacts: [refFor(ours)] }]);
  const { repo, calls } = countingDataRepo(createMockDataRepo(global));
  const { lookup, asked } = fakeOwnerLookup({
    "build/result": [{ modelType, modelId: TEST_MODEL_ID }],
  });
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    repo,
    undefined,
    lookup,
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.data.id, ours.id);
  assertEquals(match?.item.modelId, TEST_MODEL_ID);
  assertEquals(match?.item.stepName, "build");
  assertEquals(asked, ["build/result"]);
  assertEquals(calls.findAllGlobal, 0);
  assertEquals(calls.findByName, ["result"]);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: a nominee without the recorded data id falls back to the repo's owners once", async () => {
  const modelType = ModelType.create("command/shell");
  const first = await createRunData("result", TEST_RUN_ID, 1, {
    modelName: "first",
  });
  const second = await createRunData("result", TEST_RUN_ID, 1, {
    modelName: "second",
  });
  const decoy = await createRunData("result", OTHER_RUN_ID, 1);
  const global = [
    { data: first, modelType, modelId: TEST_MODEL_ID },
    { data: second, modelType, modelId: OTHER_MODEL_ID },
    { data: decoy, modelType, modelId: TEST_WORKFLOW_ID },
  ];
  const run = createTestRun([
    { stepName: "a", artifacts: [refFor(first)] },
    { stepName: "b", artifacts: [refFor(second)] },
  ]);
  const { repo, calls } = countingDataRepo(createMockDataRepo(global));
  const { lookup } = fakeOwnerLookup({
    "first/result": [{ modelType, modelId: TEST_WORKFLOW_ID }],
    "second/result": [{ modelType, modelId: TEST_WORKFLOW_ID }],
  });
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    repo,
    undefined,
    lookup,
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.data.id, first.id);
  assertEquals(match?.otherProducers.map((item) => item.data.id), [
    second.id,
  ]);
  assertEquals(calls.findAllGlobal, 1);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: a ref with no modelName tag falls back to the repo's owners", async () => {
  const modelType = ModelType.create("command/shell");
  const ours = await createRunData("result", TEST_RUN_ID, 1);
  const global = [{ data: ours, modelType, modelId: TEST_MODEL_ID }];
  const run = createTestRun([{ stepName: "build", artifacts: [refFor(ours)] }]);
  const { repo, calls } = countingDataRepo(createMockDataRepo(global));
  const { lookup, asked } = fakeOwnerLookup({});
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    repo,
    undefined,
    lookup,
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.data.id, ours.id);
  assertEquals(asked, []);
  assertEquals(calls.findAllGlobal, 1);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: when copied data shares an id, the owner the ref's modelName names wins", async () => {
  const modelType = ModelType.create("command/shell");
  const original = await createRunData("result", TEST_RUN_ID, 1, {
    modelName: "copy",
  });
  const copy = Data.fromData(original.toData());
  const global = [
    { data: original, modelType, modelId: TEST_MODEL_ID },
    { data: copy, modelType, modelId: OTHER_MODEL_ID },
  ];
  const run = createTestRun([
    { stepName: "build", artifacts: [refFor(copy)] },
  ]);
  const { lookup } = fakeOwnerLookup({
    "copy/result": [{ modelType, modelId: OTHER_MODEL_ID }],
  });
  const nominated = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
    undefined,
    lookup,
  );
  const walked = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
  );

  assertEquals(
    (await nominated.matchByNameInWorkflowRun(run, "result"))?.item.modelId,
    OTHER_MODEL_ID,
  );
  assertEquals(
    (await walked.matchByNameInWorkflowRun(run, "result"))?.item.modelId,
    TEST_MODEL_ID,
  );
});

Deno.test("WorkflowDataService.findAllForWorkflowRun: a run-id-only match is still judged over every owner when the index nominates one", async () => {
  const modelType = ModelType.create("aws/ec2/vpc");
  const ours = await createRunData("result", TEST_RUN_ID, 1, {
    modelName: "create",
  });
  const theirs = await createRunData("result", TEST_RUN_ID, 1);
  const alsoTheirs = await createRunData("result", TEST_RUN_ID, 1);
  const global = [
    { data: theirs, modelType, modelId: OTHER_MODEL_ID },
    { data: alsoTheirs, modelType, modelId: TEST_WORKFLOW_ID },
  ];
  const run = createTestRun([{
    stepName: "create",
    artifacts: [refFor(ours)],
  }]);
  const { lookup } = fakeOwnerLookup({
    "create/result": [{ modelType, modelId: OTHER_MODEL_ID }],
  });
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    createMockDataRepo(global),
    undefined,
    lookup,
  );

  assertEquals((await service.findAllForWorkflowRun(run)).length, 0);
});

Deno.test("WorkflowDataService.matchByNameInWorkflowRun: an owner lookup that throws falls back to the repo's owners", async () => {
  const modelType = ModelType.create("command/shell");
  const ours = await createRunData("result", TEST_RUN_ID, 1, {
    modelName: "build",
  });
  const global = [{ data: ours, modelType, modelId: TEST_MODEL_ID }];
  const run = createTestRun([{ stepName: "build", artifacts: [refFor(ours)] }]);
  const { repo, calls } = countingDataRepo(createMockDataRepo(global));
  const service = new WorkflowDataService(
    createMockDefinitionRepo(),
    repo,
    undefined,
    () => Promise.reject(new Error("database is locked")),
  );

  const match = await service.matchByNameInWorkflowRun(run, "result");
  assertEquals(match?.item.data.id, ours.id);
  assertEquals(calls.findAllGlobal, 1);
});
