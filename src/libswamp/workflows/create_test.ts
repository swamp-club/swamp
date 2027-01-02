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
import { join } from "@std/path";
import { collect } from "../testing.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createWorkflowCreateDeps,
  workflowCreate,
  type WorkflowCreateDeps,
  type WorkflowCreateEvent,
} from "./create.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";

function makeDeps(
  overrides: Partial<WorkflowCreateDeps> = {},
): WorkflowCreateDeps {
  return {
    findByName: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    getPath: () => "/repo/workflows/my-workflow.yaml",
    ...overrides,
  };
}

Deno.test("workflowCreate: yields completed on successful creation", async () => {
  let savedWorkflow: Workflow | null = null;
  const deps = makeDeps({
    save: (workflow) => {
      savedWorkflow = workflow;
      return Promise.resolve();
    },
    getPath: () => "/repo/workflows/my-workflow.yaml",
  });

  const events = await collect<WorkflowCreateEvent>(
    workflowCreate(createLibSwampContext(), deps, { name: "my-workflow" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "creating" });
  const completed = events[1] as Extract<
    WorkflowCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.name, "my-workflow");
  assertEquals(completed.data.path, "/repo/workflows/my-workflow.yaml");
  assertEquals(completed.data.jobs.length, 1);
  assertEquals(completed.data.jobs[0].name, "main");
  assertEquals(completed.data.jobs[0].steps.length, 1);
  assertEquals(completed.data.jobs[0].steps[0].name, "example");
  assertEquals(savedWorkflow !== null, true);
});

Deno.test("workflowCreate: yields error when name already exists", async () => {
  const deps = makeDeps({
    findByName: () =>
      Promise.resolve({
        id: "wf-1",
        name: "existing-workflow",
      } as unknown as Workflow),
  });

  const events = await collect<WorkflowCreateEvent>(
    workflowCreate(createLibSwampContext(), deps, {
      name: "existing-workflow",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "creating" });
  const last = events[1] as Extract<
    WorkflowCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "already_exists");
});

Deno.test("workflowCreate: yields validation error for an invalid name without saving", async () => {
  const cases = [
    { name: "WfUpper", rule: "must be lowercase alphanumeric" },
    { name: "a".repeat(65), rule: "must be at most 64 characters" },
  ];
  for (const { name, rule } of cases) {
    const calls: string[] = [];
    const deps = makeDeps({
      findByName: () => {
        calls.push("findByName");
        return Promise.resolve(null);
      },
      save: () => {
        calls.push("save");
        return Promise.resolve();
      },
    });

    const events = await collect<WorkflowCreateEvent>(
      workflowCreate(createLibSwampContext(), deps, { name }),
    );

    assertEquals(events.length, 2, name);
    assertEquals(events[0], { kind: "creating" });
    const last = events[1] as Extract<
      WorkflowCreateEvent,
      { kind: "error" }
    >;
    assertEquals(last.kind, "error", name);
    assertEquals(last.error.code, "validation_failed", name);
    assertStringIncludes(last.error.message, `Invalid workflow name: ${name}.`);
    assertStringIncludes(last.error.message, rule);
    assertEquals(calls, [], name);
  }
});

Deno.test("workflowCreate: records the principal on the span only when given", async () => {
  await withCapturedSpans(async (spans) => {
    await collect<WorkflowCreateEvent>(
      workflowCreate(createLibSwampContext(), makeDeps(), {
        name: "my-workflow",
        principalId: "user:alice",
      }),
    );
    const span = findSpan(spans, "swamp.workflow.create");
    assertEquals(span.attributes["workflow.name"], "my-workflow");
    assertEquals(span.attributes["auth.principal.id"], "user:alice");
  });
  await withCapturedSpans(async (spans) => {
    await collect<WorkflowCreateEvent>(
      workflowCreate(createLibSwampContext(), makeDeps(), {
        name: "my-workflow",
      }),
    );
    const span = findSpan(spans, "swamp.workflow.create");
    assertEquals(span.attributes["auth.principal.id"], undefined);
  });
});

async function createIn(repoDir: string): Promise<WorkflowCreateEvent> {
  const events = await collect<WorkflowCreateEvent>(
    workflowCreate(createLibSwampContext(), createWorkflowCreateDeps(repoDir), {
      name: "deploy",
    }),
  );
  return events[events.length - 1];
}

Deno.test("workflowCreate: two at once give one success and one refusal (swamp-club#6735)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const last = await Promise.all([createIn(dir), createIn(dir)]);
    assertEquals(last.map((e) => e.kind).sort(), ["completed", "error"]);
    const refused = last.find((e) => e.kind === "error");
    assertEquals(
      refused?.kind === "error" && refused.error.code,
      "already_exists",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (
  const [what, file, content] of [
    ["can't be parsed", "workflow-deploy.yaml", "name: [deploy\n"],
    ["declares another name", "workflow-deploy.yaml", "other"],
    ["is broken elsewhere", "workflow-old.yaml", "name: deploy\njobs: 1\n"],
  ]
) {
  Deno.test(`workflowCreate: a file for the name that ${what} refuses the create and stays (swamp-club#6735)`, async () => {
    const dir = await Deno.makeTempDir();
    try {
      await createIn(dir);
      const created = join(dir, "workflows", "workflow-deploy.yaml");
      const text = content === "other"
        ? (await Deno.readTextFile(created)).replace(
          "name: deploy",
          "name: other",
        )
        : content;
      await Deno.remove(created);
      const path = join(dir, "workflows", file);
      await Deno.writeTextFile(path, text);

      const last = await createIn(dir);
      assertEquals(last.kind === "error" && last.error.code, "already_exists");
      // serve sends this message to callers
      assertEquals(
        last.kind === "error" && last.error.message.includes(dir),
        false,
      );
      assertEquals(await Deno.readTextFile(path), text);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
