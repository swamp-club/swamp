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
import { TelemetryService } from "./telemetry_service.ts";
import type {
  TelemetryFlushRecordRepository,
  TelemetryRepository,
} from "./repositories.ts";
import type { TelemetryFlushRecord } from "./telemetry_flush_record.ts";
import type {
  TelemetryFlushResult,
  TelemetrySender,
} from "./telemetry_sender.ts";
import { TelemetryEntry, type TelemetryEntryData } from "./telemetry_entry.ts";

class MockTelemetryRepository implements TelemetryRepository {
  savedEntries: TelemetryEntry[] = [];
  mockEntries: TelemetryEntry[] = [];
  mockUnflushedEntries: TelemetryEntry[] = [];
  flushedEntries: TelemetryEntry[] = [];
  quarantinedEntries: TelemetryEntry[] = [];
  deletedBefore: Date | null = null;
  deleteAllBefore: Date | null = null;
  deletedQuarantinedBefore: Date | null = null;
  markFlushedFails = false;

  save(entry: TelemetryEntry): Promise<void> {
    this.savedEntries.push(entry);
    return Promise.resolve();
  }

  findByDate(_date: Date): Promise<TelemetryEntry[]> {
    return Promise.resolve(this.mockEntries);
  }

  findByDateRange(
    _startDate: Date,
    _endDate: Date,
  ): Promise<TelemetryEntry[]> {
    return Promise.resolve(this.mockEntries);
  }

  deleteOlderThan(date: Date): Promise<number> {
    this.deletedBefore = date;
    return Promise.resolve(5);
  }

  deleteAllOlderThan(date: Date): Promise<number> {
    this.deleteAllBefore = date;
    return Promise.resolve(3);
  }

  findUnflushedEndpoint: string | undefined = undefined;

  findUnflushed(_limit: number, endpoint?: string): Promise<TelemetryEntry[]> {
    this.findUnflushedEndpoint = endpoint;
    return Promise.resolve(this.mockUnflushedEntries);
  }

  markFlushed(entry: TelemetryEntry, _keepFlushed?: boolean): Promise<boolean> {
    if (this.markFlushedFails) return Promise.resolve(false);
    this.flushedEntries.push(entry);
    return Promise.resolve(true);
  }

  quarantine(entry: TelemetryEntry): Promise<void> {
    this.quarantinedEntries.push(entry);
    return Promise.resolve();
  }

  deleteQuarantinedOlderThan(date: Date): Promise<number> {
    this.deletedQuarantinedBefore = date;
    return Promise.resolve(2);
  }
}

class MockTelemetrySender implements TelemetrySender {
  sentBatches: Array<{
    entries: TelemetryEntry[];
    distinctId: string;
    repoId?: string;
    authToken?: string;
  }> = [];
  result: TelemetryFlushResult = { ok: true };

  sendBatch(
    entries: TelemetryEntry[],
    distinctId: string,
    repoId?: string,
    authToken?: string,
    _signal?: AbortSignal,
  ): Promise<TelemetryFlushResult> {
    this.sentBatches.push({ entries, distinctId, repoId, authToken });
    return Promise.resolve(this.result);
  }
}

Deno.test("TelemetryService.recordSuccess saves successful invocation", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const startTime = new Date();
  await service.recordSuccess(
    {
      command: "model",
      subcommand: "create",
      args: ["<REDACTED>"],
      optionKeys: ["--repo-dir"],
      globalOptions: ["--json"],
    },
    startTime,
  );

  assertEquals(repo.savedEntries.length, 1);
  const saved = repo.savedEntries[0];
  assertEquals(saved.invocation.command, "model");
  assertEquals(saved.invocation.subcommand, "create");
  assertEquals(saved.result.status, "success");
  assertEquals(saved.result.exitCode, 0);
  assertEquals(saved.swampVersion, "1.0.0");
});

Deno.test("TelemetryService.recordError saves error invocation", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const startTime = new Date();
  const error = new Error("Something went wrong");
  await service.recordError(
    {
      command: "workflow",
      subcommand: "run",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    startTime,
    error,
  );

  assertEquals(repo.savedEntries.length, 1);
  const saved = repo.savedEntries[0];
  assertEquals(saved.invocation.command, "workflow");
  assertEquals(saved.result.status, "error");
  assertEquals(saved.result.errorType, "Error");
  assertEquals(saved.result.errorMessage, "Something went wrong");
  assertEquals(saved.result.exitCode, 1);
});

