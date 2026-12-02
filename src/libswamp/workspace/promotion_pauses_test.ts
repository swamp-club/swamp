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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import { dropPauses, settlePendingPauses } from "./promotion_pauses.ts";
import {
  FakePromotionServer,
  recordWriter,
  startedRecord,
  workflow,
} from "./promotion_test_helpers.ts";

const SCHEDULED = { schedule: "0 3 * * *" };

function setup(options: { schedule?: string } = SCHEDULED) {
  const server = new FakePromotionServer();
  const serverWorkflowId = server.put(workflow("nightly", options));
  const record = startedRecord();
  record.addPendingPause({ workflow: "nightly", serverWorkflowId });
  const settle = () =>
    settlePendingPauses(
      server,
      recordWriter(record),
      record.pendingPauses,
      "promoted",
    );
  return { server, record, settle, id: serverWorkflowId };
}

Deno.test("settlePendingPauses: asks nothing when none is pending", async () => {
  const server = new FakePromotionServer();
  assertEquals(
    await settlePendingPauses(server, recordWriter(startedRecord()), [], "x"),
    [],
  );
  assertEquals(server.calls, []);
});

Deno.test("settlePendingPauses: pauses a stored schedule the serve has not loaded, and drops it", async () => {
  const { server, record, settle, id } = setup();
  assertEquals(await settle(), [
    { workflow: "nightly", outcome: "paused", reason: null, code: null },
  ]);
  assertEquals(server.paused.has(id), true);
  assertEquals(record.pendingPauses, []);
});

Deno.test("settlePendingPauses: drops one that is paused already, has no schedule, or is of another workflow now", async () => {
  const paused = setup();
  paused.server.paused.add(paused.id);
  assertEquals((await paused.settle())[0].outcome, "already_paused");

  const unscheduled = setup({});
  assertEquals((await unscheduled.settle())[0].outcome, "no_schedule");

  const replaced = setup();
  replaced.server.drop("workflow:nightly");
  replaced.server.put(workflow("nightly", SCHEDULED));
  assertEquals((await replaced.settle())[0].outcome, "replaced");

  for (const { server, record } of [paused, unscheduled, replaced]) {
    assertEquals(record.pendingPauses, []);
    assertEquals(server.writes, []);
  }
});

Deno.test("settlePendingPauses: keeps one it cannot see, or whose reads are refused", async () => {
  const cases: [string, string, (s: ReturnType<typeof setup>) => void][] = [
    ["not_listed", "", ({ server }) => server.drop("workflow:nightly")],
    ...["listWorkflows", "readSchedule nightly", "listSchedules"].map((
      refused,
    ): [string, string, (s: ReturnType<typeof setup>) => void] => [
      "refused",
      "unauthorized",
      ({ server }) =>
        server.fail = (call) => call === refused ? "refused" : undefined,
    ]),
    [
      "no_definition",
      "",
      ({ server }) =>
        server.readSchedule = () =>
          Promise.resolve({ ok: false, reason: "no_definition" }),
    ],
  ];
  for (const [reason, code, change] of cases) {
    const s = setup();
    change(s);
    assertEquals(await s.settle(), [{
      workflow: "nightly",
      outcome: "kept",
      reason: reason as "refused",
      code: code === "" ? null : code,
    }]);
    assertEquals(s.record.pendingPauses.length, 1);
    assertEquals(s.server.paused.size, 0);
  }
});

Deno.test("settlePendingPauses: a schedule that cannot be paused stops, and stays pending", async () => {
  for (const failure of ["refused", "lost_before", "lost_after"] as const) {
    const { server, record, settle } = setup();
    server.fail = (call) => call === "pause nightly" ? failure : undefined;
    await assertRejects(settle, UserError, "may be running");
    assertEquals(record.pendingPauses.length, 1);
  }
});

Deno.test("settlePendingPauses: a lost connection stops, and stays pending", async () => {
  for (const call of ["listWorkflows", "readSchedule nightly"]) {
    const { server, record, settle } = setup();
    server.fail = (c) => c === call ? "lost_before" : undefined;
    await assertRejects(settle, UserError, "lost");
    assertEquals(record.pendingPauses.length, 1);
  }
});

Deno.test("dropPauses: drops by name whatever the id, and none when one is not pending", () => {
  const { record } = setup();
  assertEquals(
    assertThrows(() => dropPauses(record, ["nightly", "other"]), UserError)
      .code,
    "pause_not_pending",
  );
  assertEquals(record.pendingPauses.length, 1);
  dropPauses(record, ["nightly"]);
  assertEquals(record.pendingPauses, []);
});
