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
import {
  FAKE_REAPED_CUTOFF,
  fakeWatermarks,
} from "../retention/reaped_test_helpers.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createDataGetDeps,
  dataGet,
  type DataGetDeps,
  type DataGetEvent,
  type DataItem,
  resolveWorkflowData,
  unstorableDataNameNote,
  type WorkflowDataItemInfo,
} from "./get.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import {
  ResourceLoadGuard,
  ResourceTooLargeToLoadError,
} from "../../domain/data/resource_load_guard.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  contentRefTags,
} from "../../domain/data/log_content_ref.ts";

function makeModelType(): ModelType {
  return ModelType.create("model/type");
}

function makeDataItem(): DataItem {
  return {
    id: "data-1",
    name: "output",
    version: 1,
    contentType: "application/json",
    lifetime: "run",
    garbageCollection: "none",
    streaming: false,
    tags: { modelName: "my-model" },
    ownerDefinition: {
      ownerType: "model",
      ownerRef: "def-1",
    },
    createdAt: new Date("2026-01-01T00:00:00Z"),
    size: 42,
    checksum: "abc123",
  };
}

function makeDefinition(): Definition {
  return Definition.create({
    id: "00000000-0000-4000-8000-000000000001",
    name: "my-model",
    version: 1,
  });
}

function makeDeps(
  overrides: Partial<DataGetDeps> = {},
): DataGetDeps {
  const modelType = makeModelType();
  const definition = makeDefinition();
  const dataItem = makeDataItem();

  return {
    lookupDefinition: () => Promise.resolve({ definition, type: modelType }),
    findWorkflow: () => Promise.resolve({ id: "wf-1", name: "wf" }),
    findWorkflowRun: () => Promise.resolve({ id: "run-1" }),
    findDataByName: () => Promise.resolve(dataItem),
    findDataInWorkflowRun: () => {
      const info: WorkflowDataItemInfo = {
        data: {
          ...dataItem,
          ownerDefinition: {
            ...dataItem.ownerDefinition,
            workflowRunId: "run-1",
            jobName: "main",
            stepName: "build",
          },
        },
        modelType,
        modelId: definition.id,
        modelName: definition.name,
        jobName: "main",
        stepName: "build",
        contentPath: "/abs/path/to/data",
      };
      return Promise.resolve({ item: info, otherProducers: [] });
    },
    getContent: () => Promise.resolve(null),
    getContentPath: () => "/abs/path/to/data",
    toRelativePath: (_repoDir, absolutePath) => absolutePath,
    ...overrides,
  };
}

Deno.test("dataGet yields resolving then completed for model-scoped happy path", async () => {
  const deps = makeDeps();
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      dataName: "output",
      includeContent: false,
      repoDir: ".",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<DataGetEvent, { kind: "completed" }>;
  assertEquals(completed.data.name, "output");
  assertEquals(completed.data.modelName, "my-model");
});

Deno.test("dataGet yields error with validation_failed when dataName missing for model-scoped", async () => {
  const deps = makeDeps();
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      includeContent: false,
      repoDir: ".",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("dataGet yields error with validation_failed when no model or workflow", async () => {
  const deps = makeDeps();
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      includeContent: false,
      repoDir: ".",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("dataGet yields resolving then completed for workflow-scoped happy path", async () => {
  const deps = makeDeps();
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      workflowName: "wf",
      dataName: "result",
      includeContent: false,
      repoDir: ".",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<DataGetEvent, { kind: "completed" }>;
  assertEquals(completed.data.name, "output");
});

Deno.test("dataGet yields data_pending when workflow run is active and data not found", async () => {
  const deps = makeDeps({
    findWorkflowRun: () => Promise.resolve({ id: "run-1", status: "running" }),
    findDataInWorkflowRun: () => Promise.resolve(null),
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      workflowName: "wf",
      dataName: "result",
      includeContent: false,
      repoDir: ".",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "data_pending");
  assertStringIncludes(last.error.message, "not found in workflow");
  assertStringIncludes(last.error.message, "running");
  assertStringIncludes(last.error.message, "instance name");
  assertStringIncludes(last.error.message, "swamp workflow history wf");
});

Deno.test("dataGet yields not_found when workflow run is succeeded and data not found", async () => {
  const deps = makeDeps({
    findWorkflowRun: () =>
      Promise.resolve({ id: "run-1", status: "succeeded" }),
    findDataInWorkflowRun: () => Promise.resolve(null),
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      workflowName: "wf",
      dataName: "result",
      includeContent: false,
      repoDir: ".",
    }),
  );

  assertEquals(events.length, 2);
  const last = events[1] as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_found");
});

Deno.test(
  "createDataGetDeps: uses injectedDefinitionRepo for lookups",
  async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
    try {
      const injected = new YamlDefinitionRepository(dir);
      const deps = createDataGetDeps(
        dir,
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

// The 8-byte PNG signature: 0x89 is not valid UTF-8.
const PNG_SIGNATURE = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
]);

async function completedData(
  deps: DataGetDeps,
  scope: "model" | "workflow",
  includeContent = true,
) {
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      ...(scope === "model"
        ? { modelIdOrName: "my-model" }
        : { workflowName: "wf" }),
      dataName: "output",
      includeContent,
      repoDir: ".",
    }),
  );
  const completed = events.at(-1) as Extract<
    DataGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  return completed.data;
}

for (const scope of ["model", "workflow"] as const) {
  Deno.test(`dataGet: ${scope}-scoped binary content is base64 and lossless`, async () => {
    const deps = makeDeps({
      getContent: () => Promise.resolve(PNG_SIGNATURE),
    });
    const data = await completedData(deps, scope);
    assertEquals(data.contentEncoding, "base64");
    assertEquals(Uint8Array.fromBase64(data.content!), PNG_SIGNATURE);
  });

  Deno.test(`dataGet: ${scope}-scoped UTF-8 content is utf-8 text`, async () => {
    const text = "héllo wörld ✓\n";
    const deps = makeDeps({
      getContent: () => Promise.resolve(new TextEncoder().encode(text)),
    });
    const data = await completedData(deps, scope);
    assertEquals(data.contentEncoding, "utf-8");
    assertEquals(data.content, text);
  });

  Deno.test(`dataGet: ${scope}-scoped without content omits content and contentEncoding`, async () => {
    const deps = makeDeps({
      getContent: () => Promise.resolve(PNG_SIGNATURE),
    });
    const data = await completedData(deps, scope, false);
    assertEquals("content" in data, false);
    assertEquals("contentEncoding" in data, false);
  });
}

Deno.test("dataGet: byId resolves the model by id only, never by name", async () => {
  const definition = makeDefinition();
  const byIdLookups: string[] = [];
  const deps = makeDeps({
    lookupDefinition: () => {
      throw new Error("name-first lookup must not be used with byId");
    },
    lookupDefinitionById: (id) => {
      byIdLookups.push(id);
      return Promise.resolve({ definition, type: makeModelType() });
    },
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: definition.id,
      byId: true,
      dataName: "output",
      includeContent: false,
      repoDir: ".",
    }),
  );

  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<DataGetEvent, { kind: "completed" }>;
  assertEquals(completed.data.modelName, "my-model");
  assertEquals(byIdLookups, [definition.id]);
});

Deno.test("dataGet: byId without a by-id lookup fails instead of looking up by name", async () => {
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
        type: makeModelType(),
      });
    },
  });
  await assertRejects(
    () =>
      collect<DataGetEvent>(
        dataGet(createLibSwampContext(), deps, {
          modelIdOrName: "00000000-0000-4000-8000-000000000001",
          byId: true,
          dataName: "output",
          includeContent: false,
          repoDir: ".",
        }),
      ),
    Error,
    "by-id lookup was requested but none is wired",
  );
  assertEquals(nameLookups, 0);
});

