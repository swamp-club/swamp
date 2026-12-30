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

import { assertEquals, assertThrows } from "@std/assert";
import { ActiveRun, type ActiveRunData } from "./active_run.ts";

Deno.test("ActiveRun.createModelMethodRun: creates with running status", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  assertEquals(run.id, "test-id");
  assertEquals(run.runKind, "model_method");
  assertEquals(run.modelType, "@test/model");
  assertEquals(run.methodName, "start");
  assertEquals(run.workflowName, null);
  assertEquals(run.pid, 1234);
  assertEquals(run.hostname, "test-host");
  assertEquals(run.status, "running");
});

Deno.test("ActiveRun.markCompleted: transitions from running to completed", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  run.markCompleted();
  assertEquals(run.status, "completed");
});

Deno.test("ActiveRun.markFailed: transitions from running to failed", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  run.markFailed();
  assertEquals(run.status, "failed");
});

Deno.test("ActiveRun.markCancelled: transitions from running to cancelled", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  run.markCancelled();
  assertEquals(run.status, "cancelled");
});

Deno.test("ActiveRun.markCompleted: throws from non-running status", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  run.markCompleted();
  assertThrows(
    () => run.markCompleted(),
    Error,
    "Cannot mark run as completed from status 'completed'",
  );
});

Deno.test("ActiveRun.markFailed: throws from non-running status", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  run.markFailed();
  assertThrows(
    () => run.markFailed(),
    Error,
    "Cannot mark run as failed from status 'failed'",
  );
});

Deno.test("ActiveRun.recordHeartbeat: updates heartbeat time", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  const before = run.heartbeatAt;
  const spinUntil = Date.now() + 2;
  while (Date.now() < spinUntil) { /* spin */ }
  run.recordHeartbeat();
  assertEquals(run.heartbeatAt.getTime() >= before.getTime(), true);
});

Deno.test("ActiveRun.recordHeartbeat: throws from non-running status", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  run.markCompleted();
  assertThrows(
    () => run.recordHeartbeat(),
    Error,
    "Cannot heartbeat a run in status 'completed'",
  );
});

Deno.test("ActiveRun.isStale: returns false when heartbeat is fresh", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  assertEquals(run.isStale(90_000), false);
});

Deno.test("ActiveRun.isStale: returns true when heartbeat exceeds TTL", () => {
  const run = ActiveRun.fromData({
    id: "test-id",
    runKind: "model_method",
    modelType: "@test/model",
    methodName: "start",
    workflowName: null,
    pid: 1234,
    hostname: "test-host",
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
    status: "running",
  });

  assertEquals(run.isStale(90_000), true);
});

Deno.test("ActiveRun.isStale: returns false for non-running status", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  run.markCompleted();
  assertEquals(run.isStale(0), false);
});

Deno.test("ActiveRun.toData: roundtrips through fromData", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  const data = run.toData();
  const restored = ActiveRun.fromData(data);

  assertEquals(restored.id, run.id);
  assertEquals(restored.runKind, run.runKind);
  assertEquals(restored.modelType, run.modelType);
  assertEquals(restored.definitionId, "def-1");
  assertEquals(restored.methodName, run.methodName);
  assertEquals(restored.pid, run.pid);
  assertEquals(restored.hostname, run.hostname);
  assertEquals(restored.status, run.status);
});

Deno.test("ActiveRun.createModelMethodRun: sets initiatedBy when provided", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
    initiatedBy: "user:paul",
  });

  assertEquals(run.initiatedBy, "user:paul");
  assertEquals(run.toData().initiatedBy, "user:paul");
});

Deno.test("ActiveRun.createModelMethodRun: initiatedBy defaults to null", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
  });

  assertEquals(run.initiatedBy, null);
});

Deno.test("ActiveRun.createWorkflowRun: sets initiatedBy when provided", () => {
  const run = ActiveRun.createWorkflowRun({
    id: "test-id",
    workflowName: "test-workflow",
    pid: 1234,
    hostname: "test-host",
    initiatedBy: "user:paul",
  });

  assertEquals(run.initiatedBy, "user:paul");
});

Deno.test("ActiveRun.fromData: initiatedBy absent defaults to null", () => {
  const run = ActiveRun.fromData({
    id: "test-id",
    runKind: "model_method",
    modelType: "@test/model",
    methodName: "start",
    workflowName: null,
    pid: 1234,
    hostname: "test-host",
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    status: "running",
  });

  assertEquals(run.initiatedBy, null);
});

Deno.test("ActiveRun.isStale: returns true for invalid heartbeatAt (NaN)", () => {
  const run = ActiveRun.fromData({
    id: "test-id",
    runKind: "model_method",
    modelType: "@test/model",
    methodName: "start",
    workflowName: null,
    pid: 1234,
    hostname: "test-host",
    startedAt: new Date().toISOString(),
    heartbeatAt: "not-a-date",
    status: "running",
  });

  assertEquals(run.isStale(90_000), true);
});

Deno.test("ActiveRun.isServeOwned: true when a serve instance owns the run", () => {
  const run = ActiveRun.createModelMethodRun({
    id: "test-id",
    modelType: "@test/model",
    definitionId: "def-1",
    methodName: "start",
    pid: 1234,
    hostname: "test-host",
    instanceId: "serve-instance",
  });

  assertEquals(run.isServeOwned, true);
});

