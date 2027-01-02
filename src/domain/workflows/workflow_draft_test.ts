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

import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  readWorkflowDraft,
  WORKFLOW_DRAFT_MAX_BYTES,
  WorkflowDraftError,
  workflowOfDraft,
} from "./workflow_draft.ts";

const step = {
  name: "look",
  task: {
    type: "behavior",
    behavior: "servers",
    methodName: "list",
    inputs: { a: 1, b: 2 },
  },
};
const drafted = {
  name: "its-own-name",
  description: "Servers low on disk",
  jobs: [{ name: "main", steps: [step] }],
};
const read = (workflow: unknown, warnings?: unknown) =>
  readWorkflowDraft("low-disk", {
    workflow,
    ...(warnings === undefined ? {} : { warnings }),
  });

Deno.test("readWorkflowDraft: the command's name wins, and the draft's id is never used", async () => {
  const id = crypto.randomUUID();
  const draft = await read({ ...drafted, id }, ["Check the limit"]);
  assertEquals(draft.workflow.name, "low-disk");
  assertEquals(draft.content.name, "low-disk");
  assertNotEquals(`${draft.workflow.id}`, `${id}`);
  assertEquals("id" in draft.content, false);
  assertEquals(draft.warnings, ["Check the limit"]);
});

Deno.test("readWorkflowDraft: what is shown is what would be saved", async () => {
  const draft = await read(drafted);
  const { id: _id, ...saved } = JSON.parse(
    JSON.stringify(draft.workflow.toData()),
  );
  assertEquals(draft.content as unknown, saved);
});

Deno.test("readWorkflowDraft: the digest is stable, and changes with each part", async () => {
  const { digest } = await read(drafted, ["w"]);
  const reordered = {
    jobs: [{
      steps: [{
        task: { ...step.task, inputs: { b: 2, a: 1 } },
        name: step.name,
      }],
      name: "main",
    }],
    description: drafted.description,
  };
  assertEquals((await read(reordered, ["w"])).digest, digest);

  const others = [
    await read(drafted, ["other"]),
    await read(drafted),
    await read({ ...drafted, description: "changed" }, ["w"]),
    await read({
      ...drafted,
      jobs: [{
        name: "main",
        steps: [{ ...step, task: { ...step.task, methodName: "delete" } }],
      }],
    }, ["w"]),
    await readWorkflowDraft("other-name", {
      workflow: drafted,
      warnings: ["w"],
    }),
  ];
  for (const other of others) assertNotEquals(other.digest, digest);
});

for (
  const [what, change, where] of [
    [
      "a trigger",
      { trigger: { schedule: "0 8 * * *", timezon: "UTC" } },
      "trigger.timezon",
    ],
    ["a task", {
      jobs: [{
        name: "main",
        steps: [{ ...step, task: { ...step.task, input: {} } }],
      }],
    }, "input"],
    ["the workflow", { retries: 3 }, "retries"],
  ] as const
) {
  Deno.test(`readWorkflowDraft: a key that loading ${what} would drop is refused`, async () => {
    const error = await assertRejects(
      () => read({ ...drafted, ...change }),
      WorkflowDraftError,
    );
    assertStringIncludes(error.message, where);
  });
}

Deno.test("readWorkflowDraft: a result that is no draft is refused", async () => {
  for (
    const attributes of [
      undefined,
      {},
      { workflow: "name: x" },
      { workflow: drafted, warnings: "one" },
      { workflow: drafted, note: "extra" },
      { workflow: { description: "no jobs" } },
    ]
  ) {
    await assertRejects(
      () => readWorkflowDraft("low-disk", attributes),
      WorkflowDraftError,
    );
  }
});

Deno.test("workflowOfDraft: refuses a bad name and a draft over the size limit", () => {
  assertThrows(() => workflowOfDraft("Low Disk", drafted), WorkflowDraftError);
  assertThrows(() => workflowOfDraft("../x", drafted), WorkflowDraftError);
  assertThrows(
    () =>
      workflowOfDraft("low-disk", {
        ...drafted,
        description: "é".repeat(WORKFLOW_DRAFT_MAX_BYTES / 2),
      }),
    WorkflowDraftError,
    "too large",
  );
});