function pinnedDeps(overrides: Partial<DataGetDeps> = {}): DataGetDeps {
  return makeDeps({
    findWorkflowById: (id, expectedName) =>
      Promise.resolve(
        id === "wf-1" && (expectedName === undefined || expectedName === "wf")
          ? { id: "wf-1", name: "wf" }
          : null,
      ),
    ...overrides,
  });
}

const PIN = {
  workflowId: "wf-1",
  workflowName: "wf",
  runId: "run-1",
  modelType: "model/type",
  modelId: "00000000-0000-4000-8000-000000000001",
  version: 1,
};

Deno.test("resolveWorkflowData: locates the workflow, run and owner without reading content", async () => {
  let contentReads = 0;
  const deps = pinnedDeps({
    getContent: () => {
      contentReads++;
      return Promise.resolve(null);
    },
  });

  const result = await resolveWorkflowData(deps, {
    workflowId: "wf-1",
    dataName: "output",
  });

  assertEquals(result.kind, "found");
  if (result.kind !== "found") return;
  assertEquals(result.location.workflow, { id: "wf-1", name: "wf" });
  assertEquals(result.location.run.id, "run-1");
  assertEquals(result.location.run.workflowId, "wf-1");
  assertEquals(result.location.item.modelId, PIN.modelId);
  assertEquals(contentReads, 0);
});

Deno.test("resolveWorkflowData: looks the workflow up by id only", async () => {
  let byNameOrId = 0;
  const deps = pinnedDeps({
    findWorkflow: () => {
      byNameOrId++;
      return Promise.resolve({ id: "wf-1", name: "wf" });
    },
  });

  const result = await resolveWorkflowData(deps, {
    workflowId: "wf",
    dataName: "output",
  });

  assertEquals(result.kind, "error");
  assertEquals(byNameOrId, 0);
});

Deno.test("dataGet with expectedOwner reads the pinned item", async () => {
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), pinnedDeps(), {
      workflowName: "ignored-when-pinned",
      dataName: "output",
      includeContent: false,
      repoDir: ".",
      expectedOwner: PIN,
    }),
  );

  assertEquals(events[1].kind, "completed");
});

Deno.test("dataGet with expectedOwner is not-found when the item has another owner", async () => {
  const other = {
    data: makeDataItem(),
    modelType: makeModelType(),
    modelId: "00000000-0000-4000-8000-0000000000ff",
    modelName: "other",
    contentPath: "/p",
  };
  const events = await collect<DataGetEvent>(
    dataGet(
      createLibSwampContext(),
      pinnedDeps({
        findDataInWorkflowRun: () =>
          Promise.resolve({ item: other, otherProducers: [] }),
      }),
      {
        workflowName: "wf",
        dataName: "output",
        includeContent: true,
        repoDir: ".",
        expectedOwner: PIN,
      },
    ),
  );

  assertEquals(events[1].kind, "error");
  if (events[1].kind !== "error") return;
  assertEquals(events[1].error.code, "not_found");
});