Deno.test("TelemetryService.getStats calculates statistics correctly", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const now = new Date();
  const entries: TelemetryEntryData[] = [
    {
      id: "1",
      invocation: {
        command: "model",
        subcommand: "create",
        args: [],
        optionKeys: ["--repo-dir"],
        globalOptions: ["--json"],
      },
      result: { status: "success", exitCode: 0 },
      startedAt: now.toISOString(),
      completedAt: now.toISOString(),
      durationMs: 100,
      swampVersion: "1.0.0",
      denoVersion: "2.1.0",
      platform: "linux",
    },
    {
      id: "2",
      invocation: {
        command: "model",
        subcommand: "create",
        args: [],
        optionKeys: [],
        globalOptions: [],
      },
      result: { status: "success", exitCode: 0 },
      startedAt: now.toISOString(),
      completedAt: now.toISOString(),
      durationMs: 200,
      swampVersion: "1.0.0",
      denoVersion: "2.1.0",
      platform: "linux",
    },
    {
      id: "3",
      invocation: {
        command: "workflow",
        subcommand: "run",
        args: [],
        optionKeys: [],
        globalOptions: [],
      },
      result: {
        status: "error",
        errorType: "Error",
        errorMessage: "Failed",
        exitCode: 1,
      },
      startedAt: now.toISOString(),
      completedAt: now.toISOString(),
      durationMs: 50,
      swampVersion: "1.0.0",
      denoVersion: "2.1.0",
      platform: "darwin",
    },
  ];

  repo.mockEntries = entries.map((e) => TelemetryEntry.fromData(e));

  const stats = await service.getStats(2);

  assertEquals(stats.totalInvocations, 3);
  assertEquals(stats.successCount, 2);
  assertEquals(stats.errorCount, 1);
  assertEquals(stats.userErrorCount, 0);
  assertEquals(Math.round(stats.successRate), 67);
  assertEquals(Math.round(stats.errorRate), 33);
  assertEquals(stats.commandFrequency["model create"], 2);
  assertEquals(stats.commandFrequency["workflow run"], 1);
  assertEquals(stats.optionFrequency["--repo-dir"], 1);
  assertEquals(stats.optionFrequency["--json"], 1);
  assertEquals(stats.averageDurationByCommand["model create"], 150);
  assertEquals(stats.averageDurationByCommand["workflow run"], 50);
  assertEquals(stats.platformDistribution["linux"], 2);
  assertEquals(stats.platformDistribution["darwin"], 1);
  assertEquals(stats.daysAnalyzed, 2);
});

Deno.test("TelemetryService.getStats returns empty stats for no entries", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  repo.mockEntries = [];

  const stats = await service.getStats(2);

  assertEquals(stats.totalInvocations, 0);
  assertEquals(stats.successCount, 0);
  assertEquals(stats.errorCount, 0);
  assertEquals(stats.successRate, 0);
  assertEquals(stats.errorRate, 0);
  assertEquals(Object.keys(stats.commandFrequency).length, 0);
});

function createFlushTestEntry(id: string, date: Date): TelemetryEntry {
  return TelemetryEntry.create({
    id,
    invocation: {
      command: "model",
      subcommand: "create",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: date,
    completedAt: new Date(date.getTime() + 100),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });
}

Deno.test("TelemetryService.flushTelemetry sends unflushed entries and marks them flushed", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  const entry1 = createFlushTestEntry(
    "uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );
  const entry2 = createFlushTestEntry(
    "uuid-2",
    new Date("2024-03-10T11:00:00Z"),
  );
  repo.mockUnflushedEntries = [entry1, entry2];

  const result = await service.flushTelemetry({
    sender,
    distinctId: "repo-uuid",
  });

  assertEquals(result.result.ok, true);
  assertEquals(sender.sentBatches.length, 1);
  assertEquals(sender.sentBatches[0].entries.length, 2);
  assertEquals(sender.sentBatches[0].distinctId, "repo-uuid");
  assertEquals(repo.flushedEntries.length, 2);
});

Deno.test("TelemetryService.flushTelemetry propagates failure reason from sender", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  sender.result = { ok: false, reason: "HTTP 401" };
  const service = new TelemetryService(repo, "1.0.0");

  const entry = createFlushTestEntry(
    "uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );
  repo.mockUnflushedEntries = [entry];

  const result = await service.flushTelemetry({
    sender,
    distinctId: "repo-uuid",
  });

  assertEquals(result.result.ok, false);
  assertEquals(result.result.reason, "HTTP 401");
  assertEquals(sender.sentBatches.length, 1);
  assertEquals(repo.flushedEntries.length, 0);
});

Deno.test("TelemetryService.flushTelemetry returns ok when no unflushed entries", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  repo.mockUnflushedEntries = [];

  const result = await service.flushTelemetry({
    sender,
    distinctId: "repo-uuid",
  });

  assertEquals(result.result.ok, true);
  assertEquals(sender.sentBatches.length, 0);
  assertEquals(repo.flushedEntries.length, 0);
});

