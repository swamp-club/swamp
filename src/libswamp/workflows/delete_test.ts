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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { collect } from "../testing.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { createLibSwampContext } from "../context.ts";
import {
  workflowDelete,
  type WorkflowDeleteDeps,
  type WorkflowDeleteEvent,
  workflowDeletePreview,
} from "./delete.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";

const testWorkflow = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  name: "deploy-workflow",
} as unknown as Workflow;

function makeDeps(
  overrides: Partial<WorkflowDeleteDeps> = {},
): WorkflowDeleteDeps {
  return {
    findById: () => Promise.resolve(testWorkflow),
    findByName: () => Promise.resolve(testWorkflow),
    getPath: () => "/repo/workflows/deploy-workflow/workflow.yaml",
    pathExists: () => Promise.resolve(true),
    countRuns: () => Promise.resolve(0),
    deleteRuns: () => Promise.resolve(0),
    deleteRunsByIds: (_workflowId, runIds) => Promise.resolve([...runIds]),
    listRunIds: () => Promise.resolve([]),
    deleteRunSnapshots: () => Promise.resolve(),
    deleteEvaluated: () => Promise.resolve(),
    deleteWorkflow: () => Promise.resolve(),
    ...overrides,
  };
}

Deno.test("workflowDeletePreview: returns preview data with run count", async () => {
  const deps = makeDeps({ countRuns: () => Promise.resolve(5) });

  const preview = await workflowDeletePreview(
    createLibSwampContext(),
    deps,
    { workflowIdOrName: "deploy-workflow" },
  );

  assertEquals(preview.name, "deploy-workflow");
  assertEquals(preview.runCount, 5);
});

Deno.test("workflowDeletePreview: throws not_found for missing workflow", async () => {
  const deps = makeDeps({
    findByName: () => Promise.resolve(null),
  });

  try {
    await workflowDeletePreview(
      createLibSwampContext(),
      deps,
      { workflowIdOrName: "missing" },
    );
    throw new Error("Expected to throw");
  } catch (error) {
    assertEquals((error as { code: string }).code, "not_found");
  }
});

Deno.test("workflowDeletePreview: throws validation_failed for extension-only workflow", async () => {
  const deps = makeDeps({
    pathExists: () => Promise.resolve(false),
  });

  try {
    await workflowDeletePreview(
      createLibSwampContext(),
      deps,
      { workflowIdOrName: "deploy-workflow" },
    );
    throw new Error("Expected to throw");
  } catch (error) {
    assertEquals((error as { code: string }).code, "validation_failed");
  }
});

/** a workflow whose runs live in a list the fake deps remove from */
function storeDeps(
  runIds: string[],
  calls: string[],
  overrides: Partial<WorkflowDeleteDeps> = {},
): WorkflowDeleteDeps {
  const runs = [...runIds];
  return makeDeps({
    listRunIds: () => Promise.resolve([...runs]),
    deleteRunsByIds: (_workflowId, ids) => {
      const removed = ids.filter((id) => runs.includes(id));
      for (const id of removed) runs.splice(runs.indexOf(id), 1);
      calls.push(`runs:${removed.join(",")}`);
      return Promise.resolve(removed);
    },
    deleteRuns: () => {
      const count = runs.length;
      calls.push(`all-runs:${runs.join(",")}`);
      runs.length = 0;
      return Promise.resolve(count);
    },
    deleteRunSnapshots: (ids) => {
      calls.push(`snapshots:${ids.join(",")}`);
      return Promise.resolve();
    },
    deleteEvaluated: () => {
      calls.push("evaluated");
      return Promise.resolve();
    },
    deleteWorkflow: () => {
      calls.push("workflow");
      return Promise.resolve();
    },
    ...overrides,
  });
}

function lastError(events: WorkflowDeleteEvent[]) {
  const last = events.at(-1) as Extract<WorkflowDeleteEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  return last.error;
}