Deno.test("dataGet with expectedOwner reads the pinned run, not a newer latest run", async () => {
  const runsAsked: Array<string | undefined> = [];
  const events = await collect<DataGetEvent>(
    dataGet(
      createLibSwampContext(),
      pinnedDeps({
        findWorkflowRun: (_workflowId, runId) => {
          runsAsked.push(runId);
          return Promise.resolve({ id: runId ?? "run-2" });
        },
      }),
      {
        workflowName: "wf",
        dataName: "output",
        includeContent: false,
        repoDir: ".",
        expectedOwner: PIN,
      },
    ),
  );

  assertEquals(runsAsked, ["run-1"]);
  assertEquals(events[1].kind, "completed");
});

Deno.test("dataGet with expectedOwner is not-found when the pinned workflow was renamed", async () => {
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), pinnedDeps(), {
      workflowName: "wf",
      dataName: "output",
      includeContent: false,
      repoDir: ".",
      expectedOwner: { ...PIN, workflowName: "old-name" },
    }),
  );

  assertEquals(events[1].kind, "error");
});

function producedBy(
  jobName: string,
  stepName: string,
  modelName: string,
  modelId: string,
): WorkflowDataItemInfo {
  const data = makeDataItem();
  return {
    data: {
      ...data,
      ownerDefinition: {
        ...data.ownerDefinition,
        workflowRunId: "run-1",
        jobName,
        stepName,
      },
    },
    modelType: makeModelType(),
    modelId,
    modelName,
    jobName,
    stepName,
    contentPath: "/abs/path/to/data",
  };
}

async function readCompleted(
  deps: DataGetDeps,
  input: Partial<Parameters<typeof dataGet>[2]>,
) {
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      includeContent: true,
      repoDir: ".",
      ...input,
    }),
  );
  const last = events[events.length - 1];
  if (last.kind !== "completed") {
    throw new Error(`expected completed, got ${JSON.stringify(last)}`);
  }
  return last.data;
}

Deno.test("dataGet: a model-scoped read is deprecated and names the equivalent query", async () => {
  const data = await readCompleted(makeDeps(), {
    modelIdOrName: "my-model",
    dataName: "output",
  });

  assertEquals(
    data.replacementQuery,
    `swamp data query 'modelType == "model/type" && modelId == "00000000-0000-4000-8000-000000000001" && ` +
      `name == "output" && version == 1' --select content`,
  );
  assertEquals(data.warnings?.length, 1);
  assertStringIncludes(data.warnings![0], "swamp data get is deprecated");
  assertStringIncludes(data.warnings![0], data.replacementQuery!);
  assertStringIncludes(data.warnings![0], "drop the version clause");
  assertStringIncludes(data.warnings![0], "narrow by stepName");
});

Deno.test("dataGet: a metadata-only read's query lists metadata instead of selecting content", async () => {
  const data = await readCompleted(makeDeps(), {
    modelIdOrName: "my-model",
    dataName: "output",
    includeContent: false,
  });

  assertEquals(
    data.replacementQuery,
    `swamp data query 'modelType == "model/type" && modelId == "00000000-0000-4000-8000-000000000001" && ` +
      `name == "output" && version == 1'`,
  );
});

Deno.test("dataGet: a workflow-scoped read's query names the run, job and step", async () => {
  const data = await readCompleted(makeDeps(), {
    workflowName: "wf",
    dataName: "output",
  });

  assertEquals(
    data.replacementQuery,
    `swamp data query 'workflowRunId == "run-1" && jobName == "main" && ` +
      `stepName == "build" && name == "output" && version == 1' --select content`,
  );
  assertEquals(data.warnings?.length, 1);
});

Deno.test("dataGet: warns when other steps in the run wrote the same data name (swamp-club#2948)", async () => {
  const deps = makeDeps({
    findDataInWorkflowRun: () =>
      Promise.resolve({
        item: producedBy("setup", "checkout", "git", "id-git"),
        otherProducers: [
          producedBy("reviews", "code-review", "review-code", "id-review"),
        ],
      }),
  });

  const data = await readCompleted(deps, {
    workflowName: "wf",
    dataName: "output",
  });

  assertEquals(data.warnings?.length, 2);
  const ambiguity = data.warnings![1];
  assertStringIncludes(ambiguity, '2 items in run run-1 are named "output"');
  assertStringIncludes(
    ambiguity,
    "data get returned the one from job setup, step checkout (git)",
  );
  assertStringIncludes(
    ambiguity,
    "job reviews, step code-review (review-code), read with: " +
      `swamp data query 'workflowRunId == "run-1" && jobName == "reviews" && ` +
      'stepName == "code-review"',
  );
  assertStringIncludes(data.replacementQuery!, 'stepName == "checkout"');
});

Deno.test("dataGet: never names another producer the caller cannot read", async () => {
  const deps = makeDeps({
    findDataInWorkflowRun: () =>
      Promise.resolve({
        item: producedBy("setup", "checkout", "git", "id-git"),
        otherProducers: [
          producedBy("reviews", "code-review", "secret-model", "id-secret"),
        ],
      }),
  });

  const data = await readCompleted(deps, {
    workflowName: "wf",
    dataName: "output",
    canReadOwner: (owner) => Promise.resolve(owner.modelId !== "id-secret"),
  });

  assertEquals(data.warnings?.length, 1);
  for (const warning of data.warnings!) {
    assertEquals(warning.includes("secret-model"), false);
  }
});

