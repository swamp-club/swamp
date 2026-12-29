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
import { configure, reset } from "@logtape/logtape";
import type { WorkflowDeleteEvent } from "../../libswamp/workflows/delete.ts";
import { createWorkflowDeleteRenderer } from "./workflow_delete.ts";

function capture(fn: () => void): string {
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    fn();
  } finally {
    console.log = origLog;
  }
  return output.join("\n");
}

const PROGRESS: Extract<WorkflowDeleteEvent, { kind: "runs_deleted" }>[] = [
  { kind: "runs_deleted", deleted: 50, total: 70 },
  { kind: "runs_deleted", deleted: 70, total: 70 },
];

const COMPLETED: Extract<WorkflowDeleteEvent, { kind: "completed" }> = {
  kind: "completed",
  data: {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "deploy",
    workflowPath: "/repo/workflows/deploy.yaml",
    runsDeleted: 70,
  },
};

Deno.test("workflowDeleteRenderer json: prints only the final document, never progress", () => {
  const handlers = createWorkflowDeleteRenderer("json").handlers();
  const output = capture(() => {
    for (const event of PROGRESS) handlers.runs_deleted(event);
    handlers.completed(COMPLETED);
  });
  assertEquals(JSON.parse(output), {
    deleted: {
      id: COMPLETED.data.id,
      name: "deploy",
      workflowPath: "/repo/workflows/deploy.yaml",
    },
    runsDeleted: 70,
  });
});

Deno.test("workflowDeleteRenderer log: logs each batch's progress, then the result", async () => {
  const messages: string[] = [];
  await configure({
    reset: true,
    sinks: {
      kept: (record) => {
        messages.push(record.message.map((part) => String(part)).join(""));
      },
    },
    loggers: [
      { category: ["workflow"], sinks: ["kept"], lowestLevel: "info" },
      { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
    ],
  });
  let output: string;
  try {
    const handlers = createWorkflowDeleteRenderer("log").handlers();
    output = capture(() => {
      for (const event of PROGRESS) handlers.runs_deleted(event);
      handlers.completed(COMPLETED);
    });
  } finally {
    await reset();
  }
  assertEquals(output, "");
  assertEquals(messages, [
    "Deleted 50 of 70 runs",
    "Deleted 70 of 70 runs",
    "Deleted workflow: deploy",
    "Runs deleted: 70",
  ]);
});