Deno.test("TelemetryService.flushTelemetry passes repoId to sender", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  const entry = createFlushTestEntry(
    "uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );
  repo.mockUnflushedEntries = [entry];

  await service.flushTelemetry({
    sender,
    distinctId: "user-uuid",
    repoId: "repo-uuid-456",
  });

  assertEquals(sender.sentBatches.length, 1);
  assertEquals(sender.sentBatches[0].distinctId, "user-uuid");
  assertEquals(sender.sentBatches[0].repoId, "repo-uuid-456");
});

Deno.test("TelemetryService.flushTelemetry passes authToken to sender", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  const entry = createFlushTestEntry(
    "uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );
  repo.mockUnflushedEntries = [entry];

  await service.flushTelemetry({
    sender,
    distinctId: "user-uuid",
    repoId: "repo-uuid-456",
    authToken: "test-api-key-123",
  });

  assertEquals(sender.sentBatches.length, 1);
  assertEquals(sender.sentBatches[0].authToken, "test-api-key-123");
});

Deno.test("TelemetryService.flushTelemetry passes undefined authToken when not provided", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  const entry = createFlushTestEntry(
    "uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );
  repo.mockUnflushedEntries = [entry];

  await service.flushTelemetry({
    sender,
    distinctId: "user-uuid",
  });

  assertEquals(sender.sentBatches.length, 1);
  assertEquals(sender.sentBatches[0].authToken, undefined);
});

Deno.test("TelemetryService.recordSuccess stamps invocationContext on entries", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0", {
    configuredAiTools: ["claude", "cursor"],
    detectedAiTool: "claude",
    agentSessionDetected: true,
    isInteractive: false,
    externalDatastoreConfigured: false,
    externalVaultConfigured: false,
  });

  await service.recordSuccess(
    {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
  );

  const ctx = repo.savedEntries[0].invocationContext;
  assertEquals(ctx?.configuredAiTools, ["claude", "cursor"]);
  assertEquals(ctx?.detectedAiTool, "claude");
  assertEquals(ctx?.agentSessionDetected, true);
  assertEquals(ctx?.isInteractive, false);
});

Deno.test("TelemetryService.recordError stamps invocationContext on entries", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0", {
    configuredAiTools: [],
    agentSessionDetected: true,
    isInteractive: false,
    externalDatastoreConfigured: false,
    externalVaultConfigured: false,
  });

  await service.recordError(
    {
      command: "workflow",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
    new Error("boom"),
  );

  const ctx = repo.savedEntries[0].invocationContext;
  assertEquals(ctx?.configuredAiTools, []);
  assertEquals(ctx?.detectedAiTool, undefined);
  assertEquals(ctx?.agentSessionDetected, true);
  assertEquals(ctx?.isInteractive, false);
});

Deno.test("TelemetryService without invocationContext writes entries without the field", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  await service.recordSuccess(
    {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
  );

  assertEquals(repo.savedEntries[0].invocationContext, undefined);
});