Deno.test("dataGet: a read of a pinned version does not suggest dropping it", async () => {
  const data = await readCompleted(makeDeps(), {
    modelIdOrName: "my-model",
    dataName: "output",
    version: 1,
  });

  assertEquals(data.warnings?.length, 1);
  assertEquals(data.warnings![0].includes("drop the version clause"), false);
});

Deno.test("dataGet: the model-scoped query names the owner by id, not by a name another model may reuse", async () => {
  const renamed = { ...makeDataItem(), tags: { modelName: "old-name" } };
  const data = await readCompleted(
    makeDeps({ findDataByName: () => Promise.resolve(renamed) }),
    { modelIdOrName: "my-model", dataName: "output" },
  );

  assertStringIncludes(
    data.replacementQuery!,
    'modelId == "00000000-0000-4000-8000-000000000001"',
  );
  assertEquals(data.replacementQuery!.includes("modelName"), false);
});

Deno.test("dataGet: a binary item names a query that selects its content encoding", async () => {
  const binary = { ...makeDataItem(), contentType: "image/png" };
  const data = await readCompleted(
    makeDeps({ findDataByName: () => Promise.resolve(binary) }),
    { modelIdOrName: "my-model", dataName: "output" },
  );

  assertStringIncludes(
    data.replacementQuery!,
    `--select '{"content": content, "contentEncoding": contentEncoding}' --json`,
  );
  assertEquals(data.warnings?.length, 1);
  assertStringIncludes(data.warnings![0], data.replacementQuery!);
});

Deno.test("dataGet: text content that is not UTF-8 names a query that selects its content encoding", async () => {
  const text = { ...makeDataItem(), contentType: "text/plain" };
  const utf16 = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
  const data = await readCompleted(
    makeDeps({
      findDataByName: () => Promise.resolve(text),
      getContent: () => Promise.resolve(utf16),
    }),
    { modelIdOrName: "my-model", dataName: "output" },
  );

  assertEquals(data.contentEncoding, "base64");
  assertStringIncludes(
    data.replacementQuery!,
    `--select '{"content": content, "contentEncoding": contentEncoding}' --json`,
  );
  assertStringIncludes(data.warnings![0], data.replacementQuery!);
});

Deno.test("dataGet: a metadata-only read of a binary item still names a query", async () => {
  const binary = { ...makeDataItem(), contentType: "image/png" };
  const data = await readCompleted(
    makeDeps({ findDataByName: () => Promise.resolve(binary) }),
    { modelIdOrName: "my-model", dataName: "output", includeContent: false },
  );

  assertStringIncludes(data.replacementQuery!, 'name == "output"');
  assertEquals(data.replacementQuery!.includes("--select"), false);
});

Deno.test("dataGet: workflow data that records no run is queried by its owner", async () => {
  const report: WorkflowDataItemInfo = {
    data: makeDataItem(),
    modelType: makeModelType(),
    modelId: "id-report",
    modelName: "wf",
    contentPath: "/abs/path/to/data",
  };
  const data = await readCompleted(
    makeDeps({
      findDataInWorkflowRun: () =>
        Promise.resolve({ item: report, otherProducers: [] }),
    }),
    { workflowName: "wf", dataName: "output" },
  );

  assertEquals(
    data.replacementQuery,
    `swamp data query 'modelType == "model/type" && modelId == "id-report" && ` +
      `name == "output" && version == 1' --select content`,
  );
});

Deno.test("dataGet: a failing owner check leaves that producer out instead of failing the read", async () => {
  const deps = makeDeps({
    findDataInWorkflowRun: () =>
      Promise.resolve({
        item: producedBy("setup", "checkout", "git", "id-git"),
        otherProducers: [
          producedBy("reviews", "code-review", "review-code", "id-review"),
        ],
      }),
  });

  const data = await readCompleted(deps, {
    workflowName: "wf",
    dataName: "output",
    canReadOwner: () => Promise.reject(new Error("lookup failed")),
  });

  assertEquals(data.warnings?.length, 1);
});

Deno.test("dataGet: the shared-name notice lists each other producer as an alternative", async () => {
  const deps = makeDeps({
    findDataInWorkflowRun: () =>
      Promise.resolve({
        item: producedBy("setup", "checkout", "git", "id-git"),
        otherProducers: [
          producedBy("reviews", "code-review", "review-code", "id-review"),
        ],
      }),
  });

  const data = await readCompleted(deps, {
    workflowName: "wf",
    dataName: "output",
  });

  assertEquals(data.alternatives?.length, 1);
  const [alt] = data.alternatives!;
  assertEquals(
    [alt.jobName, alt.stepName, alt.modelName, alt.modelId],
    ["reviews", "code-review", "review-code", "id-review"],
  );
  assertStringIncludes(alt.replacementQuery!, 'stepName == "code-review"');
  assertStringIncludes(data.warnings![1], alt.replacementQuery!);
});

