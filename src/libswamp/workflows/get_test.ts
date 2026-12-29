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
import { Workflow } from "../../domain/workflows/workflow.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  isUuid,
  workflowGet,
  type WorkflowGetDeps,
  type WorkflowGetEvent,
} from "./get.ts";

const testWorkflow = {
  id: "550e8400-e29b-41d4-a716-446655440000" as unknown as WorkflowId,
  name: "my-workflow",
  version: 1,
  inputs: {
    properties: {
      labelKey: { type: "string", default: "role", description: "Label key" },
    },
    required: [],
  },
  trigger: { schedule: "0 3 * * *", inputs: { env: "prod" } },
  tags: { env: "staging" },
  reports: { require: ["junit"] },
  jobs: [{
    name: "job1",
    dependsOn: [],
    steps: [{
      name: "step1",
      dependsOn: [],
      task: { toData: () => ({ type: "model/run" }) },
    }],
  }],
};

function makeDeps(overrides: {
  workflow?: typeof testWorkflow | null;
  workflowPath?: string;
}): WorkflowGetDeps {
  return {
    findWorkflow: () =>
      Promise.resolve(
        overrides.workflow as Awaited<
          ReturnType<WorkflowGetDeps["findWorkflow"]>
        >,
      ),
    getWorkflowPath: () =>
      overrides.workflowPath ?? "/workflows/my-workflow.yaml",
  };
}

Deno.test("workflowGet yields resolving -> completed with workflow data on success", async () => {
  const deps = makeDeps({
    workflow: testWorkflow,
    workflowPath: "/workflows/my-workflow.yaml",
  });

  const events = await collect<WorkflowGetEvent>(
    workflowGet(createLibSwampContext(), deps, "my-workflow"),
  );

  assertEquals(events, [
    { kind: "resolving" },
    {
      kind: "completed",
      data: {
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "my-workflow",
        description: undefined,
        version: 1,
        inputs: {
          properties: {
            labelKey: {
              type: "string",
              default: "role",
              description: "Label key",
            },
          },
          required: [],
        },
        trigger: { schedule: "0 3 * * *", inputs: { env: "prod" } },
        tags: { env: "staging" },
        reports: { require: ["junit"] },
        jobs: [{
          name: "job1",
          description: undefined,
          dependsOn: [],
          steps: [{
            name: "step1",
            description: undefined,
            dependsOn: [],
            task: { type: "model/run" },
          }],
        }],
        path: "/workflows/my-workflow.yaml",
      },
    },
  ]);
});

Deno.test("workflowGet yields resolving -> error with not_found when workflow does not exist", async () => {
  const deps = makeDeps({ workflow: null });

  const events = await collect<WorkflowGetEvent>(
    workflowGet(createLibSwampContext(), deps, "missing-workflow"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<WorkflowGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_found");
});

Deno.test("isUuid returns true for a valid UUID", () => {
  assertEquals(isUuid("550e8400-e29b-41d4-a716-446655440000"), true);
});

Deno.test("isUuid returns false for a non-UUID string", () => {
  assertEquals(isUuid("my-workflow"), false);
});

Deno.test("workflowGet with byId uses the id-only lookup", async () => {
  const deps: WorkflowGetDeps = {
    ...makeDeps({ workflow: null }),
    findWorkflowById: () =>
      Promise.resolve(
        testWorkflow as unknown as Awaited<
          ReturnType<WorkflowGetDeps["findWorkflow"]>
        >,
      ),
  };
  const events = await collect<WorkflowGetEvent>(
    workflowGet(createLibSwampContext(), deps, testWorkflow.id, {
      byId: true,
    }),
  );
  assertEquals(events.at(-1)?.kind, "completed");
});

Deno.test("workflowGet with byId fails rather than fall back when no id-only lookup is wired", async () => {
  const deps = makeDeps({ workflow: testWorkflow });
  let failed = false;
  try {
    await collect<WorkflowGetEvent>(
      workflowGet(createLibSwampContext(), deps, testWorkflow.id, {
        byId: true,
      }),
    );
  } catch {
    failed = true;
  }
  assertEquals(failed, true);
});

Deno.test("workflowGet: the stored definition is whole and only there when asked for", async () => {
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "my-workflow",
    inputs: undefined,
    concurrency: 2,
    vaults: ["prod"],
    jobs: [{
      name: "job1",
      steps: [{
        name: "step1",
        guard: "inputs.go",
        task: {
          type: "model_method",
          modelIdOrName: "550e8400-e29b-41d4-a716-446655440001",
          methodName: "run",
        },
      }],
    }],
  });
  const deps: WorkflowGetDeps = {
    findWorkflow: () => Promise.resolve(workflow),
    getWorkflowPath: () => "/workflows/my-workflow.yaml",
  };
  for (const withDefinition of [true, false, undefined]) {
    const events = await collect<WorkflowGetEvent>(
      workflowGet(createLibSwampContext(), deps, "my-workflow", {
        withDefinition,
      }),
    );
    const last = events[events.length - 1];
    assertEquals(
      last.kind === "completed" ? last.data.definition : null,
      withDefinition
        ? JSON.parse(JSON.stringify(workflow.toData()))
        : undefined,
    );
  }
});

