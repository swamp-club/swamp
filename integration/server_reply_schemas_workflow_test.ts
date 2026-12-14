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

import { assert, assertEquals } from "@std/assert";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { captureRaw } from "../src/presentation/output/terminal_output_test_helpers.ts";
import { createContext } from "../src/cli/context.ts";
import { renderApprovals } from "../src/cli/commands/workflow_approvals.ts";
import {
  WorkflowApprovalsReplySchema,
  WorkflowApproveReplySchema,
  WorkflowGetReplySchema,
  WorkflowScheduleListReplySchema,
  WorkflowSignalReplySchema,
  WorkflowTriggerGetReplySchema,
  WorkflowTriggerSetReplySchema,
  WorkflowWaitsReplySchema,
} from "../src/serve/reply_schemas.ts";

await initializeLogging({});

const approval = {
  workflowName: "w",
  runId: "r",
  stepName: "s",
  inputs: {},
};

const gate = {
  gate: "canary",
  job: "patch",
  selector: { labels: { fleet: "web" }, platform: "linux" },
  members: [{ worker: "w-1", disposition: "dispatch", batch: 0 }],
  batches: [["w-1"], ["w-2"]],
  budget: { allowed: null, used: 1 },
  canary: {
    lanes: [{
      worker: "w-1",
      status: "failed",
      failedSteps: [{ step: "s", error: "e" }],
      assertions: [{ step: "s", severity: "warn", message: "m" }],
    }],
  },
  next: ["w-2"],
};

Deno.test("reply schemas: approvals from a serve that sends no lists are accepted", () => {
  assert(WorkflowApprovalsReplySchema.safeParse({ data: {} }).success);
});

Deno.test("reply schemas: a fan-out gate the approvals renderer prints is accepted and printed", () => {
  const reply = { data: { approvals: [{ ...approval, fanOutGate: gate }] } };
  const parsed = WorkflowApprovalsReplySchema.safeParse(reply);
  assert(parsed.success);
  captureRaw(() =>
    renderApprovals(
      createContext({}, ["workflow"], () => undefined),
      reply.data.approvals as never,
    )
  );
});

Deno.test("reply schemas: a fan-out gate missing a field its prompt reads is refused", () => {
  for (const field of ["job", "selector", "members", "batches", "budget"]) {
    const partial: Record<string, unknown> = { ...gate };
    delete partial[field];
    const reply = {
      data: { approvals: [{ ...approval, fanOutGate: partial }] },
    };
    assert(!WorkflowApprovalsReplySchema.safeParse(reply).success, field);
  }
  const unbudgeted = { ...gate, budget: {} };
  assert(
    !WorkflowApprovalsReplySchema.safeParse({
      data: { approvals: [{ ...approval, fanOutGate: unbudgeted }] },
    }).success,
  );
});

Deno.test("reply schemas: a null where approvals tests only for undefined is refused", () => {
  for (const field of ["canDecide", "canCancel", "fanOutGate"]) {
    const reply = { data: { approvals: [{ ...approval, [field]: null }] } };
    assert(!WorkflowApprovalsReplySchema.safeParse(reply).success, field);
  }
});

Deno.test("reply schemas: an approve naming a parent without its resume command is refused", () => {
  const data = { runId: "r", workflowName: "w", stepName: "s" };
  const parent = { workflowName: "p", runId: "pr" };
  assert(
    !WorkflowApproveReplySchema.safeParse({
      data: { ...data, awaitingParent: parent },
    }).success,
  );
  assert(
    WorkflowApproveReplySchema.safeParse({
      data: { ...data, awaitingParent: { ...parent, resumeCommand: "c" } },
    }).success,
  );
});

Deno.test("reply schemas: a signal reply of a kind newer than this build is accepted, so the command can say so", () => {
  assert(WorkflowSignalReplySchema.safeParse({}).success);
  assert(WorkflowSignalReplySchema.safeParse({ receipt: {} }).success);
});

Deno.test("reply schemas: a null signal reply kind is refused, since the command tests only for undefined", () => {
  for (const kind of ["data", "pending", "accepted"]) {
    assert(
      !WorkflowSignalReplySchema.safeParse({ [kind]: null }).success,
      kind,
    );
  }
});

Deno.test("reply schemas: waits from a serve that predates --pending are accepted, and a null pending list is refused", () => {
  assert(WorkflowWaitsReplySchema.safeParse({ data: {} }).success);
  assert(
    !WorkflowWaitsReplySchema.safeParse({ data: { pending: null } }).success,
  );
});

Deno.test("reply schemas: a workflow get reply may hold the stored definition, as an object only", () => {
  for (
    const [definition, accepted] of [
      [{ name: "w" }, true],
      [undefined, true],
      [null, true],
      ["w", false],
    ] as const
  ) {
    assertEquals(
      WorkflowGetReplySchema.safeParse({
        data: { name: "w", jobs: [], definition },
      }).success,
      accepted,
    );
  }
});

Deno.test("reply schemas: a schedule's time zone survives the trigger and schedule list replies", () => {
  const get = WorkflowTriggerGetReplySchema.parse({
    data: {
      workflowName: "w",
      builtIn: { schedule: "0 7 * * *", timezone: "Asia/Tokyo", inputs: {} },
      override: { schedule: "0 8 * * *", timezone: "Europe/Berlin" },
      effective: {
        schedule: "0 8 * * *",
        timezone: "Europe/Berlin",
        inputs: {},
      },
    },
  });
  assertEquals(get.data.builtIn?.timezone, "Asia/Tokyo");
  assertEquals(get.data.override?.timezone, "Europe/Berlin");
  assertEquals(get.data.effective.timezone, "Europe/Berlin");

  const set = WorkflowTriggerSetReplySchema.parse({
    data: {
      workflowName: "w",
      entry: { schedule: "0 8 * * *", timezone: "Europe/Berlin" },
    },
  });
  assertEquals(set.data.entry.timezone, "Europe/Berlin");

  const list = WorkflowScheduleListReplySchema.parse({
    data: {
      schedules: [{
        workflowName: "w",
        schedule: "0 8 * * *",
        timezone: "Europe/Berlin",
        nextRun: null,
      }],
    },
  });
  assertEquals(list.data.schedules[0].timezone, "Europe/Berlin");
});

Deno.test("reply schemas: a serve that predates time zones still parses, with none", () => {
  const get = WorkflowTriggerGetReplySchema.parse({
    data: {
      workflowName: "w",
      builtIn: null,
      override: null,
      effective: { schedule: "0 8 * * *", inputs: {} },
    },
  });
  assertEquals(get.data.effective.timezone, undefined);
});
