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

import { assertEquals, assertExists } from "@std/assert";
import { TelemetryEntry, type TelemetryEntryData } from "./telemetry_entry.ts";

Deno.test("TelemetryEntry.create creates entry with generated ID", () => {
  const entry = TelemetryEntry.create({
    invocation: {
      command: "model",
      subcommand: "create",
      args: ["<REDACTED>"],
      optionKeys: ["--repo-dir"],
      globalOptions: ["--json"],
    },
    result: {
      status: "success",
      exitCode: 0,
    },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });

  assertExists(entry.id);
  assertEquals(entry.invocation.command, "model");
  assertEquals(entry.invocation.subcommand, "create");
  assertEquals(entry.invocation.args, ["<REDACTED>"]);
  assertEquals(entry.invocation.optionKeys, ["--repo-dir"]);
  assertEquals(entry.invocation.globalOptions, ["--json"]);
  assertEquals(entry.result.status, "success");
  assertEquals(entry.result.exitCode, 0);
  assertEquals(entry.durationMs, 1000);
  assertEquals(entry.swampVersion, "1.0.0");
  assertEquals(entry.denoVersion, "2.1.0");
  assertEquals(entry.platform, "linux");
});

Deno.test("TelemetryEntry: commandPath round-trips and stays absent on legacy entries", () => {
  const invocation = {
    command: "model",
    subcommand: "type",
    args: ["describe", "command/shell"],
    optionKeys: [],
    globalOptions: [],
  };
  const common = {
    result: { status: "success" as const, exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const data = TelemetryEntry.create({
    ...common,
    invocation: { ...invocation, commandPath: ["model", "type", "describe"] },
  }).toData();
  assertEquals(data.invocation.commandPath, ["model", "type", "describe"]);
  assertEquals(
    TelemetryEntry.fromData(data).invocation.commandPath,
    ["model", "type", "describe"],
  );

  const legacy = TelemetryEntry.create({ ...common, invocation }).toData();
  assertEquals("commandPath" in legacy.invocation, false);
});

Deno.test("TelemetryEntry: commandSpelling round-trips last, stays absent when unset, and drops unknown values", () => {
  const invocation = {
    command: "model",
    subcommand: "method",
    args: ["run", "m", "x"],
    optionKeys: [],
    globalOptions: [],
    commandPath: ["model", "method", "run"],
  };
  const common = {
    result: { status: "success" as const, exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const data = TelemetryEntry.create({
    ...common,
    invocation: { ...invocation, commandSpelling: "behaviour" },
  }).toData();
  assertEquals(data.invocation.commandSpelling, "behaviour");
  assertEquals(Object.keys(data.invocation).at(-1), "commandSpelling");
  const decoded = TelemetryEntry.fromData(data);
  assertEquals(decoded.invocation.commandSpelling, "behaviour");
  assertEquals(decoded.toData(), data);

  const unset = TelemetryEntry.create({ ...common, invocation }).toData();
  assertEquals("commandSpelling" in unset.invocation, false);

  const unknown = TelemetryEntry.fromData({
    ...data,
    invocation: {
      ...data.invocation,
      commandSpelling: "behaviors",
    } as unknown as TelemetryEntryData["invocation"],
  });
  assertEquals("commandSpelling" in unknown.invocation, false);
  assertEquals("commandSpelling" in unknown.toData().invocation, false);
});

Deno.test("TelemetryEntry.create with explicit ID uses provided ID", () => {
  const entry = TelemetryEntry.create({
    id: "test-id-123",
    invocation: {
      command: "workflow",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: {
      status: "error",
      errorType: "Error",
      errorMessage: "Something went wrong",
      exitCode: 1,
    },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:00.500Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "darwin",
  });

  assertEquals(entry.id, "test-id-123");
  assertEquals(entry.result.status, "error");
  assertEquals(entry.result.errorType, "Error");
  assertEquals(entry.result.errorMessage, "Something went wrong");
  assertEquals(entry.durationMs, 500);
});

Deno.test("TelemetryEntry.toData serializes to data object", () => {
  const entry = TelemetryEntry.create({
    id: "test-id-456",
    invocation: {
      command: "model",
      subcommand: "run",
      args: ["<REDACTED>", "<REDACTED>"],
      optionKeys: ["--verbose"],
      globalOptions: ["--verbose"],
    },
    result: {
      status: "user_error",
      errorType: "UserError",
      errorMessage: "Invalid input",
      exitCode: 1,
    },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:02Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });

  const data = entry.toData();

  assertEquals(data.id, "test-id-456");
  assertEquals(data.invocation.command, "model");
  assertEquals(data.invocation.subcommand, "run");
  assertEquals(data.invocation.args, ["<REDACTED>", "<REDACTED>"]);
  assertEquals(data.result.status, "user_error");
  assertEquals(data.result.errorType, "UserError");
  assertEquals(data.durationMs, 2000);
  assertEquals(data.startedAt, "2026-02-05T10:00:00.000Z");
  assertEquals(data.completedAt, "2026-02-05T10:00:02.000Z");
});

Deno.test("TelemetryEntry.fromData reconstructs entry from data", () => {
  const data: TelemetryEntryData = {
    id: "test-id-789",
    invocation: {
      command: "data",
      subcommand: "gc",
      args: [],
      optionKeys: ["--dry-run"],
      globalOptions: [],
    },
    result: {
      status: "success",
      exitCode: 0,
    },
    startedAt: "2026-02-05T12:00:00.000Z",
    completedAt: "2026-02-05T12:00:01.500Z",
    durationMs: 1500,
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const entry = TelemetryEntry.fromData(data);

  assertEquals(entry.id, "test-id-789");
  assertEquals(entry.invocation.command, "data");
  assertEquals(entry.invocation.subcommand, "gc");
  assertEquals(entry.result.status, "success");
  assertEquals(entry.durationMs, 1500);
  assertEquals(entry.startedAt.toISOString(), "2026-02-05T12:00:00.000Z");
  assertEquals(entry.completedAt.toISOString(), "2026-02-05T12:00:01.500Z");
  assertEquals(entry.invocationContext, undefined);
});

Deno.test("TelemetryEntry.create accepts invocationContext", () => {
  const entry = TelemetryEntry.create({
    invocation: {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    invocationContext: {
      configuredAiTools: ["claude", "cursor"],
      detectedAiTool: "claude",
      agentSessionDetected: true,
      isInteractive: false,
      externalDatastoreConfigured: false,
      externalVaultConfigured: false,
    },
  });

  assertEquals(entry.invocationContext?.configuredAiTools, [
    "claude",
    "cursor",
  ]);
  assertEquals(entry.invocationContext?.detectedAiTool, "claude");
  assertEquals(entry.invocationContext?.agentSessionDetected, true);
  assertEquals(entry.invocationContext?.isInteractive, false);
});

Deno.test("TelemetryEntry round-trips invocationContext through toData/fromData", () => {
  const entry = TelemetryEntry.create({
    id: "ctx-rt-1",
    invocation: {
      command: "workflow",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    invocationContext: {
      configuredAiTools: [],
      agentSessionDetected: true,
      isInteractive: false,
      externalDatastoreConfigured: true,
      externalVaultConfigured: false,
    },
  });

  const data = entry.toData();
  assertEquals(data.invocationContext?.configuredAiTools, []);
  assertEquals(data.invocationContext?.agentSessionDetected, true);

  const restored = TelemetryEntry.fromData(data);
  assertEquals(restored.invocationContext?.configuredAiTools, []);
  assertEquals(restored.invocationContext?.detectedAiTool, undefined);
  assertEquals(restored.invocationContext?.agentSessionDetected, true);
  assertEquals(restored.invocationContext?.isInteractive, false);
});

Deno.test("TelemetryEntry.fromData decodes legacy entries without invocationContext", () => {
  const legacyData: TelemetryEntryData = {
    id: "legacy-1",
    invocation: {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: "2026-02-05T12:00:00.000Z",
    completedAt: "2026-02-05T12:00:01.000Z",
    durationMs: 1000,
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const entry = TelemetryEntry.fromData(legacyData);
  assertEquals(entry.invocationContext, undefined);
  assertEquals("invocationContext" in entry.toData(), false);
});

Deno.test("TelemetryEntry.create accepts parentInvocationId and workflowContext", () => {
  const entry = TelemetryEntry.create({
    invocation: {
      command: "model",
      subcommand: "method",
      args: ["run", "<REDACTED>", "validate"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:00.250Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    parentInvocationId: "parent-abc",
    workflowContext: {
      workflowName: "deploy",
      runId: "run-123",
      jobName: "build",
      stepName: "validate-config",
      modelType: "@swamp/shell",
    },
  });

  assertEquals(entry.parentInvocationId, "parent-abc");
  assertEquals(entry.workflowContext?.workflowName, "deploy");
  assertEquals(entry.workflowContext?.runId, "run-123");
  assertEquals(entry.workflowContext?.jobName, "build");
  assertEquals(entry.workflowContext?.stepName, "validate-config");
  assertEquals(entry.workflowContext?.modelType, "@swamp/shell");
});

Deno.test("TelemetryEntry round-trips parentInvocationId and workflowContext through toData/fromData", () => {
  const entry = TelemetryEntry.create({
    id: "child-1",
    invocation: {
      command: "model",
      subcommand: "method",
      args: ["run", "<REDACTED>", "transform"],
      optionKeys: [],
      globalOptions: [],
    },
    result: {
      status: "error",
      errorType: "Error",
      errorMessage: "boom",
      exitCode: 1,
    },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:00.250Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    parentInvocationId: "parent-xyz",
    workflowContext: {
      workflowName: "etl",
      runId: "run-9",
      jobName: "extract",
      stepName: "pull-rows",
    },
  });

  const data = entry.toData();
  assertEquals(data.parentInvocationId, "parent-xyz");
  assertEquals(data.workflowContext?.workflowName, "etl");
  assertEquals(data.workflowContext?.runId, "run-9");
  assertEquals(data.workflowContext?.modelType, undefined);
  assertEquals("modelType" in (data.workflowContext ?? {}), false);

  const restored = TelemetryEntry.fromData(data);
  assertEquals(restored.parentInvocationId, "parent-xyz");
  assertEquals(restored.workflowContext?.workflowName, "etl");
  assertEquals(restored.workflowContext?.modelType, undefined);
});

Deno.test("TelemetryEntry.fromData decodes legacy entries without parentInvocationId or workflowContext", () => {
  const legacyData: TelemetryEntryData = {
    id: "legacy-2",
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: ["<REDACTED>"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: "2026-02-05T12:00:00.000Z",
    completedAt: "2026-02-05T12:00:05.000Z",
    durationMs: 5000,
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const entry = TelemetryEntry.fromData(legacyData);
  assertEquals(entry.parentInvocationId, undefined);
  assertEquals(entry.workflowContext, undefined);
  const roundTripped = entry.toData();
  assertEquals("parentInvocationId" in roundTripped, false);
  assertEquals("workflowContext" in roundTripped, false);
});

Deno.test("TelemetryEntry round-trips triggerSource through toData/fromData", () => {
  const entry = TelemetryEntry.create({
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: ["<REDACTED>"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2026-02-05T12:00:00.000Z"),
    completedAt: new Date("2026-02-05T12:00:05.000Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    triggerSource: "schedule",
  });

  assertEquals(entry.triggerSource, "schedule");
  const data = entry.toData();
  assertEquals(data.triggerSource, "schedule");
  assertEquals(TelemetryEntry.fromData(data).triggerSource, "schedule");
});

Deno.test("TelemetryEntry omits triggerSource for interactive invocations", () => {
  // the CLI never sets a trigger source, so its events must stay byte-identical
  const entry = TelemetryEntry.create({
    invocation: {
      command: "model",
      subcommand: "create",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2026-02-05T12:00:00.000Z"),
    completedAt: new Date("2026-02-05T12:00:01.000Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });

  assertEquals(entry.triggerSource, undefined);
  assertEquals("triggerSource" in entry.toData(), false);
});

Deno.test("TelemetryEntry.fromData decodes legacy entries without triggerSource", () => {
  const legacyData: TelemetryEntryData = {
    id: "legacy-3",
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: ["<REDACTED>"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: "2026-02-05T12:00:00.000Z",
    completedAt: "2026-02-05T12:00:05.000Z",
    durationMs: 5000,
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const entry = TelemetryEntry.fromData(legacyData);
  assertEquals(entry.triggerSource, undefined);
  assertEquals("triggerSource" in entry.toData(), false);
});

Deno.test("TelemetryEntry.fromData drops an unrecognised triggerSource", () => {
  // A spool file can be hand-edited or written by a newer version; an unknown
  // value must not reach the wire as though it were a known one.
  const data = {
    id: "unknown-source",
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: "2026-02-05T12:00:00.000Z",
    completedAt: "2026-02-05T12:00:05.000Z",
    durationMs: 5000,
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    triggerSource: "telepathy",
  } as unknown as TelemetryEntryData;

  assertEquals(TelemetryEntry.fromData(data).triggerSource, undefined);
});

Deno.test("TelemetryEntry round-trips initiatedBy through toData/fromData", () => {
  const entry = TelemetryEntry.create({
    invocation: {
      command: "model",
      subcommand: "method run",
      args: ["<REDACTED>", "<REDACTED>"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2026-02-05T12:00:00.000Z"),
    completedAt: new Date("2026-02-05T12:00:05.000Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    triggerSource: "api",
    initiatedBy: "user:abc-123",
  });

  assertEquals(entry.initiatedBy, "user:abc-123");
  const data = entry.toData();
  assertEquals(data.initiatedBy, "user:abc-123");
  assertEquals(TelemetryEntry.fromData(data).initiatedBy, "user:abc-123");
});

Deno.test("TelemetryEntry omits initiatedBy for CLI invocations", () => {
  const entry = TelemetryEntry.create({
    invocation: {
      command: "model",
      subcommand: "create",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2026-02-05T12:00:00.000Z"),
    completedAt: new Date("2026-02-05T12:00:01.000Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });

  assertEquals(entry.initiatedBy, undefined);
  assertEquals("initiatedBy" in entry.toData(), false);
});

Deno.test("TelemetryEntry: endpoint round-trips and stays absent on legacy entries", () => {
  const props = {
    invocation: {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success" as const, exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const stamped = TelemetryEntry.create({
    ...props,
    endpoint: "https://collector.example",
  });
  const restored = TelemetryEntry.fromData(stamped.toData());
  assertEquals(restored.endpoint, "https://collector.example");

  const legacy = TelemetryEntry.create(props);
  assertEquals("endpoint" in legacy.toData(), false);
  assertEquals(TelemetryEntry.fromData(legacy.toData()).endpoint, undefined);
});

Deno.test("TelemetryEntry.isFlushableTo: only its own endpoint, or any when unstamped", () => {
  const base = {
    invocation: {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success" as const, exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };
  const stamped = TelemetryEntry.create({
    ...base,
    endpoint: "https://a.example",
  });
  assertEquals(stamped.isFlushableTo("https://a.example"), true);
  assertEquals(stamped.isFlushableTo("https://b.example"), false);

  const legacy = TelemetryEntry.create(base);
  assertEquals(legacy.isFlushableTo("https://b.example"), true);
});

Deno.test("TelemetryEntry: repoId and distinctId round-trip and stay absent on legacy entries", () => {
  const props = {
    invocation: {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success" as const, exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const stamped = TelemetryEntry.create({
    ...props,
    repoId: "repo-b",
    distinctId: "user-1",
  });
  const restored = TelemetryEntry.fromData(stamped.toData());
  assertEquals(restored.repoId, "repo-b");
  assertEquals(restored.distinctId, "user-1");

  const legacy = TelemetryEntry.create(props);
  assertEquals("repoId" in legacy.toData(), false);
  assertEquals("distinctId" in legacy.toData(), false);
  const decoded = TelemetryEntry.fromData(legacy.toData());
  assertEquals(decoded.repoId, undefined);
  assertEquals(decoded.distinctId, undefined);
});

Deno.test("TelemetryEntry: serve fields round-trip, stay absent when unset, and drop malformed values", () => {
  const base = {
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success" as const, exitCode: 0 },
    startedAt: new Date("2026-11-12T00:00:00.000Z"),
    completedAt: new Date("2026-11-12T00:00:01.000Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.0.0",
    platform: "linux",
  };

  const full = TelemetryEntry.create({
    ...base,
    client: "integration",
    integrationId: "acme-slack",
    serveCollectives: ["acme", "beta"],
    cancelledCount: 3,
  }).toData();
  assertEquals(full.client, "integration");
  assertEquals(full.integrationId, "acme-slack");
  assertEquals(full.serveCollectives, ["acme", "beta"]);
  assertEquals(full.cancelledCount, 3);
  assertEquals(TelemetryEntry.fromData(full).toData(), full);

  const bare = TelemetryEntry.create(base).toData();
  for (
    const key of [
      "client",
      "integrationId",
      "serveCollectives",
      "cancelledCount",
    ]
  ) {
    assertEquals(key in bare, false);
  }

  const malformed = TelemetryEntry.fromData({
    ...bare,
    client: 7,
    serveCollectives: [],
    cancelledCount: -1,
  } as unknown as TelemetryEntryData).toData();
  assertEquals("client" in malformed, false);
  assertEquals("serveCollectives" in malformed, false);
  assertEquals("cancelledCount" in malformed, false);
});

Deno.test("TelemetryEntry: modelType round-trips and stays absent on older entries", () => {
  const common = {
    invocation: {
      command: "model",
      subcommand: "method",
      args: ["run", "importer", "import"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success" as const, exitCode: 0 },
    startedAt: new Date("2026-02-05T10:00:00Z"),
    completedAt: new Date("2026-02-05T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  };

  const data = TelemetryEntry.create({
    ...common,
    modelType: "@swamp/agent-sessions",
  }).toData();
  assertEquals(data.modelType, "@swamp/agent-sessions");
  assertEquals(
    TelemetryEntry.fromData(data).modelType,
    "@swamp/agent-sessions",
  );

  const older = TelemetryEntry.create(common).toData();
  assertEquals("modelType" in older, false);
  assertEquals(TelemetryEntry.fromData(older).modelType, undefined);
});