Deno.test("workflowGet: returns a workflow's guidance", async () => {
  const guidance = {
    description: "Use when rolling back.",
    body: "# Rollback\n\nConfirm first.",
  };
  const deps = makeDeps({
    workflow: { ...testWorkflow, guidance } as typeof testWorkflow,
  });
  const events = await collect<WorkflowGetEvent>(
    workflowGet(createLibSwampContext(), deps, "my-workflow"),
  );
  const completed = events[1] as Extract<
    WorkflowGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.guidance, guidance);
});

Deno.test("workflowGet: a workflow without guidance has no guidance key", async () => {
  const events = await collect<WorkflowGetEvent>(
    workflowGet(
      createLibSwampContext(),
      makeDeps({ workflow: testWorkflow }),
      "my-workflow",
    ),
  );
  const completed = events[1] as Extract<
    WorkflowGetEvent,
    { kind: "completed" }
  >;
  assertEquals("guidance" in completed.data, false);
});

Deno.test("workflowGet: carries the workflow's effective run retention when it can be read", async () => {
  const deps: WorkflowGetDeps = {
    ...makeDeps({ workflow: testWorkflow }),
    runRetention: () =>
      Promise.resolve({ duration: "14d", source: "workflow", enforced: true }),
  };
  const events = await collect<WorkflowGetEvent>(
    workflowGet(createLibSwampContext(), deps, "my-workflow", {
      withRunRetention: true,
    }),
  );
  const done = events[1] as Extract<WorkflowGetEvent, { kind: "completed" }>;
  assertEquals(done.data.runRetention, {
    duration: "14d",
    source: "workflow",
    enforced: true,
  });
});

Deno.test("workflowGet: a run retention it cannot read is left out, never failing the get", async () => {
  const deps: WorkflowGetDeps = {
    ...makeDeps({ workflow: testWorkflow }),
    runRetention: () => Promise.reject(new Error("unreadable .swamp.yaml")),
  };
  const events = await collect<WorkflowGetEvent>(
    workflowGet(createLibSwampContext(), deps, "my-workflow", {
      withRunRetention: true,
    }),
  );
  const done = events[1] as Extract<WorkflowGetEvent, { kind: "completed" }>;
  assertEquals(done.kind, "completed");
  assertEquals("runRetention" in done.data, false);
});

Deno.test("workflowGet: leaves the run retention out unless asked, so get output can be edited and sent back", async () => {
  let asked = false;
  const deps: WorkflowGetDeps = {
    ...makeDeps({ workflow: testWorkflow }),
    runRetention: () => {
      asked = true;
      return Promise.resolve({
        duration: "14d",
        source: "workflow",
        enforced: true,
      });
    },
  };
  const events = await collect<WorkflowGetEvent>(
    workflowGet(createLibSwampContext(), deps, "my-workflow"),
  );
  const done = events[1] as Extract<WorkflowGetEvent, { kind: "completed" }>;
  assertEquals("runRetention" in done.data, false);
  assertEquals(asked, false);
});