Deno.test("workflowDelete: yields completed after successful deletion", async () => {
  const calls: string[] = [];
  const deps = storeDeps(["run-a", "run-b", "run-c"], calls);

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  const completed = events.at(-1) as Extract<
    WorkflowDeleteEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.name, "deploy-workflow");
  assertEquals(completed.data.runsDeleted, 3);
  assertEquals(calls.at(-1), "workflow");
});

Deno.test("workflowDelete: deletes the runs a batch at a time, each with its snapshots, and the definition last", async () => {
  const calls: string[] = [];
  const batches: number[] = [];
  const deps = storeDeps(["r1", "r2", "r3", "r4", "r5"], calls, {
    batchSize: 2,
    runBatch: async (fn) => {
      calls.push("begin");
      const result = await fn();
      calls.push("commit");
      batches.push(calls.length);
      return result;
    },
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(calls, [
    "begin",
    "runs:r1,r2",
    "snapshots:r1,r2",
    "commit",
    "begin",
    "runs:r3,r4",
    "snapshots:r3,r4",
    "commit",
    "begin",
    "runs:r5",
    "snapshots:r5",
    "commit",
    "begin",
    "all-runs:",
    "snapshots:",
    "evaluated",
    "workflow",
    "commit",
  ]);
  assertEquals(
    events.filter((e) => e.kind === "runs_deleted"),
    [
      { kind: "runs_deleted", deleted: 2, total: 5 },
      { kind: "runs_deleted", deleted: 4, total: 5 },
      { kind: "runs_deleted", deleted: 5, total: 5 },
    ],
  );
});

Deno.test("workflowDelete: a run that starts during the delete goes with the definition", async () => {
  const calls: string[] = [];
  let deps: WorkflowDeleteDeps;
  const runs = ["r1"];
  deps = storeDeps(runs, calls, {
    runBatch: async (fn) => {
      const result = await fn();
      return result;
    },
  });
  const inner = deps.deleteRunsByIds;
  deps = {
    ...deps,
    deleteRunsByIds: async (workflowId, ids) => {
      const removed = await inner(workflowId, ids);
      // a scheduled fire lands between the batch and the final step
      calls.push("fired");
      return removed;
    },
    listRunIds: (() => {
      let listed = 0;
      return () => Promise.resolve(listed++ === 0 ? ["r1"] : ["late"]);
    })(),
    deleteRuns: () => {
      calls.push("all-runs");
      return Promise.resolve(1);
    },
  };

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(calls, [
    "runs:r1",
    "fired",
    "snapshots:r1",
    "all-runs",
    "snapshots:late",
    "evaluated",
    "workflow",
  ]);
  const completed = events.at(-1) as Extract<
    WorkflowDeleteEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.runsDeleted, 2);
});

Deno.test("workflowDelete: an abort between batches keeps the workflow and its remaining runs", async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const deps = storeDeps(["r1", "r2", "r3"], calls, {
    batchSize: 1,
    runBatch: async (fn) => {
      const result = await fn();
      controller.abort();
      return result;
    },
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
      signal: controller.signal,
    }),
  );

  assertEquals(calls, ["runs:r1", "snapshots:r1"]);
  const error = lastError(events);
  assertEquals(error.code, "workflow_delete_incomplete");
  assertStringIncludes(error.message, "after 1 of 3 runs");
  assertStringIncludes(error.message, "cancelled");
  assertStringIncludes(error.message, "run the command again");
});

