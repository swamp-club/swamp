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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createDataListDeps,
  dataList,
  type DataListData,
  type DataListDeps,
  type DataListEvent,
  type WorkflowDataListData,
} from "./list.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";

function makeDeps(overrides?: Partial<DataListDeps>): DataListDeps {
  const definition = Definition.create({
    id: "00000000-0000-4000-8000-000000000001",
    name: "my-model",
    version: 1,
  });
  const modelType = ModelType.create("aws/ec2");
  return {
    lookupDefinition: () => Promise.resolve({ definition, type: modelType }),
    findAllForModel: () =>
      Promise.resolve([
        {
          id: "d1",
          name: "output",
          version: 1,
          contentType: "application/json",
          type: "data",
          streaming: false,
          size: 100,
          createdAt: new Date("2026-01-01"),
        },
        {
          id: "d2",
          name: "run.log",
          version: 1,
          contentType: "text/plain",
          type: "log",
          streaming: false,
          size: 50,
          createdAt: new Date("2026-01-01"),
        },
      ]),
    findWorkflow: () => Promise.resolve({ id: "wf-1", name: "my-workflow" }),
    findWorkflowRun: () =>
      Promise.resolve({ id: "run-1", status: "completed" }),
    findLatestRun: () => Promise.resolve({ id: "run-1", status: "completed" }),
    findAllForWorkflowRun: (_workflowId: string, _runId: string) =>
      Promise.resolve([
        {
          data: {
            id: "d1",
            name: "output",
            version: 1,
            contentType: "application/json",
            type: "data",
            streaming: false,
            size: 100,
            createdAt: new Date("2026-01-01"),
          },
          modelId: definition.id,
          modelName: definition.name,
          modelType,
          jobName: "job1",
          stepName: "step1",
        },
      ]),
    ...overrides,
  };
}

Deno.test("dataList model-scoped yields grouped data", async () => {
  const deps = makeDeps();
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, { modelIdOrName: "my-model" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<
    DataListEvent,
    { kind: "completed" }
  >;
  const data = completed.data as DataListData;
  assertEquals(data.total, 2);
  assertEquals(data.groups[0].type, "log");
  assertEquals(data.groups[1].type, "data");
});

Deno.test("dataList workflow-scoped yields grouped data", async () => {
  const deps = makeDeps();
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, { workflowName: "my-workflow" }),
  );

  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<
    DataListEvent,
    { kind: "completed" }
  >;
  const data = completed.data as WorkflowDataListData;
  assertEquals(data.workflowName, "my-workflow");
  assertEquals(data.total, 1);
});

Deno.test("dataList yields error when both model and workflow given", async () => {
  const deps = makeDeps();
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, {
      modelIdOrName: "m",
      workflowName: "w",
    }),
  );

  assertEquals(events[1].kind, "error");
  const error = events[1] as Extract<DataListEvent, { kind: "error" }>;
  assertEquals(error.error.code, "validation_failed");
});

Deno.test("dataList yields error when neither model nor workflow given", async () => {
  const deps = makeDeps();
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, {}),
  );

  assertEquals(events[1].kind, "error");
});

Deno.test("dataList yields error when model not found", async () => {
  const deps = makeDeps({
    lookupDefinition: () => Promise.resolve(null),
  });
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, { modelIdOrName: "missing" }),
  );

  assertEquals(events[1].kind, "error");
});

Deno.test(
  "createDataListDeps: uses injectedDefinitionRepo for lookups",
  async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
    try {
      const injected = new YamlDefinitionRepository(dir);
      const deps = createDataListDeps(
        dir,
        undefined,
        undefined,
        undefined,
        undefined,
        injected,
      );
      const result = await deps.lookupDefinition("nonexistent");
      assertEquals(result, null);
    } finally {
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    }
  },
);

Deno.test("dataList: byId resolves the model by id only, never by name", async () => {
  const definition = Definition.create({
    id: "00000000-0000-4000-8000-000000000001",
    name: "my-model",
    version: 1,
  });
  const byIdLookups: string[] = [];
  const listedFor: string[] = [];
  const base = makeDeps();
  const deps = makeDeps({
    lookupDefinition: () => {
      throw new Error("name-first lookup must not be used with byId");
    },
    lookupDefinitionById: (id) => {
      byIdLookups.push(id);
      return Promise.resolve({
        definition,
        type: ModelType.create("aws/ec2"),
      });
    },
    findAllForModel: (type, definitionId) => {
      listedFor.push(definitionId);
      return base.findAllForModel(type, definitionId);
    },
  });
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, {
      modelIdOrName: definition.id,
      byId: true,
    }),
  );

  assertEquals(events[1].kind, "completed");
  assertEquals(byIdLookups, [definition.id]);
  assertEquals(listedFor, [definition.id]);
});