Deno.test("ActiveRun.isServeOwned: false for a run with no serve instance", () => {
  const run = ActiveRun.createWorkflowRun({
    id: "test-id",
    workflowName: "test-workflow",
    pid: 1234,
    hostname: "test-host",
  });

  assertEquals(run.isServeOwned, false);
});

Deno.test("ActiveRun.fromData: definitionId absent defaults to null", () => {
  const now = new Date().toISOString();
  const run = ActiveRun.fromData({
    id: "legacy-row",
    runKind: "model_method",
    modelType: "@test/model",
    methodName: "start",
    workflowName: null,
    pid: 1234,
    hostname: "test-host",
    startedAt: now,
    heartbeatAt: now,
    status: "running",
  });

  assertEquals(run.definitionId, null);
});

Deno.test("ActiveRun.createWorkflowRun: carries no definitionId", () => {
  const run = ActiveRun.createWorkflowRun({
    id: "wf-run",
    workflowName: "deploy",
    pid: 1234,
    hostname: "test-host",
  });

  assertEquals(run.definitionId, null);
  assertEquals(run.toData().definitionId, null);
});

const PLACED_ROW = {
  id: "run-1",
  runKind: "workflow" as const,
  modelType: null,
  methodName: null,
  workflowName: "wf",
  pid: 1,
  hostname: "host-a",
  startedAt: new Date().toISOString(),
  heartbeatAt: new Date().toISOString(),
  status: "running" as const,
};

Deno.test("ActiveRun.placementFrom: a pid is only checkable from the row's own pid namespace", () => {
  const stamped = ActiveRun.fromData({
    ...PLACED_ROW,
    hostIdentity: "host-a#ns:1",
  });
  const from = (hostname: string, hostIdentity: string) =>
    stamped.placementFrom({ hostname, hostIdentity });

  assertEquals(from("host-a", "host-a#ns:1"), "here");
  assertEquals(from("host-a", "host-a#ns:2"), "other_namespace");
  assertEquals(from("host-b", "host-b#ns:1"), "other_host");
  // this process could not read its own namespace
  assertEquals(from("host-a", "host-a"), "other_namespace");
  assertEquals(stamped.toData().hostIdentity, undefined);
});

Deno.test("ActiveRun.placementFrom: a machine renamed under a running process keeps its rows", () => {
  const linux = ActiveRun.fromData({
    ...PLACED_ROW,
    hostIdentity: "old-name#ns:1",
  });
  const mac = ActiveRun.fromData({ ...PLACED_ROW, hostIdentity: "old-name" });

  assertEquals(
    linux.placementFrom({ hostname: "host-a", hostIdentity: "host-a#ns:1" }),
    "here",
  );
  assertEquals(
    mac.placementFrom({ hostname: "host-a", hostIdentity: "host-a" }),
    "here",
  );
});

Deno.test("ActiveRun.placementFrom: a row without a pid namespace is placed by hostname", () => {
  const legacy = ActiveRun.fromData(PLACED_ROW);

  assertEquals(
    legacy.placementFrom({ hostname: "host-a", hostIdentity: "host-a#ns:2" }),
    "here",
  );
  assertEquals(
    legacy.placementFrom({ hostname: "host-b", hostIdentity: "host-b" }),
    "other_host",
  );
});

Deno.test("ActiveRun.sharesOwnerWith: the same pid in another namespace is another owner", () => {
  const row = ActiveRun.fromData({
    ...PLACED_ROW,
    hostIdentity: "host-a#ns:1",
  });
  const twin = (over: Partial<ActiveRunData>) =>
    ActiveRun.fromData({ ...PLACED_ROW, hostIdentity: "host-a#ns:1", ...over });

  assertEquals(row.sharesOwnerWith(twin({ id: "run-2" })), true);
  assertEquals(
    row.sharesOwnerWith(twin({ hostIdentity: "host-a#ns:2" })),
    false,
  );
  // a missing namespace is unknown, never a match for a known one
  assertEquals(row.sharesOwnerWith(twin({ hostIdentity: null })), false);
  assertEquals(
    twin({ hostIdentity: null }).sharesOwnerWith(twin({ hostIdentity: null })),
    true,
  );
  assertEquals(row.sharesOwnerWith(twin({ pid: 2 })), false);
  assertEquals(row.sharesOwnerWith(twin({ hostname: "host-b" })), false);
});

Deno.test("ActiveRun.placementFrom: a machine renamed while the run goes on still finds its process", () => {
  const renamed = (startTime: string | null) =>
    ActiveRun.fromData({
      ...PLACED_ROW,
      hostname: "old-name",
      hostIdentity: "old-name",
      pid: 7,
      ownerStartTime: startTime,
    });
  const here = {
    hostname: "new-name",
    hostIdentity: "new-name",
    ranHere: (pid: number, startTime: string) => pid === 7 && startTime === "s",
  };

  assertEquals(renamed("s").placementFrom(here), "here");
  assertEquals(renamed("other").placementFrom(here), "other_host");
  assertEquals(renamed(null).placementFrom(here), "other_host");
});