Deno.test("workflowDelete: a failed batch keeps the definition and the snapshots of runs it did not remove", async () => {
  const calls: string[] = [];
  let batch = 0;
  const deps = storeDeps(["r1", "r2", "r3"], calls, {
    batchSize: 1,
    runBatch: (fn) =>
      ++batch === 2 ? Promise.reject(new Error("disk error")) : fn(),
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(calls, ["runs:r1", "snapshots:r1"]);
  const error = lastError(events);
  assertEquals(error.code, "workflow_delete_incomplete");
  assertStringIncludes(error.message, "after 1 of 3 runs");
  assertStringIncludes(error.message, "disk error");
});

Deno.test("workflowDelete: a workflow renamed while its runs were deleted is kept, and the delete says so", async () => {
  const calls: string[] = [];
  const renamed = { ...testWorkflow, name: "renamed" } as unknown as Workflow;
  const deps = storeDeps(["r1"], calls, {
    findById: (() => {
      let reads = 0;
      return () => Promise.resolve(reads++ === 0 ? testWorkflow : renamed);
    })(),
    findByName: () => Promise.resolve(null),
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: testWorkflow.id,
      byId: true,
    }),
  );

  assertEquals(calls.includes("workflow"), false);
  const error = lastError(events);
  assertEquals(error.code, "workflow_delete_incomplete");
  assertStringIncludes(error.message, "renamed or removed");
});

Deno.test("workflowDelete: a batch whose runs may not be deleted stops the delete before removing them", async () => {
  const calls: string[] = [];
  const checked: string[][] = [];
  const deps = storeDeps(["r1", "r2", "r3"], calls, {
    batchSize: 2,
    assertRunsDeletable: (_workflowId, runIds) => {
      checked.push([...runIds]);
      return runIds.includes("r3")
        ? Promise.reject(new Error("run r3 needs admin"))
        : Promise.resolve();
    },
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(checked, [["r1", "r2"], ["r3"]]);
  assertEquals(calls, ["runs:r1,r2", "snapshots:r1,r2"]);
  assertStringIncludes(lastError(events).message, "run r3 needs admin");
});

Deno.test("workflowDelete: the final step checks the runs that arrived during the delete", async () => {
  const calls: string[] = [];
  const checked: string[][] = [];
  const deps = storeDeps([], calls, {
    listRunIds: (() => {
      let listed = 0;
      return () => Promise.resolve(listed++ === 0 ? [] : ["late"]);
    })(),
    assertRunsDeletable: (_workflowId, runIds) => {
      checked.push([...runIds]);
      return Promise.reject(new Error("run late needs admin"));
    },
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(checked, [["late"]]);
  assertEquals(calls.includes("workflow"), false);
  assertStringIncludes(lastError(events).message, "run late needs admin");
});

Deno.test("workflowDelete: a failed final step keeps the definition", async () => {
  const calls: string[] = [];
  const deps = storeDeps(["r1"], calls, {
    deleteEvaluated: () => Promise.reject(new Error("disk error")),
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(calls.includes("workflow"), false);
  assertEquals(lastError(events).code, "workflow_delete_incomplete");
});

Deno.test("workflowDelete: yields error when workflow not found", async () => {
  const deps = makeDeps({
    findByName: () => Promise.resolve(null),
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "missing",
    }),
  );

  const last = events[events.length - 1] as Extract<
    WorkflowDeleteEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_found");
});

Deno.test("workflowDelete: a UUID is looked up by name first", async () => {
  const deleted: string[] = [];
  const impostor = {
    id: "00000000-0000-4000-8000-000000000000",
    name: testWorkflow.id,
  } as unknown as Workflow;
  const deps = makeDeps({
    findByName: () => Promise.resolve(impostor),
    findById: (id) =>
      Promise.resolve(id === impostor.id ? impostor : testWorkflow),
    deleteWorkflow: (id) => {
      deleted.push(id);
      return Promise.resolve();
    },
  });

  await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: testWorkflow.id,
    }),
  );

  assertEquals(deleted, [impostor.id]);
});

Deno.test("workflowDelete: with byId deletes the workflow with that id, never a same-named one", async () => {
  const deleted: string[] = [];
  const impostor = {
    id: "00000000-0000-4000-8000-000000000000",
    name: testWorkflow.id,
  } as unknown as Workflow;
  const deps = makeDeps({
    findByName: () => Promise.resolve(impostor),
    findById: () => Promise.resolve(testWorkflow),
    deleteWorkflow: (id) => {
      deleted.push(id);
      return Promise.resolve();
    },
  });

  await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: testWorkflow.id,
      byId: true,
    }),
  );

  assertEquals(deleted, [testWorkflow.id]);
});