Deno.test("dataGet: a pinned read still warns about producers at another version", async () => {
  const selected = producedBy("main", "build", "my-model", PIN.modelId);
  const other = {
    ...producedBy("main", "lint", "linter", "id-linter"),
  };
  other.data = { ...other.data, version: 2 };
  const versionsAsked: Array<number | undefined> = [];
  const deps = pinnedDeps({
    findDataInWorkflowRun: (_run, _name, version) => {
      versionsAsked.push(version);
      // The pinned lookup (version 1) sees only the selected item; the
      // caller's own constraint (none) also sees the v2 producer.
      return Promise.resolve(
        version === PIN.version
          ? { item: selected, otherProducers: [] }
          : { item: other, otherProducers: [selected] },
      );
    },
  });

  const data = await readCompleted(deps, {
    workflowName: "wf",
    dataName: "output",
    expectedOwner: PIN,
  });

  assertEquals(versionsAsked, [PIN.version, undefined]);
  assertEquals(data.modelId, PIN.modelId);
  assertEquals(data.alternatives?.map((alt) => alt.stepName), ["lint"]);
});

const LATEST_RUN_NOTICE = "to follow the workflow's latest run instead";

Deno.test("dataGet: a workflow read without --run names the query that follows the latest run", async () => {
  const data = await readCompleted(makeDeps(), {
    workflowName: "wf",
    dataName: "output",
  });

  assertEquals(data.warnings?.length, 1);
  assertStringIncludes(
    data.warnings![0],
    `${LATEST_RUN_NOTICE}, run: swamp data query 'workflowRunId == ` +
      `latestRun("wf") && jobName == "main" && stepName == "build" && ` +
      `name == "output" && version >= 0' --select content)`,
  );
});

Deno.test("dataGet: a workflow read without --run carries the latest-run query as a field", async () => {
  const data = await readCompleted(makeDeps(), {
    workflowName: "wf",
    dataName: "output",
  });

  assertEquals(
    data.latestRunQuery,
    `swamp data query 'workflowRunId == latestRun("wf") && jobName == ` +
      `"main" && stepName == "build" && name == "output" && version >= 0' ` +
      `--select content`,
  );
  assertStringIncludes(data.warnings![0], data.latestRunQuery!);
});

Deno.test("dataGet: the latest-run query names the workflow as resolved, not as given", async () => {
  const data = await readCompleted(makeDeps(), {
    workflowName: "00000000-0000-4000-8000-0000000000aa",
    dataName: "output",
  });

  assertStringIncludes(data.warnings![0], 'latestRun("wf")');
});

Deno.test("dataGet: the latest-run query keeps a requested version", async () => {
  const data = await readCompleted(makeDeps(), {
    workflowName: "wf",
    dataName: "output",
    version: 1,
  });

  assertStringIncludes(
    data.warnings![0],
    `name == "output" && version == 1' --select content)`,
  );
  assertEquals(data.warnings![0].includes("version >= 0"), false);
});

Deno.test("dataGet: a read of a named run gets no latest-run query", async () => {
  const data = await readCompleted(makeDeps(), {
    workflowName: "wf",
    dataName: "output",
    runId: "run-1",
  });

  assertEquals(data.warnings![0].includes(LATEST_RUN_NOTICE), false);
  assertEquals(data.latestRunQuery, undefined);
});

Deno.test("dataGet: workflow data that records no run gets no latest-run query", async () => {
  const report: WorkflowDataItemInfo = {
    data: makeDataItem(),
    modelType: makeModelType(),
    modelId: "id-report",
    modelName: "wf",
    contentPath: "/abs/path/to/data",
  };
  const data = await readCompleted(
    makeDeps({
      findDataInWorkflowRun: () =>
        Promise.resolve({ item: report, otherProducers: [] }),
    }),
    { workflowName: "wf", dataName: "output" },
  );

  assertEquals(data.warnings![0].includes(LATEST_RUN_NOTICE), false);
});

Deno.test("dataGet: a pinned read the caller sent without --run still names the latest-run query", async () => {
  // Serve pins every authorized read to a run and version; the notice
  // follows what the caller asked for.
  const data = await readCompleted(pinnedDeps(), {
    workflowName: "wf",
    dataName: "output",
    expectedOwner: PIN,
  });

  assertStringIncludes(data.warnings![0], LATEST_RUN_NOTICE);
  assertStringIncludes(data.warnings![0], "version >= 0");
});

Deno.test("dataGet: a binary workflow read's latest-run query selects content with its encoding", async () => {
  const binary = producedBy("main", "build", "my-model", "id-model");
  binary.data = { ...binary.data, contentType: "image/png" };
  const data = await readCompleted(
    makeDeps({
      findDataInWorkflowRun: () =>
        Promise.resolve({ item: binary, otherProducers: [] }),
    }),
    { workflowName: "wf", dataName: "output" },
  );

  assertEquals(
    data.latestRunQuery,
    `swamp data query 'workflowRunId == latestRun("wf") && jobName == ` +
      `"main" && stepName == "build" && name == "output" && version >= 0' ` +
      `--select '{"content": content, "contentEncoding": contentEncoding}' ` +
      `--json`,
  );
});

Deno.test("dataGet: missing data says data before the retention cutoff was reaped", async () => {
  const deps = makeDeps({
    findDataByName: () => Promise.resolve(null),
    retentionWatermarks: fakeWatermarks(["data"]),
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      dataName: "result",
      includeContent: false,
      repoDir: ".",
    }),
  );
  const last = events[1] as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.error.code, "not_found");
  assertStringIncludes(
    last.error.message,
    `; data before ${FAKE_REAPED_CUTOFF} has been reaped by retention (14d)`,
  );
  assertEquals(
    (last.error.details as Record<string, unknown>).reapedBefore,
    FAKE_REAPED_CUTOFF,
  );
});