Deno.test("TelemetryService.recordChildInvocation writes a success child entry", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const startedAt = new Date("2026-02-05T10:00:00Z");
  const completedAt = new Date("2026-02-05T10:00:00.500Z");

  await service.recordChildInvocation(
    {
      command: "model",
      subcommand: "method",
      args: ["run", "<REDACTED>", "validate"],
      optionKeys: [],
      globalOptions: [],
    },
    startedAt,
    completedAt,
    null,
    "parent-id-1",
    {
      workflowName: "deploy",
      runId: "run-1",
      jobName: "build",
      stepName: "step-a",
      modelType: "@swamp/shell",
    },
  );

  assertEquals(repo.savedEntries.length, 1);
  const saved = repo.savedEntries[0];
  assertEquals(saved.result.status, "success");
  assertEquals(saved.parentInvocationId, "parent-id-1");
  assertEquals(saved.workflowContext?.workflowName, "deploy");
  assertEquals(saved.workflowContext?.modelType, "@swamp/shell");
  assertEquals(saved.modelType, "@swamp/shell");
  assertEquals(saved.durationMs, 500);
});

Deno.test("TelemetryService.recordChildInvocation classifies UserError as user_error", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const { UserError } = await import("../errors.ts");

  await service.recordChildInvocation(
    {
      command: "model",
      subcommand: "method",
      args: ["run", "<REDACTED>", "transform"],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
    new Date(),
    new UserError("vary key missing"),
    "parent-id-2",
    {
      workflowName: "etl",
      runId: "run-2",
      jobName: "extract",
      stepName: "pull",
    },
  );

  assertEquals(repo.savedEntries[0].result.status, "user_error");
  assertEquals(repo.savedEntries[0].result.errorType, "UserError");
  assertEquals(repo.savedEntries[0].result.errorMessage, "vary key missing");
});

Deno.test("TelemetryService.recordChildInvocation supports zero-duration entries (pre-method-executing failure)", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const sameInstant = new Date("2026-02-05T10:00:00Z");

  await service.recordChildInvocation(
    {
      command: "model",
      subcommand: "method",
      args: ["run", "<REDACTED>", "enrich"],
      optionKeys: [],
      globalOptions: [],
    },
    sameInstant,
    sameInstant,
    new Error("model 'missing' not found"),
    "parent-id-3",
    {
      workflowName: "etl",
      runId: "run-3",
      jobName: "lookup",
      stepName: "fetch",
    },
  );

  assertEquals(repo.savedEntries[0].durationMs, 0);
  assertEquals(repo.savedEntries[0].result.status, "error");
  assertEquals(repo.savedEntries[0].workflowContext?.modelType, undefined);
});

Deno.test("TelemetryService stamps triggerSource on every record path", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(
    repo,
    "1.0.0",
    undefined,
    undefined,
    "schedule",
  );
  const invocation = {
    command: "workflow",
    subcommand: "run",
    args: [],
    optionKeys: [],
    globalOptions: [],
  };

  await service.recordSuccess(invocation, new Date());
  await service.recordError(invocation, new Date(), new Error("boom"));
  await service.recordChildInvocation(
    invocation,
    new Date(),
    new Date(),
    null,
    "parent-id",
    { workflowName: "etl", runId: "r", jobName: "j", stepName: "s" },
  );

  assertEquals(repo.savedEntries.length, 3);
  for (const entry of repo.savedEntries) {
    assertEquals(entry.triggerSource, "schedule");
  }
});

Deno.test("TelemetryService omits triggerSource when none is configured", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  await service.recordSuccess(
    {
      command: "model",
      subcommand: "create",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
  );

  assertEquals(repo.savedEntries[0].triggerSource, undefined);
});

Deno.test("TelemetryService.forkForRun returns a distinct identity over the same repository", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const fork = service.forkForRun("webhook");

  // A daemon's unit of invocation is a run, not a process, so each run needs
  // its own id to parent its children to.
  assertEquals(fork.invocationId === service.invocationId, false);

  await fork.recordSuccess(
    {
      command: "workflow",
      subcommand: "run",
      args: ["<REDACTED>"],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
  );

  assertEquals(repo.savedEntries.length, 1);
  assertEquals(repo.savedEntries[0].id, fork.invocationId);
  assertEquals(repo.savedEntries[0].triggerSource, "webhook");
});

Deno.test("TelemetryService.forkForRun stamps initiatedBy on entries", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const fork = service.forkForRun("api", "user:abc-123");

  await fork.recordSuccess(
    {
      command: "model",
      subcommand: "method run",
      args: ["<REDACTED>", "<REDACTED>"],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
  );

  assertEquals(repo.savedEntries.length, 1);
  assertEquals(repo.savedEntries[0].initiatedBy, "user:abc-123");
});