Deno.test("workflowDelete: removes each batch's wait records after its runs, and the workflow's with the definition", async () => {
  const calls: string[] = [];
  const deps = storeDeps(["run-a", "run-b"], calls, {
    deleteRunWaitRecords: (runIds) => {
      calls.push(`run-waits:${runIds.join(",")}`);
      return Promise.resolve();
    },
    deleteWaitRecords: (runIds, workflowId) => {
      calls.push(`waits:${runIds.join(",")}@${workflowId}`);
      return Promise.resolve();
    },
  });

  await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(calls, [
    "runs:run-a,run-b",
    "snapshots:run-a,run-b",
    "run-waits:run-a,run-b",
    "all-runs:",
    "snapshots:",
    `waits:@${testWorkflow.id}`,
    "evaluated",
    "workflow",
  ]);
});

Deno.test("workflowDelete: a failed run delete leaves the signal wait records in place", async () => {
  let removed = false;
  const deps = makeDeps({
    listRunIds: () => Promise.resolve(["run-a"]),
    deleteRunsByIds: () => Promise.reject(new Error("disk full")),
    deleteRunWaitRecords: () => {
      removed = true;
      return Promise.resolve();
    },
    deleteWaitRecords: () => {
      removed = true;
      return Promise.resolve();
    },
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(removed, false);
  assertEquals(lastError(events).code, "workflow_delete_incomplete");
});

Deno.test("workflowDelete: an unreachable wait store does not leave the workflow half deleted", async () => {
  const calls: string[] = [];
  const deps = storeDeps(["run-a"], calls, {
    deleteRunWaitRecords: () => Promise.reject(new Error("bucket unreachable")),
    deleteWaitRecords: () => Promise.reject(new Error("bucket unreachable")),
  });

  const events = await collect<WorkflowDeleteEvent>(
    workflowDelete(createLibSwampContext(), deps, {
      workflowIdOrName: "deploy-workflow",
    }),
  );

  assertEquals(calls.slice(-2), ["evaluated", "workflow"]);
  assertEquals(events.at(-1)?.kind, "completed");
});

Deno.test("workflowDelete: records the deleted workflow and the principal on the span", async () => {
  await withCapturedSpans(async (spans) => {
    await collect(
      workflowDelete(createLibSwampContext(), makeDeps(), {
        workflowIdOrName: testWorkflow.id,
        principalId: "user:alice",
      }),
    );
    const span = findSpan(spans, "swamp.workflow.delete");
    assertEquals(span.attributes["workflow.id_or_name"], testWorkflow.id);
    assertEquals(span.attributes["workflow.name"], "deploy-workflow");
    assertEquals(span.attributes["workflow.id"], testWorkflow.id);
    assertEquals(span.attributes["auth.principal.id"], "user:alice");
  });
});

Deno.test("workflowDelete: records no target or principal on the span when neither is known", async () => {
  await withCapturedSpans(async (spans) => {
    await collect(
      workflowDelete(
        createLibSwampContext(),
        makeDeps({
          findById: () => Promise.resolve(null),
          findByName: () => Promise.resolve(null),
        }),
        { workflowIdOrName: "missing-workflow" },
      ),
    );
    const span = findSpan(spans, "swamp.workflow.delete");
    assertEquals(span.attributes["workflow.id_or_name"], "missing-workflow");
    assertEquals(span.attributes["workflow.name"], undefined);
    assertEquals(span.attributes["auth.principal.id"], undefined);
  });
});