Deno.test("dataList: byId without a by-id lookup fails instead of looking up by name", async () => {
  let nameLookups = 0;
  const deps = makeDeps({
    lookupDefinition: () => {
      nameLookups++;
      return Promise.resolve({
        definition: Definition.create({
          id: "00000000-0000-4000-8000-000000000002",
          name: "00000000-0000-4000-8000-000000000001",
          version: 1,
        }),
        type: ModelType.create("aws/ec2"),
      });
    },
  });
  await assertRejects(
    () =>
      collect<DataListEvent>(
        dataList(createLibSwampContext(), deps, {
          modelIdOrName: "00000000-0000-4000-8000-000000000001",
          byId: true,
        }),
      ),
    Error,
    "by-id lookup was requested but none is wired",
  );
  assertEquals(nameLookups, 0);
});

Deno.test("dataList: lists the recorded owner's data when its definition is gone", async () => {
  const orphan = {
    modelType: "command/shell",
    modelId: "00000000-0000-4000-8000-00000000000a",
    modelName: "orphan",
  };
  const listedFor: string[] = [];
  const base = makeDeps();
  const deps = makeDeps({
    lookupDefinition: () => Promise.resolve(null),
    findRecordedOwners: (_idOrName, dataName) => {
      assertEquals(dataName, undefined);
      return Promise.resolve([orphan]);
    },
    findAllForModel: (type, id) => {
      listedFor.push(`${type.normalized}:${id}`);
      return base.findAllForModel(type, id);
    },
  });
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, { modelIdOrName: "orphan" }),
  );
  const completed = events[1];
  if (completed.kind !== "completed") throw new Error("not completed");
  const data = completed.data as DataListData;
  assertEquals(listedFor, [`command/shell:${orphan.modelId}`]);
  assertEquals(data.modelId, orphan.modelId);
  assertEquals(data.modelName, "orphan");
  assertEquals(data.total, 2);
});

const SHARE_TYPE = ModelType.create("test/share");
const SHARE = Definition.create({
  id: "00000000-0000-4000-8000-0000000000c2",
  name: "my-model",
  version: 1,
});
const SHARE_OWNER = {
  modelType: SHARE_TYPE.normalized,
  modelId: SHARE.id,
  modelName: "my-model",
};

async function lastListEvent(
  deps: DataListDeps,
  input: Parameters<typeof dataList>[2],
): Promise<DataListEvent> {
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, input),
  );
  return events[events.length - 1];
}

Deno.test("dataList: a behavior type lists the owner of that type", async () => {
  const listed: string[] = [];
  const deps = makeDeps({
    lookupDefinitionOfType: (type, idOrName) =>
      Promise.resolve(
        type.equals(SHARE_TYPE) && idOrName === "my-model"
          ? { definition: SHARE, type }
          : null,
      ),
    findAllForModel: (type, id) => {
      listed.push(`${type.normalized}:${id}`);
      return Promise.resolve([]);
    },
    findSameNamedOwners: () => Promise.reject(new Error("never asked")),
  });

  const last = await lastListEvent(deps, {
    modelIdOrName: "my-model",
    modelType: "test.share",
  });

  assertEquals(last.kind, "completed");
  assertEquals(listed, [`test/share:${SHARE.id}`]);
});

Deno.test("dataList: an untyped name shared by a behavior of another type is refused", async () => {
  const deps = makeDeps({
    findSameNamedOwners: () => Promise.resolve([SHARE_OWNER]),
  });

  const refused = await lastListEvent(deps, { modelIdOrName: "my-model" });
  const unreadable = await lastListEvent(deps, {
    modelIdOrName: "my-model",
    canReadOwner: () => Promise.resolve(false),
  });

  assertEquals(
    refused.kind === "error" ? refused.error.code : null,
    "validation_failed",
  );
  assertEquals(unreadable.kind, "completed");
});

Deno.test("dataList: an invalid behavior type, or one with --workflow, is refused", async () => {
  for (
    const input of [
      { modelIdOrName: "my-model", modelType: "//" },
      { workflowName: "my-workflow", modelType: "test/share" },
    ]
  ) {
    const last = await lastListEvent(makeDeps(), input);
    assertEquals(
      last.kind === "error" ? last.error.code : null,
      "validation_failed",
    );
  }
});

Deno.test("dataList: a run id with a behavior is refused before anything is looked up", async () => {
  const lookedUp: string[] = [];
  const deps = makeDeps({
    lookupDefinition: () => {
      lookedUp.push("definition");
      return Promise.resolve(null);
    },
    findAllForModel: () => {
      lookedUp.push("data");
      return Promise.resolve([]);
    },
  });
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      runId: "run-1",
    }),
  );
  const last = events.at(-1) as Extract<DataListEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertStringIncludes(last.error.message, 'workflowRunId == "run-1"');
  assertEquals(lookedUp, []);
});

Deno.test("dataList: a run id with a workflow lists that run", async () => {
  const asked: string[] = [];
  const deps = makeDeps({
    findWorkflowRun: (_workflowId, runId) => {
      asked.push(runId);
      return Promise.resolve({ id: runId, status: "completed" });
    },
  });
  const events = await collect<DataListEvent>(
    dataList(createLibSwampContext(), deps, {
      workflowName: "my-workflow",
      runId: "run-7",
    }),
  );
  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(asked, ["run-7"]);
});