Deno.test("TelemetryService.forkForRun omits initiatedBy when not provided", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  const fork = service.forkForRun("schedule");

  await fork.recordSuccess(
    {
      command: "workflow",
      subcommand: "run",
      args: ["<REDACTED>"],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
  );

  assertEquals(repo.savedEntries.length, 1);
  assertEquals(repo.savedEntries[0].initiatedBy, undefined);
});

Deno.test("TelemetryService.pruneFlushedTelemetry never deletes unflushed entries", async () => {
  // cleanupOldTelemetry also applies the hard cap, which deletes unflushed
  // entries: destructive for a daemon that cannot reach the endpoint. This test
  // fails if the daemon is routed through it.
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  await service.pruneFlushedTelemetry();

  assertExists(repo.deletedBefore);
  assertExists(repo.deletedQuarantinedBefore);
  assertEquals(repo.deleteAllBefore, null);
});

Deno.test("TelemetryService.cleanupOldTelemetry still applies the hard cap", async () => {
  // The CLI path is unchanged: a short-lived process may still drop entries
  // it has been unable to deliver for a week.
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");

  await service.cleanupOldTelemetry();

  assertExists(repo.deletedBefore);
  assertExists(repo.deleteAllBefore);
});

Deno.test("TelemetryService.flushTelemetry serializes concurrent flushes", async () => {
  // serve's flush loop and the CLI teardown flush share this service;
  // unserialized, both read the batch before either marks it and send every
  // entry twice, so the guard lives on the service
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  const entry = TelemetryEntry.create({
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date(),
    completedAt: new Date(),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });
  repo.mockUnflushedEntries = [entry];

  // findUnflushed reflects what markFlushed has removed, so a serialized
  // second flush observes an empty spool.
  const originalMarkFlushed = repo.markFlushed.bind(repo);
  repo.markFlushed = (e: TelemetryEntry, keep?: boolean) => {
    repo.mockUnflushedEntries = repo.mockUnflushedEntries.filter(
      (candidate) => candidate.id !== e.id,
    );
    return originalMarkFlushed(e, keep);
  };

  const config = { sender, distinctId: "user-1" };
  const [first, second] = await Promise.all([
    service.flushTelemetry(config),
    service.flushTelemetry(config),
  ]);

  assertEquals(sender.sentBatches.length, 1);
  assertEquals(first.sentCount, 1);
  assertEquals(second.sentCount, 0);
});

Deno.test("TelemetryService.flushTelemetry reports entries it could not mark", async () => {
  // markFlushed failing leaves the entry on disk, so findUnflushed returns it
  // again. A caller that flushes on a timer must know, or it re-sends the
  // same invocation once per tick forever.
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  const entry = TelemetryEntry.create({
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date(),
    completedAt: new Date(),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });
  repo.mockUnflushedEntries = [entry];
  repo.markFlushedFails = true;

  const outcome = await service.flushTelemetry({
    sender,
    distinctId: "user-1",
  });

  assertEquals(outcome.result.ok, true);
  assertEquals(outcome.unmarkedIds, [entry.id]);
});

Deno.test("TelemetryService.flushTelemetry skips ids the caller already delivered", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(repo, "1.0.0");

  const entry = TelemetryEntry.create({
    invocation: {
      command: "workflow",
      subcommand: "run",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date(),
    completedAt: new Date(),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });
  repo.mockUnflushedEntries = [entry];

  const outcome = await service.flushTelemetry({
    sender,
    distinctId: "user-1",
    skipIds: new Set([entry.id]),
  });

  assertEquals(sender.sentBatches.length, 0);
  assertEquals(outcome.sentCount, 0);
});

const ENDPOINT_TEST_INVOCATION = {
  command: "model",
  subcommand: "create",
  args: ["<REDACTED>"],
  optionKeys: [],
  globalOptions: [],
};