Deno.test("dataGet: a missing workflow run uses the runs watermark", async () => {
  const deps = makeDeps({
    findWorkflowRun: () => Promise.resolve(null),
    retentionWatermarks: fakeWatermarks(["workflowRuns"]),
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      workflowName: "wf",
      dataName: "result",
      includeContent: false,
      repoDir: ".",
    }),
  );
  const last = events[1] as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.error.code, "not_found");
  assertStringIncludes(
    last.error.message,
    `; runs before ${FAKE_REAPED_CUTOFF} have been reaped by retention (14d)`,
  );
});

Deno.test("dataGet: without a data watermark the not-found is unchanged", async () => {
  const deps = makeDeps({
    findDataByName: () => Promise.resolve(null),
    retentionWatermarks: fakeWatermarks(["workflowRuns"]),
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      dataName: "result",
      includeContent: false,
      repoDir: ".",
    }),
  );
  const last = events[1] as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.error.code, "not_found");
  assertEquals(last.error.message.includes("reaped"), false);
  assertEquals(
    "reapedBefore" in (last.error.details as Record<string, unknown>),
    false,
  );
});

Deno.test("dataGet: reads the recorded owner's data when its definition is gone", async () => {
  const orphan = {
    modelType: "command/shell",
    modelId: "00000000-0000-4000-8000-00000000000a",
    modelName: "orphan",
  };
  let readFrom: { type: string; id: string } | undefined;
  const deps = makeDeps({
    lookupDefinition: () => Promise.resolve(null),
    findRecordedOwners: () => Promise.resolve([orphan]),
    findDataByName: (type, id) => {
      readFrom = { type: type.normalized, id };
      return Promise.resolve(makeDataItem());
    },
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "orphan",
      dataName: "output",
      includeContent: false,
      repoDir: ".",
    }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(readFrom, { type: "command/shell", id: orphan.modelId });
  if (completed?.kind !== "completed") throw new Error("not completed");
  assertEquals(completed.data.modelId, orphan.modelId);
  assertEquals(completed.data.modelName, "orphan");
  assertEquals(completed.data.modelType, "command/shell");
});

function refusingGuard(): ResourceLoadGuard {
  return new ResourceLoadGuard({
    heapLimitBytes: () => 90,
    heapUsedBytes: () => 0,
  }, 10);
}

Deno.test("dataGet refuses content the load guard rejects by recorded size, naming the behavior, without reading it", async () => {
  let reads = 0;
  const deps = makeDeps({
    loadGuard: refusingGuard(),
    getContent: () => {
      reads++;
      return Promise.resolve(new Uint8Array(1));
    },
  });
  await assertRejects(
    () =>
      collect<DataGetEvent>(
        dataGet(createLibSwampContext(), deps, {
          modelIdOrName: "my-model",
          dataName: "output",
          includeContent: true,
          repoDir: ".",
        }),
      ),
    ResourceTooLargeToLoadError,
    "my-model/output@v1",
  );
  assertEquals(reads, 0);
});

Deno.test("dataGet refuses workflow-scoped content on its byte length when no size was recorded", async () => {
  const base = makeDeps();
  const deps = makeDeps({
    loadGuard: refusingGuard(),
    findDataInWorkflowRun: async (...args) => {
      const match = await base.findDataInWorkflowRun(...args);
      return match && {
        ...match,
        item: { ...match.item, data: { ...match.item.data, size: undefined } },
      };
    },
    getContent: () => Promise.resolve(new Uint8Array(40)),
  });
  await assertRejects(
    () =>
      collect<DataGetEvent>(
        dataGet(createLibSwampContext(), deps, {
          workflowName: "wf",
          dataName: "output",
          includeContent: true,
          repoDir: ".",
        }),
      ),
    ResourceTooLargeToLoadError,
    "my-model/output",
  );
});

const REFERENCED_LOG_TAGS = contentRefTags({
  kind: CONTENT_REF_KIND_SHELL_STDOUT,
  modelType: "model/type",
  modelId: "00000000-0000-4000-8000-000000000001",
  dataId: "result-1",
  name: "result",
  version: 1,
  sha256: "a".repeat(64),
  logicalSize: 400,
  logicalSha256: "b".repeat(64),
});

for (const scope of ["model", "workflow"] as const) {
  Deno.test(`dataGet: a ${scope}-scoped referenced log is refused on its logical size before it is read`, async () => {
    let reads = 0;
    const log: DataItem = {
      ...makeDataItem(),
      name: "log",
      contentType: "text/plain",
      tags: { modelName: "my-model", ...REFERENCED_LOG_TAGS },
      size: 40,
    };
    const deps = makeDeps({
      // a heap of 1000 bytes refuses an item past a third of it: the stored
      // 40 bytes pass, the logical 400 do not
      loadGuard: new ResourceLoadGuard({
        heapLimitBytes: () => 1000,
        heapUsedBytes: () => 0,
      }, 50),
      findDataByName: () => Promise.resolve(log),
      findDataInWorkflowRun: () =>
        Promise.resolve({
          item: {
            data: log,
            modelType: makeModelType(),
            modelId: makeDefinition().id,
            modelName: "my-model",
            jobName: "main",
            stepName: "build",
            contentPath: "/abs/path/to/data",
          },
          otherProducers: [],
        }),
      getContent: () => {
        reads++;
        return Promise.resolve(new TextEncoder().encode("x"));
      },
    });
    await assertRejects(
      () => completedData(deps, scope),
      ResourceTooLargeToLoadError,
    );
    assertEquals(reads, 0);
  });
}

Deno.test("dataGet: the Path of a referenced log is its resolved copy, shown absolute; other data keep the stored path", async () => {
  const copy = "/home/user/.swamp/resolved-logs/abc.log";
  const asked: Array<[string, number]> = [];
  const deps = makeDeps({
    getContentPath: () => "/repo/.swamp/data/model/type/id/output/1/raw",
    toRelativePath: (_repoDir, absolutePath) =>
      absolutePath.replace("/repo/", ""),
    readablePath: (_type, _modelId, name, version) => {
      asked.push([name, version]);
      return Promise.resolve(copy);
    },
  });
  const modelScoped = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      dataName: "output",
      includeContent: false,
      repoDir: "/repo",
    }),
  );
  const completed = modelScoped.at(-1) as Extract<
    DataGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.contentPath, copy);
  assertEquals(asked, [["output", 1]]);

  const workflowScoped = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      workflowName: "wf",
      dataName: "output",
      includeContent: false,
      repoDir: "/repo",
    }),
  );
  const fromRun = workflowScoped.at(-1) as Extract<
    DataGetEvent,
    { kind: "completed" }
  >;
  assertEquals(fromRun.data.contentPath, copy);

  const stored = await collect<DataGetEvent>(
    dataGet(
      createLibSwampContext(),
      makeDeps({
        getContentPath: () => "/repo/.swamp/data/model/type/id/output/1/raw",
        toRelativePath: (_repoDir, absolutePath) =>
          absolutePath.replace("/repo/", ""),
        readablePath: () =>
          Promise.resolve("/repo/.swamp/data/model/type/id/output/1/raw"),
      }),
      {
        modelIdOrName: "my-model",
        dataName: "output",
        includeContent: false,
        repoDir: "/repo",
      },
    ),
  );
  assertEquals(
    (stored.at(-1) as Extract<DataGetEvent, { kind: "completed" }>).data
      .contentPath,
    ".swamp/data/model/type/id/output/1/raw",
  );
});

for (const scope of ["model", "workflow"] as const) {
  Deno.test(`dataGet: a ${scope}-scoped referenced log carries its logical size beside the stored size; other data carry none`, async () => {
    const depsFor = (item: DataItem) =>
      makeDeps({
        findDataByName: () => Promise.resolve(item),
        findDataInWorkflowRun: () =>
          Promise.resolve({
            item: {
              data: item,
              modelType: makeModelType(),
              modelId: makeDefinition().id,
              modelName: "my-model",
              jobName: "main",
              stepName: "build",
              contentPath: "/abs/path/to/data",
            },
            otherProducers: [],
          }),
      });
    const log: DataItem = {
      ...makeDataItem(),
      name: "log",
      contentType: "text/plain",
      tags: { modelName: "my-model", ...REFERENCED_LOG_TAGS },
      size: 40,
    };

    const referenced = await completedData(depsFor(log), scope, false);
    assertEquals(referenced.size, 40);
    assertEquals(referenced.logicalSize, 400);

    const plain = await completedData(
      depsFor({ ...log, tags: { modelName: "my-model" } }),
      scope,
      false,
    );
    assertEquals(plain.size, 40);
    assertEquals("logicalSize" in plain, false);
  });
}

Deno.test("unstorableDataNameNote: explains a name a Windows checkout skipped, and says nothing elsewhere (swamp-club#5450)", () => {
  for (const name of ["host:8080", "NUL"]) {
    assertStringIncludes(
      unstorableDataNameNote(name, "windows") ?? "",
      "cannot store that name as a file",
    );
    assertEquals(unstorableDataNameNote(name, "linux"), undefined);
  }
  assertEquals(unstorableDataNameNote("report", "windows"), undefined);
});

Deno.test("dataGet: on a Windows host, a lookup Windows refuses for such a name is explained as not kept here (swamp-club#5450)", async () => {
  for (
    const findDataByName of [
      () => Promise.reject(new Error("os error 123")),
      () => Promise.resolve(null),
    ]
  ) {
    const deps = makeDeps({ os: "windows", findDataByName });
    const events = await collect<DataGetEvent>(
      dataGet(createLibSwampContext(), deps, {
        modelIdOrName: "my-model",
        dataName: "host:8080",
        includeContent: false,
        repoDir: ".",
      }),
    );
    const last = events[events.length - 1];
    assertEquals(last.kind, "error");
    const error = (last as Extract<DataGetEvent, { kind: "error" }>).error;
    assertEquals(error.code, "not_found");
    assertStringIncludes(error.message, "cannot store that name as a file");
  }
});

Deno.test("dataGet: on a Windows host, data this host holds under a device-like name is read as usual (swamp-club#5450)", async () => {
  const deps = makeDeps({ os: "windows" });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      dataName: "aux.json",
      includeContent: false,
      repoDir: ".",
    }),
  );
  assertEquals(events[events.length - 1].kind, "completed");
});