Deno.test("TelemetryService stamps its endpoint on every record path", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(
    repo,
    "1.0.0",
    undefined,
    undefined,
    undefined,
    undefined,
    "https://collector.example",
  );
  const now = new Date();

  await service.recordSuccess(ENDPOINT_TEST_INVOCATION, now);
  await service.recordError(ENDPOINT_TEST_INVOCATION, now, new Error("boom"));
  await service.recordChildInvocation(
    ENDPOINT_TEST_INVOCATION,
    now,
    now,
    null,
    service.invocationId,
    { workflowName: "wf", runId: "run", jobName: "job", stepName: "step" },
  );
  await service.forkForRun("webhook").recordSuccess(
    ENDPOINT_TEST_INVOCATION,
    now,
  );

  assertEquals(repo.savedEntries.length, 4);
  for (const entry of repo.savedEntries) {
    assertEquals(entry.endpoint, "https://collector.example");
  }
});

Deno.test("TelemetryService.flushTelemetry asks the repository only for entries for its endpoint", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(
    repo,
    "1.0.0",
    undefined,
    undefined,
    undefined,
    undefined,
    "https://collector.example",
  );

  await service.flushTelemetry({ sender, distinctId: "user" });
  assertEquals(repo.findUnflushedEndpoint, "https://collector.example");

  await service.findUnflushedForIsolation(5);
  assertEquals(repo.findUnflushedEndpoint, "https://collector.example");
});

Deno.test("TelemetryService.flushEntry never sends an entry recorded for another endpoint", async () => {
  const repo = new MockTelemetryRepository();
  const sender = new MockTelemetrySender();
  const service = new TelemetryService(
    repo,
    "1.0.0",
    undefined,
    undefined,
    undefined,
    undefined,
    "https://public.example",
  );
  const now = new Date();
  const foreign = TelemetryEntry.create({
    invocation: ENDPOINT_TEST_INVOCATION,
    result: { status: "success", exitCode: 0 },
    startedAt: now,
    completedAt: now,
    swampVersion: "1.0.0",
    denoVersion: "2.0.0",
    platform: "linux",
    endpoint: "https://private.example",
  });

  const outcome = await service.flushEntry({
    entry: foreign,
    sender,
    distinctId: "user",
  });

  assertEquals(outcome.sentCount, 0);
  assertEquals(sender.sentBatches.length, 0);
  assertEquals(repo.flushedEntries.length, 0);
});

Deno.test("TelemetryService.setAuthMode stamps later entries and forks", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0", {
    agentSessionDetected: false,
    isInteractive: false,
    externalDatastoreConfigured: false,
    externalVaultConfigured: false,
  });
  service.setAuthMode("offline");

  const invocation = {
    command: "model",
    args: [],
    optionKeys: [],
    globalOptions: [],
  };
  await service.recordSuccess(invocation, new Date());
  await service.forkForRun().recordSuccess(invocation, new Date());

  assertEquals(repo.savedEntries[0].invocationContext?.authMode, "offline");
  assertEquals(repo.savedEntries[1].invocationContext?.authMode, "offline");
});

Deno.test("TelemetryService.setAuthMode is a no-op without an invocationContext", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");
  service.setAuthMode("verified");
  await service.recordSuccess(
    { command: "model", args: [], optionKeys: [], globalOptions: [] },
    new Date(),
  );
  assertEquals(repo.savedEntries[0].invocationContext, undefined);
});

class MockFlushRecordRepository implements TelemetryFlushRecordRepository {
  record: TelemetryFlushRecord | null = null;
  writes = 0;
  writeThrows = false;

  read(): Promise<TelemetryFlushRecord | null> {
    return Promise.resolve(this.record);
  }

  write(record: TelemetryFlushRecord): Promise<void> {
    if (this.writeThrows) return Promise.reject(new Error("disk full"));
    this.writes++;
    this.record = record;
    return Promise.resolve();
  }
}

function serviceWithFlushRecords(
  repo: TelemetryRepository,
  records: TelemetryFlushRecordRepository,
  endpoint?: string,
): TelemetryService {
  return new TelemetryService(
    repo,
    "1.0.0",
    undefined,
    undefined,
    undefined,
    undefined,
    endpoint,
    records,
  );
}

Deno.test("TelemetryService.flushTelemetry records a successful flush with its count", async () => {
  const repo = new MockTelemetryRepository();
  repo.mockUnflushedEntries = [
    createFlushTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z")),
    createFlushTestEntry("uuid-2", new Date("2024-03-10T11:00:00Z")),
  ];
  const records = new MockFlushRecordRepository();
  const service = serviceWithFlushRecords(repo, records);

  await service.flushTelemetry({
    sender: new MockTelemetrySender(),
    distinctId: "user",
  });

  assertEquals(records.record?.lastAttemptOk, true);
  assertEquals(records.record?.lastSentCount, 2);
  assertEquals(records.record?.lastSuccessAt, records.record?.lastAttemptAt);
});