Deno.test("dataGet: off Windows a failing lookup is not hidden (swamp-club#5450)", async () => {
  const deps = makeDeps({
    os: "linux",
    findDataByName: () => Promise.reject(new Error("disk on fire")),
  });
  await assertRejects(() =>
    collect<DataGetEvent>(
      dataGet(createLibSwampContext(), deps, {
        modelIdOrName: "my-model",
        dataName: "host:8080",
        includeContent: false,
        repoDir: ".",
      }),
    )
  );
});

Deno.test("dataGet: off Windows the same name is looked up as usual (swamp-club#5450)", async () => {
  let lookups = 0;
  const deps = makeDeps({
    os: "linux",
    findDataByName: () => {
      lookups++;
      return Promise.resolve(null);
    },
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      dataName: "host:8080",
      includeContent: false,
      repoDir: ".",
    }),
  );
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  const error = (last as Extract<DataGetEvent, { kind: "error" }>).error;
  assertEquals(error.message.includes("cannot store"), false);
  assertEquals(lookups, 1);
});

const SHARE_TYPE = ModelType.create("test/share");
const SHARE_DEFINITION = Definition.create({
  id: "00000000-0000-4000-8000-0000000000c2",
  name: "my-model",
  version: 1,
});
const SHARE_OWNER = {
  modelType: "test/share",
  modelId: SHARE_DEFINITION.id,
  modelName: "my-model",
};

async function lastEvent(
  deps: DataGetDeps,
  input: Partial<Parameters<typeof dataGet>[2]>,
): Promise<DataGetEvent> {
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      includeContent: true,
      repoDir: ".",
      ...input,
    }),
  );
  return events[events.length - 1];
}

Deno.test("dataGet: a behavior type reads the owner of that type when another type shares the name", async () => {
  const reads: Array<{ type: string; id: string }> = [];
  const deps = makeDeps({
    lookupDefinitionOfType: (type, idOrName) =>
      Promise.resolve(
        type.equals(SHARE_TYPE) && idOrName === "my-model"
          ? { definition: SHARE_DEFINITION, type }
          : null,
      ),
    findDataByName: (type, id) => {
      reads.push({ type: type.normalized, id });
      return Promise.resolve(makeDataItem());
    },
  });

  const data = await readCompleted(deps, {
    modelIdOrName: "my-model",
    dataName: "output",
    modelType: "test.share",
  });

  assertEquals(reads, [{ type: "test/share", id: SHARE_DEFINITION.id }]);
  assertEquals(data.modelType, "test/share");
  assertEquals(data.modelId, SHARE_DEFINITION.id);
  assertEquals(data.warnings?.length, 1);
});

Deno.test("dataGet: an untyped name shared by a behavior of another type is refused", async () => {
  const deps = makeDeps({
    findSameNamedOwners: () => Promise.resolve([SHARE_OWNER]),
  });

  const last = await lastEvent(deps, {
    modelIdOrName: "my-model",
    dataName: "output",
  });

  assertEquals(
    last.kind === "error" ? last.error.code : null,
    "validation_failed",
  );
  assertStringIncludes(
    last.kind === "error" ? last.error.message : "",
    "model/type, test/share",
  );
  assertStringIncludes(
    last.kind === "error" ? last.error.message : "",
    "--behavior-type",
  );
});

Deno.test("dataGet: a same-named behavior the caller cannot read never refuses the read", async () => {
  const deps = makeDeps({
    findSameNamedOwners: () => Promise.resolve([SHARE_OWNER]),
  });

  const data = await readCompleted(deps, {
    modelIdOrName: "my-model",
    dataName: "output",
    canReadOwner: () => Promise.resolve(false),
  });

  assertEquals(data.modelType, "model/type");
  assertEquals(data.warnings?.length, 1);
});

Deno.test("dataGet: an invalid behavior type is refused before any lookup", async () => {
  let looked = false;
  const deps = makeDeps({
    lookupDefinition: () => {
      looked = true;
      return Promise.resolve(null);
    },
  });

  const last = await lastEvent(deps, {
    modelIdOrName: "my-model",
    dataName: "output",
    modelType: "//",
  });

  assertEquals(
    last.kind === "error" ? last.error.code : null,
    "validation_failed",
  );
  assertEquals(looked, false);
});

Deno.test("dataGet: a behavior type with --workflow is refused", async () => {
  const last = await lastEvent(makeDeps(), {
    workflowName: "wf",
    dataName: "output",
    modelType: "test/share",
  });

  assertEquals(
    last.kind === "error" ? last.error.code : null,
    "validation_failed",
  );
});

Deno.test("dataGet: a run id with a behavior is refused before anything is looked up", async () => {
  const lookedUp: string[] = [];
  const deps = makeDeps({
    lookupDefinition: () => {
      lookedUp.push("definition");
      return Promise.resolve(null);
    },
    findDataByName: () => {
      lookedUp.push("data");
      return Promise.resolve(makeDataItem());
    },
  });
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      dataName: "output",
      runId: "run-1",
      includeContent: true,
      repoDir: ".",
    }),
  );
  const last = events.at(-1) as Extract<DataGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertStringIncludes(last.error.message, 'workflowRunId == "run-1"');
  assertEquals(lookedUp, []);
});

Deno.test("dataGet: an empty run id with a behavior reads as no run id", async () => {
  const data = await readCompleted(makeDeps(), {
    modelIdOrName: "my-model",
    dataName: "output",
    runId: "",
  });
  assertEquals(data.name, "output");
});