Deno.test("TelemetryService.flushTelemetry records a failure and keeps the last success", async () => {
  const repo = new MockTelemetryRepository();
  repo.mockUnflushedEntries = [
    createFlushTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z")),
  ];
  const records = new MockFlushRecordRepository();
  records.record = {
    lastAttemptAt: "2024-03-10T09:00:00.000Z",
    lastAttemptOk: true,
    lastSuccessAt: "2024-03-10T09:00:00.000Z",
    lastSentCount: 5,
  };
  const sender = new MockTelemetrySender();
  sender.result = { ok: false, reason: "HTTP 500" };
  const service = serviceWithFlushRecords(repo, records);

  await service.flushTelemetry({ sender, distinctId: "user" });

  assertEquals(records.record?.lastAttemptOk, false);
  assertEquals(records.record?.lastFailureReason, "HTTP 500");
  assertEquals(records.record?.lastSuccessAt, "2024-03-10T09:00:00.000Z");
  assertEquals(records.record?.lastSentCount, 5);
});

Deno.test("TelemetryService.flushTelemetry writes no record when nothing is spooled", async () => {
  const records = new MockFlushRecordRepository();
  const service = serviceWithFlushRecords(
    new MockTelemetryRepository(),
    records,
  );

  await service.flushTelemetry({
    sender: new MockTelemetrySender(),
    distinctId: "user",
  });

  assertEquals(records.writes, 0);
});

Deno.test("TelemetryService.flushTelemetry still reports a delivered batch when the record write fails", async () => {
  const repo = new MockTelemetryRepository();
  repo.mockUnflushedEntries = [
    createFlushTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z")),
  ];
  const records = new MockFlushRecordRepository();
  records.writeThrows = true;
  const service = serviceWithFlushRecords(repo, records);

  const outcome = await service.flushTelemetry({
    sender: new MockTelemetrySender(),
    distinctId: "user",
  });

  assertEquals(outcome.result.ok, true);
  assertEquals(outcome.sentCount, 1);
  assertEquals(repo.flushedEntries.length, 1);
});

Deno.test("TelemetryService.flushEntry records a delivered and a failed single send", async () => {
  const repo = new MockTelemetryRepository();
  const records = new MockFlushRecordRepository();
  const service = serviceWithFlushRecords(repo, records);
  const entry = createFlushTestEntry(
    "uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );
  const sender = new MockTelemetrySender();

  await service.flushEntry({ entry, sender, distinctId: "user" });
  assertEquals(records.record?.lastAttemptOk, true);
  assertEquals(records.record?.lastSentCount, 1);

  sender.result = { ok: false, reason: "timeout" };
  await service.flushEntry({ entry, sender, distinctId: "user" });
  assertEquals(records.record?.lastAttemptOk, false);
  assertEquals(records.record?.lastFailureReason, "timeout");
  assertEquals(records.record?.lastSentCount, 1);
});

Deno.test("TelemetryService.flushEntry writes no record for an entry of another endpoint", async () => {
  const records = new MockFlushRecordRepository();
  const service = serviceWithFlushRecords(
    new MockTelemetryRepository(),
    records,
    "https://public.example",
  );
  const now = new Date();
  const foreign = TelemetryEntry.create({
    invocation: ENDPOINT_TEST_INVOCATION,
    result: { status: "success", exitCode: 0 },
    startedAt: now,
    completedAt: now,
    swampVersion: "1.0.0",
    denoVersion: "2.0.0",
    platform: "linux",
    endpoint: "https://private.example",
  });

  await service.flushEntry({
    entry: foreign,
    sender: new MockTelemetrySender(),
    distinctId: "user",
  });

  assertEquals(records.writes, 0);
});

Deno.test("TelemetryService stamps its repo and distinct id on every record path and on forks", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(
    repo,
    "1.0.0",
    undefined,
    undefined,
    undefined,
    undefined,
    "https://collector.example",
    undefined,
    { repoId: "repo-a", distinctId: "user-1" },
  );
  const now = new Date();

  await service.recordSuccess(ENDPOINT_TEST_INVOCATION, now);
  await service.recordError(ENDPOINT_TEST_INVOCATION, now, new Error("boom"));
  await service.recordChildInvocation(
    ENDPOINT_TEST_INVOCATION,
    now,
    now,
    null,
    service.invocationId,
    { workflowName: "wf", runId: "run", jobName: "job", stepName: "step" },
  );
  await service.forkForRun("webhook").recordSuccess(
    ENDPOINT_TEST_INVOCATION,
    now,
  );

  assertEquals(repo.savedEntries.length, 4);
  for (const entry of repo.savedEntries) {
    assertEquals(entry.repoId, "repo-a");
    assertEquals(entry.distinctId, "user-1");
  }
});

Deno.test("TelemetryService.forkForRun: stamps serve fields on run, error, outcome and child entries", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");
  const fork = service.forkForRun("api", "user:u1", {
    client: "integration",
    integrationId: "acme-slack",
    serveCollectives: ["acme"],
  });
  const invocation = {
    command: "workflow",
    subcommand: "approve",
    args: [],
    optionKeys: [],
    globalOptions: [],
  };

  await fork.recordSuccess(invocation, new Date());
  await fork.recordError(invocation, new Date(), new Error("boom"));
  await fork.recordOutcome(invocation, new Date(), { status: "success" });
  await fork.recordChildInvocation(
    invocation,
    new Date(),
    new Date(),
    null,
    fork.invocationId,
    { workflowName: "w", runId: "r", jobName: "j", stepName: "s" },
  );

  assertEquals(repo.savedEntries.length, 4);
  for (const entry of repo.savedEntries) {
    const data = entry.toData();
    assertEquals(data.client, "integration");
    assertEquals(data.integrationId, "acme-slack");
    assertEquals(data.serveCollectives, ["acme"]);
  }
});

Deno.test("TelemetryService.recordOutcome: a refusal keeps only its code", async () => {
  const repo = new MockTelemetryRepository();
  const fork = new TelemetryService(repo, "1.0.0").forkForRun("api");

  await fork.recordOutcome(
    {
      command: "cancel",
      subcommand: "all",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    new Date(),
    {
      status: "user_error",
      errorType: "resume_inputs_refused",
      cancelledCount: 0,
    },
  );

  const data = repo.savedEntries[0].toData();
  assertEquals(data.result, {
    status: "user_error",
    errorType: "resume_inputs_refused",
    exitCode: 1,
  });
  assertEquals(data.cancelledCount, 0);
  assertEquals(data.client, undefined);
});

Deno.test("TelemetryService: recordSuccess, recordError and recordOutcome carry a model type when given one", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");
  const invocation = {
    command: "model",
    subcommand: "method",
    args: ["run", "importer", "import"],
    optionKeys: [],
    globalOptions: [],
  };
  const startedAt = new Date("2026-02-05T10:00:00Z");

  await service.recordSuccess(invocation, startedAt, "@swamp/agent-sessions");
  await service.recordError(
    invocation,
    startedAt,
    new Error("boom"),
    [],
    "@swamp/agent-sessions",
  );
  await service.recordOutcome(invocation, startedAt, {
    status: "error",
    errorType: "Error",
  }, "swamp/group");
  await service.recordSuccess(invocation, startedAt);

  assertEquals(
    repo.savedEntries.map((entry) => entry.toData().modelType),
    [
      "@swamp/agent-sessions",
      "@swamp/agent-sessions",
      "swamp/group",
      undefined,
    ],
  );
});

Deno.test("TelemetryService.recordChildInvocation: no model type in the workflow context leaves none at the top level", async () => {
  const repo = new MockTelemetryRepository();
  const service = new TelemetryService(repo, "1.0.0");
  const at = new Date("2026-02-05T10:00:00Z");

  await service.recordChildInvocation(
    {
      command: "model",
      subcommand: "method",
      args: ["run", "missing", "validate"],
      optionKeys: [],
      globalOptions: [],
    },
    at,
    at,
    new Error("not found"),
    "parent-id-1",
    { workflowName: "deploy", runId: "run-1", jobName: "a", stepName: "b" },
  );

  assertEquals("modelType" in repo.savedEntries[0].toData(), false);
});
