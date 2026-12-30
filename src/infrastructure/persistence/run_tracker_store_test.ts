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

import { RunTrackedElsewhereError } from "../../domain/models/run_tracker_repository.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { hostname } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { ActiveRun, STALE_TTL_MS } from "../../domain/models/active_run.ts";
import { processHostIdentity } from "../runtime/process.ts";
import {
  localOwnerLiveness,
  localTrackerProcess,
  namespacedHostIdentity,
  parsePendingRunOwner,
  type PendingRunEntry,
  RunTrackerStore,
  seenHere,
  type TrackerProcess,
} from "./run_tracker_store.ts";
import { isSensitiveHeader } from "../../serve/webhook.ts";

function makeTempDb(): Disposable & { path: string } {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-run-tracker-test-" });
  return {
    path: join(dir, "run_tracker.db"),
    [Symbol.dispose]() {
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

function makeRun(overrides: Partial<{
  id: string;
  modelType: string;
  methodName: string;
  pid: number;
  hostname: string;
}> = {}): ActiveRun {
  return ActiveRun.createModelMethodRun({
    id: overrides.id ?? crypto.randomUUID(),
    modelType: overrides.modelType ?? "@test/model",
    definitionId: "def-1",
    methodName: overrides.methodName ?? "start",
    pid: overrides.pid ?? Deno.pid,
    hostname: overrides.hostname ?? "test-host",
  });
}

Deno.test("RunTrackerStore: register and findById", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = makeRun({ id: "run-1" });
    store.register(run);

    const found = store.findById("run-1");
    assertEquals(found?.id, "run-1");
    assertEquals(found?.runKind, "model_method");
    assertEquals(found?.modelType, "@test/model");
    assertEquals(found?.methodName, "start");
    assertEquals(found?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: findById returns null for missing run", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    assertEquals(store.findById("nonexistent"), null);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: heartbeat updates heartbeat_at", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = makeRun({ id: "run-1" });
    store.register(run);

    const before = store.findById("run-1")!.heartbeatAt;
    const spinUntil = Date.now() + 2;
    while (Date.now() < spinUntil) { /* spin */ }
    store.heartbeat("run-1");
    const after = store.findById("run-1")!.heartbeatAt;

    assertEquals(after.getTime() >= before.getTime(), true);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: complete changes status", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = makeRun({ id: "run-1" });
    store.register(run);
    store.complete("run-1", "completed");

    const found = store.findById("run-1");
    assertEquals(found?.status, "completed");
  } finally {
    store.close();
  }
});

function readCancelReason(dbPath: string, runId: string): string | null {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare(
      "SELECT cancel_reason FROM active_runs WHERE id = ?",
    ).get(runId) as { cancel_reason: string | null };
    return row.cancel_reason;
  } finally {
    db.close();
  }
}

for (const from of ["suspended", "interrupted"] as const) {
  for (const to of ["cancelled", "failed", "completed"] as const) {
    Deno.test(`RunTrackerStore: closeWithRecord gives a ${from} row its record's ${to} status`, () => {
      using tempDb = makeTempDb();
      const store = new RunTrackerStore(tempDb.path);
      try {
        store.register(makeRun({ id: "run-1" }));
        store.markAutoContinued("run-1", "server_crash");
        store.complete("run-1", from, "owner_process_dead");

        store.closeWithRecord("run-1", to, "parent moved on");

        const row = store.findById("run-1");
        assertEquals(row?.status, to);
        assertEquals(row?.cancelReason, "parent moved on");
        assertEquals(row?.interruptReason, null);
        assertEquals(row?.autoContinuedFrom, "server_crash");
      } finally {
        store.close();
      }
    });
  }
}

Deno.test("RunTrackerStore: closeWithRecord leaves a running or finished row alone", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeRun({ id: "running" }));
    store.closeWithRecord("running", "cancelled", "stop");
    assertEquals(store.findById("running")?.status, "running");
    for (const status of ["completed", "failed", "cancelled"] as const) {
      store.register(makeRun({ id: status }));
      store.complete(status, status, "first");
      store.closeWithRecord(
        status,
        status === "failed" ? "cancelled" : "failed",
        "second",
      );
      assertEquals(store.findById(status)?.status, status);
      assertEquals(store.findById(status)?.cancelReason, "first");
    }
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: complete leaves an interrupted row alone, so a run a serve shutdown aborts stays resumable", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeRun({ id: "run-1" }));
    store.complete("run-1", "interrupted", "server_shutdown");

    store.complete("run-1", "cancelled", "server shutdown");

    const row = store.findById("run-1");
    assertEquals(row?.status, "interrupted");
    assertEquals(row?.interruptReason, "server_shutdown");
    assertEquals(store.reactivate("run-1", 1, "host"), true);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: interruptCancelled moves a cancelled row to interrupted, which a resume can reactivate", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(makeRun({ id: "run-1" }));
    store.complete("run-1", "cancelled", "server shutdown");

    store.interruptCancelled("run-1", "server_shutdown");

    assertEquals(store.findById("run-1")?.status, "interrupted");
    assertEquals(readCancelReason(dbPath, "run-1"), "server_shutdown");
    assertEquals(store.reactivate("run-1", 1, "host"), true);
    assertEquals(store.findById("run-1")?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: interruptCancelled leaves rows that did not end cancelled alone", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(makeRun({ id: "running" }));
    store.register(makeRun({ id: "completed" }));
    store.register(makeRun({ id: "failed" }));
    store.complete("completed", "completed");
    store.complete("failed", "failed");

    for (const id of ["running", "completed", "failed"]) {
      store.interruptCancelled(id, "server_shutdown");
      assertEquals(store.findById(id)?.status, id);
    }
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: recordCancelReason sets the reason on a row its owner cancelled", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(makeRun({ id: "run-1" }));
    store.complete("run-1", "cancelled");
    store.complete("run-1", "cancelled", "no longer needed");
    assertEquals(readCancelReason(dbPath, "run-1"), null);

    store.recordCancelReason("run-1", "no longer needed");

    assertEquals(readCancelReason(dbPath, "run-1"), "no longer needed");
    assertEquals(store.findById("run-1")?.status, "cancelled");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: recordCancelReason keeps a reason already recorded", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(makeRun({ id: "run-1" }));
    store.complete("run-1", "cancelled", "first");

    store.recordCancelReason("run-1", "second");

    assertEquals(readCancelReason(dbPath, "run-1"), "first");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: recordCancelReason leaves rows that did not end cancelled alone", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(makeRun({ id: "running" }));
    store.register(makeRun({ id: "completed" }));
    store.register(makeRun({ id: "failed" }));
    store.complete("completed", "completed");
    store.complete("failed", "failed");

    for (const id of ["running", "completed", "failed"]) {
      store.recordCancelReason(id, "too late");
      assertEquals(readCancelReason(dbPath, id), null);
    }
    assertEquals(store.findById("running")?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: findAllRunning returns only running runs", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeRun({ id: "run-1" }));
    store.register(makeRun({ id: "run-2" }));
    store.register(makeRun({ id: "run-3" }));
    store.complete("run-2", "completed");

    const running = store.findAllRunning();
    assertEquals(running.length, 2);
    const ids = running.map((r) => r.id).sort();
    assertEquals(ids, ["run-1", "run-3"]);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: findStaleRuns finds stale runs by TTL", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const staleRun = ActiveRun.fromData({
      id: "stale-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 99999,
      hostname: "test-host",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      status: "running",
    });
    store.register(staleRun);

    store.register(makeRun({ id: "fresh-1" }));

    const stale = store.findStaleRuns(90_000);
    assertEquals(stale.length, 1);
    assertEquals(stale[0].id, "stale-1");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapStaleRuns marks stale runs as interrupted", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const staleRun = ActiveRun.fromData({
      id: "stale-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: "test-host",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      status: "running",
    });
    store.register(staleRun);

    const reaped = store.reapStaleRuns(90_000);

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "stale-1");

    const updated = store.findById("stale-1");
    assertEquals(updated?.status, "interrupted");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapStaleRuns is idempotent", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const staleRun = ActiveRun.fromData({
      id: "stale-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: "test-host",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      status: "running",
    });
    store.register(staleRun);

    const first = store.reapStaleRuns(90_000);
    assertEquals(first.length, 1);

    const second = store.reapStaleRuns(90_000);
    assertEquals(second.length, 0);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: findAll returns all runs", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeRun({ id: "run-1" }));
    store.register(makeRun({ id: "run-2" }));
    store.complete("run-1", "failed");

    const all = store.findAll();
    assertEquals(all.length, 2);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: heartbeat is no-op for completed runs", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeRun({ id: "run-1" }));
    store.complete("run-1", "completed");

    store.heartbeat("run-1");
    assertEquals(store.findById("run-1")?.status, "completed");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: concurrent stores on same DB file", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store1 = new RunTrackerStore(dbPath);
  const store2 = new RunTrackerStore(dbPath);
  try {
    store1.register(makeRun({ id: "run-1" }));
    store2.register(makeRun({ id: "run-2" }));

    assertEquals(store1.findAllRunning().length, 2);
    assertEquals(store2.findAllRunning().length, 2);
  } finally {
    store1.close();
    store2.close();
  }
});

function makePendingRun(
  overrides: Partial<PendingRunEntry> = {},
): PendingRunEntry {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    source: overrides.source ?? "webhook",
    workflowIdOrName: overrides.workflowIdOrName ?? "test-workflow",
    payload: overrides.payload,
    route: overrides.route,
    traceparent: overrides.traceparent,
    tracestate: overrides.tracestate,
    receiptTrace: overrides.receiptTrace,
    createdAt: overrides.createdAt ?? new Date().toISOString(),
  };
}

Deno.test("RunTrackerStore: enqueuePendingRun and findAllPendingRuns", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const entry = makePendingRun({ id: "pr-1", route: "/hooks/deploy" });
    store.enqueuePendingRun(entry);

    const found = store.findAllPendingRuns();
    assertEquals(found.length, 1);
    assertEquals(found[0].id, "pr-1");
    assertEquals(found[0].source, "webhook");
    assertEquals(found[0].workflowIdOrName, "test-workflow");
    assertEquals(found[0].route, "/hooks/deploy");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: deletePendingRun removes the entry", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.enqueuePendingRun(makePendingRun({ id: "pr-1" }));
    assertEquals(store.findAllPendingRuns().length, 1);

    store.deletePendingRun("pr-1");
    assertEquals(store.findAllPendingRuns().length, 0);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: deletePendingRun is idempotent", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.deletePendingRun("nonexistent");
    assertEquals(store.findAllPendingRuns().length, 0);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: findAllPendingRuns returns entries in creation order", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.enqueuePendingRun(
      makePendingRun({ id: "pr-2", createdAt: "2026-01-01T00:00:02Z" }),
    );
    store.enqueuePendingRun(
      makePendingRun({ id: "pr-1", createdAt: "2026-01-01T00:00:01Z" }),
    );
    store.enqueuePendingRun(
      makePendingRun({ id: "pr-3", createdAt: "2026-01-01T00:00:03Z" }),
    );

    const found = store.findAllPendingRuns();
    assertEquals(found.map((r) => r.id), ["pr-1", "pr-2", "pr-3"]);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: findAllPendingRuns returns empty array when no entries", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    assertEquals(store.findAllPendingRuns().length, 0);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: pending run preserves webhook payload and trace headers", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const payload = JSON.stringify({ ref: "main", action: "push" });
    store.enqueuePendingRun(makePendingRun({
      id: "pr-1",
      source: "webhook",
      payload,
      route: "/hooks/ci",
      traceparent: "00-abc-def-01",
      tracestate: "vendor=value",
      receiptTrace: {
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
        tracestate: "receipt=yes",
      },
    }));

    const found = store.findAllPendingRuns();
    assertEquals(found[0].payload, payload);
    assertEquals(found[0].route, "/hooks/ci");
    assertEquals(found[0].traceparent, "00-abc-def-01");
    assertEquals(found[0].tracestate, "vendor=value");
    assertEquals(found[0].receiptTrace, {
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      tracestate: "receipt=yes",
    });
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: v6 migration preserves legacy pending deliveries and their original timestamps", () => {
  using tempDb = makeTempDb();
  const path = tempDb.path;
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE run_tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO run_tracker_meta VALUES ('schema_version', '5');
    CREATE TABLE pending_runs (id TEXT PRIMARY KEY, source TEXT NOT NULL,
      workflow_id_or_name TEXT NOT NULL, payload TEXT, route TEXT,
      traceparent TEXT, tracestate TEXT, created_at TEXT NOT NULL);
    INSERT INTO pending_runs VALUES ('old', 'webhook', 'deploy', '{}', '/hook', NULL, NULL, '2026-01-01T00:00:00Z');`,
  );
  db.close();
  const store = new RunTrackerStore(path);
  try {
    const pending = store.findAllPendingRuns();
    assertEquals(pending[0].createdAt, "2026-01-01T00:00:00Z");
    assertEquals(pending[0].receiptTrace, undefined);
    store.enqueuePendingRun(
      makePendingRun({
        id: "new",
        receiptTrace: {
          traceparent:
            "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
        },
      }),
    );
    assertEquals(store.findAllPendingRuns().length, 2);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: migration owns the writer lock before reading the version", () => {
  using tempDb = makeTempDb();
  const path = tempDb.path;
  const contender = new DatabaseSync(path);
  contender.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0");
  const prepare = DatabaseSync.prototype.prepare;
  let versionReads = 0;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    if (
      this !== contender && sql.includes("SELECT value FROM run_tracker_meta")
    ) {
      versionReads++;
      assertThrows(() => contender.exec("BEGIN IMMEDIATE"), Error, "locked");
    }
    return prepare.call(this, sql);
  };
  try {
    const first = new RunTrackerStore(path);
    first.close();
    const second = new RunTrackerStore(path);
    second.close();
    assertEquals(versionReads, 2);
    contender.exec("BEGIN IMMEDIATE; ROLLBACK");
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    contender.close();
  }
});

Deno.test("RunTrackerStore: cron pending run has no payload or route", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.enqueuePendingRun(makePendingRun({
      id: "pr-1",
      source: "cron",
    }));

    const found = store.findAllPendingRuns();
    assertEquals(found[0].source, "cron");
    assertEquals(found[0].payload, undefined);
    assertEquals(found[0].route, undefined);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: schema v2 migration adds pending_runs to existing DB", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store1 = new RunTrackerStore(dbPath);
  store1.register(makeRun({ id: "existing-run" }));
  store1.close();

  const store2 = new RunTrackerStore(dbPath);
  try {
    store2.enqueuePendingRun(makePendingRun({ id: "pr-1" }));
    assertEquals(store2.findAllPendingRuns().length, 1);
    assertEquals(store2.findAllRunning().length, 1);
  } finally {
    store2.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns marks dead-PID runs as interrupted", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "dead-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      status: "running",
    });
    store.register(run);

    const reaped = store.reapDeadProcessRuns();

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "dead-1");
    assertEquals(store.findById("dead-1")?.status, "interrupted");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns skips runs from current process", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "self-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: Deno.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      status: "running",
    });
    store.register(run);

    const reaped = store.reapDeadProcessRuns();

    assertEquals(reaped.length, 0);
    assertEquals(store.findById("self-1")?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns skips runs from different host", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "remote-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: "other-host",
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      status: "running",
    });
    store.register(run);

    const reaped = store.reapDeadProcessRuns();

    assertEquals(reaped.length, 0);
    assertEquals(store.findById("remote-1")?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns skips completed runs", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "done-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      status: "running",
    });
    store.register(run);
    store.complete("done-1", "completed");

    const reaped = store.reapDeadProcessRuns();

    assertEquals(reaped.length, 0);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapStaleRuns with instanceId skips rows from different instance on same hostname", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "foreign-instance-1",
      runKind: "workflow",
      modelType: null,
      methodName: null,
      workflowName: "test-workflow",
      pid: 7,
      hostname: hostname(),
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      status: "running",
      instanceId: "instance-A",
    });
    store.register(run);

    const reaped = store.reapStaleRuns(90_000, "instance-B");

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "foreign-instance-1");
    assertEquals(store.findById("foreign-instance-1")?.status, "interrupted");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapStaleRuns with instanceId checks PID for same-instance rows", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "local-instance-1",
      runKind: "workflow",
      modelType: null,
      methodName: null,
      workflowName: "test-workflow",
      pid: Deno.pid,
      hostname: hostname(),
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      status: "running",
      instanceId: "instance-A",
    });
    store.register(run);

    const reaped = store.reapStaleRuns(90_000, "instance-A");

    assertEquals(reaped.length, 0);
    assertEquals(store.findById("local-instance-1")?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapStaleRuns falls back to hostname when row has no instanceId", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "legacy-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: hostname(),
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      status: "running",
    });
    store.register(run);

    const reaped = store.reapStaleRuns(90_000, "instance-A");

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "legacy-1");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapStaleRuns falls back to hostname when no instanceId passed", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "no-param-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: "other-host",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      status: "running",
      instanceId: "instance-A",
    });
    store.register(run);

    const reaped = store.reapStaleRuns(90_000);

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "no-param-1");
  } finally {
    store.close();
  }
});

function deadWorkflowRow(id: string, instanceId: string): ActiveRun {
  return ActiveRun.fromData({
    id,
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: "test-workflow",
    pid: 2147483647,
    hostname: hostname(),
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    status: "running",
    instanceId,
  });
}

function setHostIdentity(
  dbPath: string,
  id: string,
  identity: string | null,
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE active_runs SET host_identity = ? WHERE id = ?").run(
      identity,
      id,
    );
  } finally {
    db.close();
  }
}

for (
  const [label, identity] of [
    ["another pid namespace on the same hostname", `${hostname()}#pid:[1]`],
    ["no recorded host identity", null],
  ] as const
) {
  Deno.test(`RunTrackerStore: reapDeadProcessRuns with instanceId skips another instance's row from ${label}`, () => {
    using tempDb = makeTempDb();
    const store = new RunTrackerStore(tempDb.path);
    try {
      store.register(deadWorkflowRow("container-1", "instance-A"));
      setHostIdentity(tempDb.path, "container-1", identity);

      const reaped = store.reapDeadProcessRuns("instance-B");

      assertEquals(reaped.length, 0);
      assertEquals(store.findById("container-1")?.status, "running");
    } finally {
      store.close();
    }
  });
}

Deno.test("RunTrackerStore: reapDeadProcessRuns with instanceId reaps a dead row of an earlier instance in this pid namespace", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(deadWorkflowRow("restarted-1", "instance-A"));

    const reaped = store.reapDeadProcessRuns("instance-B");

    assertEquals(reaped.map((r) => r.id), ["restarted-1"]);
    assertEquals(store.findById("restarted-1")?.status, "interrupted");
  } finally {
    store.close();
  }
});

Deno.test({
  name:
    "RunTrackerStore: reapDeadProcessRuns with instanceId keeps a live row of another instance in this pid namespace",
  // no pid namespaces or start times: a row under this pid is its predecessor
  ignore: Deno.build.os === "windows",
  fn: () => {
    using tempDb = makeTempDb();
    const store = new RunTrackerStore(tempDb.path);
    try {
      const live = ActiveRun.fromData({
        ...deadWorkflowRow("peer-1", "instance-A").toData(),
        pid: Deno.pid,
      });
      store.register(live);

      assertEquals(store.reapDeadProcessRuns("instance-B"), []);
      assertEquals(store.findById("peer-1")?.status, "running");
    } finally {
      store.close();
    }
  },
});

Deno.test("RunTrackerStore: reapStaleRuns still reaps a stale row of another instance in this pid namespace on age alone", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const old = new Date(Date.now() - 120_000).toISOString();
    store.register(ActiveRun.fromData({
      ...deadWorkflowRow("stale-peer-1", "instance-A").toData(),
      pid: Deno.pid,
      startedAt: old,
      heartbeatAt: old,
    }));

    const reaped = store.reapStaleRuns(90_000, "instance-B");

    assertEquals(reaped.map((r) => r.id), ["stale-peer-1"]);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: register and reactivate record the owner's host identity", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(deadWorkflowRow("stamped-1", "instance-A"));
    assertEquals(
      store.findById("stamped-1")?.hostIdentity,
      namespacedHostIdentity(processHostIdentity(), Deno.build.os),
    );

    store.complete("stamped-1", "interrupted");
    setHostIdentity(tempDb.path, "stamped-1", null);
    store.reactivate("stamped-1", Deno.pid, hostname(), "instance-B");
    assertEquals(
      store.findById("stamped-1")?.hostIdentity,
      namespacedHostIdentity(processHostIdentity(), Deno.build.os),
    );
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: v7 migration reads an existing row as having no host identity", () => {
  using tempDb = makeTempDb();
  const path = tempDb.path;
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE run_tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO run_tracker_meta VALUES ('schema_version', '6');
    CREATE TABLE active_runs (id TEXT PRIMARY KEY, run_kind TEXT NOT NULL,
      model_type TEXT, method_name TEXT, workflow_name TEXT,
      pid INTEGER NOT NULL, hostname TEXT NOT NULL, started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
      completed_at TEXT, cancel_reason TEXT, initiated_by TEXT,
      instance_id TEXT, definition_id TEXT);
    INSERT INTO active_runs (id, run_kind, workflow_name, pid, hostname,
      started_at, heartbeat_at, status, instance_id)
      VALUES ('legacy-1', 'workflow', 'wf', 2147483647, '${hostname()}',
      '${new Date().toISOString()}', '${new Date().toISOString()}',
      'running', 'instance-A');`,
  );
  db.close();
  const store = new RunTrackerStore(path);
  try {
    assertEquals(store.findById("legacy-1")?.hostIdentity, null);
    assertEquals(store.reapDeadProcessRuns("instance-B"), []);
    store.register(deadWorkflowRow("new-1", "instance-A"));
    assertEquals(
      store.reapDeadProcessRuns("instance-B").map((r) => r.id),
      ["new-1"],
    );
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns with instanceId reaps dead PIDs from same instance", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "same-instance-dead-1",
      runKind: "workflow",
      modelType: null,
      methodName: null,
      workflowName: "test-workflow",
      pid: 2147483647,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      status: "running",
      instanceId: "instance-A",
    });
    store.register(run);

    const reaped = store.reapDeadProcessRuns("instance-A");

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "same-instance-dead-1");
    assertEquals(store.findById("same-instance-dead-1")?.status, "interrupted");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns falls back to hostname when row has no instanceId", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "legacy-dead-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      status: "running",
    });
    store.register(run);

    const reaped = store.reapDeadProcessRuns("instance-A");

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "legacy-dead-1");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns falls back to hostname when no instanceId passed", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.fromData({
      id: "no-param-dead-1",
      runKind: "model_method",
      modelType: "@test/model",
      methodName: "start",
      workflowName: null,
      pid: 2147483647,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      status: "running",
      instanceId: "instance-A",
    });
    store.register(run);

    const reaped = store.reapDeadProcessRuns();

    assertEquals(reaped.length, 1);
    assertEquals(reaped[0].id, "no-param-dead-1");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: schema v3 migration adds initiated_by column", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store1 = new RunTrackerStore(dbPath);
  store1.register(makeRun({ id: "pre-migration-run" }));
  store1.close();

  const store2 = new RunTrackerStore(dbPath);
  try {
    const found = store2.findById("pre-migration-run");
    assertEquals(found?.id, "pre-migration-run");
    assertEquals(found?.initiatedBy, null);
  } finally {
    store2.close();
  }
});

Deno.test("RunTrackerStore: register stores initiatedBy", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.createModelMethodRun({
      id: "with-user",
      modelType: "@test/model",
      definitionId: "def-1",
      methodName: "start",
      pid: Deno.pid,
      hostname: "test-host",
      initiatedBy: "user:paul",
    });
    store.register(run);

    const found = store.findById("with-user");
    assertEquals(found?.initiatedBy, "user:paul");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: register stores null initiatedBy for ghost runs", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const run = ActiveRun.createModelMethodRun({
      id: "ghost-run",
      modelType: "@test/model",
      definitionId: "def-1",
      methodName: "start",
      pid: Deno.pid,
      hostname: "test-host",
    });
    store.register(run);

    const found = store.findById("ghost-run");
    assertEquals(found?.initiatedBy, null);
  } finally {
    store.close();
  }
});

Deno.test("scrubPendingRunHeaders: strips sensitive headers from pending run payloads", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const payload = JSON.stringify({
      headers: {
        authorization: "Bearer secret",
        "x-github-event": "push",
        cookie: "session=abc",
      },
    });
    store.enqueuePendingRun(makePendingRun({ id: "pr-scrub-1", payload }));

    const scrubbed = store.scrubPendingRunHeaders(isSensitiveHeader);
    assertEquals(scrubbed, 1);

    const found = store.findAllPendingRuns();
    assertEquals(found.length, 1);
    const updatedPayload = JSON.parse(found[0].payload!);
    assertEquals(updatedPayload.headers, { "x-github-event": "push" });
  } finally {
    store.close();
  }
});

Deno.test("scrubPendingRunHeaders: leaves rows with no headers unchanged", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const payload = JSON.stringify({ body: {} });
    store.enqueuePendingRun(makePendingRun({ id: "pr-no-headers", payload }));

    const scrubbed = store.scrubPendingRunHeaders(isSensitiveHeader);
    assertEquals(scrubbed, 0);
  } finally {
    store.close();
  }
});

Deno.test("scrubPendingRunHeaders: handles null payload gracefully", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.enqueuePendingRun(makePendingRun({ id: "pr-null-payload" }));

    const scrubbed = store.scrubPendingRunHeaders(isSensitiveHeader);
    assertEquals(scrubbed, 0);
  } finally {
    store.close();
  }
});

function makeWorkflowRow(
  id: string,
  pid: number,
  instanceId?: string,
): ActiveRun {
  return ActiveRun.fromData({
    id,
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: "wf",
    pid,
    hostname: "original-host",
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
    status: "running",
    instanceId,
  });
}

function completedAtOf(dbPath: string, id: string): string | null {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare(
      "SELECT completed_at FROM active_runs WHERE id = ?",
    ).get(id) as { completed_at: string | null };
    return row.completed_at;
  } finally {
    db.close();
  }
}

for (const status of ["suspended", "failed", "interrupted"] as const) {
  Deno.test(`RunTrackerStore: reactivate hands a ${status} row to the resuming process`, () => {
    using tempDb = makeTempDb();
    const dbPath = tempDb.path;
    const store = new RunTrackerStore(dbPath);
    try {
      store.register(makeWorkflowRow("run-1", 2147483647, "instance-a"));
      store.complete("run-1", status);
      const before = store.findById("run-1")!.heartbeatAt;

      const reactivated = store.reactivate(
        "run-1",
        4242,
        "resuming-host",
        "instance-b",
      );

      assertEquals(reactivated, true);
      const found = store.findById("run-1")!;
      assertEquals(found.status, "running");
      assertEquals(found.pid, 4242);
      assertEquals(found.hostname, "resuming-host");
      assertEquals(found.instanceId, "instance-b");
      assertEquals(found.heartbeatAt.getTime() > before.getTime(), true);
      assertEquals(completedAtOf(dbPath, "run-1"), null);
    } finally {
      store.close();
    }
  });
}

Deno.test("RunTrackerStore: reactivate hands over a cancelled row, which only a failed commit leaves on a resumable run", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeWorkflowRow("run-1", 1234));
    store.complete("run-1", "cancelled", "superseded");

    assertEquals(store.reactivate("run-1", 4242, "resuming-host"), true);

    assertEquals(store.findById("run-1")?.status, "running");
    assertEquals(store.findById("run-1")?.pid, 4242);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: closeWithRecord waits for the record's commit, and then leaves a retry that took the row alone", () => {
  using tempDb = makeTempDb();
  const held: (() => void)[] = [];
  const store = new RunTrackerStore(tempDb.path, {
    whenRunCommits: (runId, change) => {
      assertEquals(runId.startsWith("run-"), true);
      held.push(change);
    },
  });
  try {
    for (const id of ["run-1", "run-2"]) {
      store.register(makeRun({ id }));
      store.complete(id, "suspended");
      store.closeWithRecord(id, "failed");
      assertEquals(store.findById(id)?.status, "suspended");
    }
    assertEquals(store.reactivate("run-2", 4242, "host"), true);
    for (const change of held) change();
    assertEquals(store.findById("run-1")?.status, "failed");
    assertEquals(store.findById("run-2")?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: a change held past close still lands", () => {
  using tempDb = makeTempDb();
  let held = () => {};
  const store = new RunTrackerStore(tempDb.path, {
    whenRunCommits: (_runId, change) => {
      held = change;
    },
  });
  store.register(makeRun({ id: "run-1" }));
  store.complete("run-1", "suspended");
  store.closeWithRecord("run-1", "cancelled", "stop");
  store.close();
  held();
  const reopened = new RunTrackerStore(tempDb.path);
  try {
    assertEquals(reopened.findById("run-1")?.status, "cancelled");
  } finally {
    reopened.close();
  }
});

Deno.test("RunTrackerStore: reopenSuspended puts only a cancelled or failed row back", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    for (
      const [status, after] of [
        ["cancelled", "suspended"],
        ["failed", "suspended"],
        ["completed", "completed"],
        ["interrupted", "interrupted"],
      ] as const
    ) {
      store.register(makeRun({ id: status }));
      store.complete(status, status, "why");
      store.reopenSuspended(status);
      const row = store.findById(status);
      assertEquals(row?.status, after);
      assertEquals(row?.cancelReason, after === "suspended" ? null : "why");
    }
    store.register(makeRun({ id: "running" }));
    store.reopenSuspended("running");
    assertEquals(store.findById("running")?.status, "running");
  } finally {
    store.close();
  }
});

for (const status of ["running", "completed"] as const) {
  Deno.test(`RunTrackerStore: reactivate leaves a ${status} row unchanged`, () => {
    using tempDb = makeTempDb();
    const store = new RunTrackerStore(tempDb.path);
    try {
      store.register(makeWorkflowRow("run-1", 1234));
      if (status !== "running") store.complete("run-1", status);
      const before = store.findById("run-1")!.toData();

      const reactivated = store.reactivate("run-1", 4242, "resuming-host");

      assertEquals(reactivated, false);
      assertEquals(store.findById("run-1")!.toData(), before);
    } finally {
      store.close();
    }
  });
}

Deno.test("RunTrackerStore: reactivate by a local resume clears the serve instance id", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeWorkflowRow("run-1", 2147483647, "instance-a"));
    store.complete("run-1", "failed");

    store.reactivate("run-1", 4242, "resuming-host");

    assertEquals(store.findById("run-1")!.instanceId, undefined);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reactivate returns false when the row is missing", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    assertEquals(store.reactivate("run-1", 4242, "resuming-host"), false);
    assertEquals(store.findById("run-1"), null);
  } finally {
    store.close();
  }
});

for (
  const status of ["completed", "failed", "cancelled", "suspended"] as const
) {
  Deno.test(`RunTrackerStore: reopenCompleted puts its owner's ${status} workflow row back to running (swamp-club#3587)`, () => {
    using tempDb = makeTempDb();
    const dbPath = tempDb.path;
    const store = new RunTrackerStore(dbPath);
    try {
      store.register(makeWorkflowRow("run-1", 4242));
      store.complete("run-1", status, "a reason");

      assertEquals(store.reopenCompleted("run-1", 4242, "original-host"), true);
      const found = store.findById("run-1")!;
      assertEquals(found.status, "running");
      assertEquals(found.cancelReason, null);
      assertEquals(completedAtOf(dbPath, "run-1"), null);
    } finally {
      store.close();
    }
  });
}

Deno.test("RunTrackerStore: reopenCompleted leaves another owner's, an interrupted, a running and a method row alone (swamp-club#3587)", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeWorkflowRow("other-pid", 4242));
    store.complete("other-pid", "completed");
    store.register(makeWorkflowRow("other-host", 4242));
    store.complete("other-host", "completed");
    store.register(makeWorkflowRow("interrupted", 4242));
    store.complete("interrupted", "interrupted");
    store.register(makeWorkflowRow("running", 4242));
    store.register(makeRun({ id: "method", pid: 4242 }));
    store.complete("method", "completed");

    assertEquals(store.reopenCompleted("other-pid", 1, "original-host"), false);
    assertEquals(store.reopenCompleted("other-host", 4242, "elsewhere"), false);
    assertEquals(
      store.reopenCompleted("interrupted", 4242, "original-host"),
      false,
    );
    assertEquals(
      store.reopenCompleted("running", 4242, "original-host"),
      false,
    );
    assertEquals(store.reopenCompleted("method", 4242, "test-host"), false);
    assertEquals(
      store.reopenCompleted("missing", 4242, "original-host"),
      false,
    );
    assertEquals(store.findById("interrupted")?.status, "interrupted");
    assertEquals(store.findById("method")?.status, "completed");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: reapDeadProcessRuns skips a row reactivated by a live process", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeWorkflowRow("run-1", 2147483647));
    store.complete("run-1", "failed");

    store.reactivate("run-1", Deno.ppid, hostname());

    assertEquals(store.reapDeadProcessRuns(), []);
    assertEquals(store.findById("run-1")?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: complete after reactivate records the final status", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeWorkflowRow("run-1", 1234));
    store.complete("run-1", "failed");
    store.reactivate("run-1", Deno.pid, hostname());

    store.complete("run-1", "completed");

    assertEquals(store.findById("run-1")?.status, "completed");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: findDeadProcessRuns lists local dead-PID runs with a fresh heartbeat and changes nothing", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const row = (id: string, pid: number, host: string) =>
      ActiveRun.fromData({
        id,
        runKind: "workflow",
        modelType: null,
        methodName: null,
        workflowName: "wf",
        pid,
        hostname: host,
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        status: "running",
      });
    store.register(row("dead-local", 2147483647, hostname()));
    store.register(row("self", Deno.pid, hostname()));
    store.register(row("dead-remote", 2147483647, "some-other-host"));

    const dead = store.findDeadProcessRuns();

    assertEquals(dead.map((r) => r.id), ["dead-local"]);
    assertEquals(store.findById("dead-local")?.status, "running");
  } finally {
    store.close();
  }
});

function workflowRow(id: string, kind: "workflow" | "model_method") {
  return ActiveRun.fromData({
    id,
    runKind: kind,
    modelType: kind === "workflow" ? null : "@test/model",
    methodName: kind === "workflow" ? null : "start",
    workflowName: kind === "workflow" ? "wf" : null,
    pid: 2147483647,
    hostname: hostname(),
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    status: "running",
  });
}

function reopenAfterRetention(dbPath: string, days = 30): RunTrackerStore {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      "UPDATE active_runs SET completed_at = ? WHERE completed_at IS NOT NULL",
    ).run(new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString());
  } finally {
    db.close();
  }
  return new RunTrackerStore(dbPath);
}

Deno.test("RunTrackerStore: retention keeps an interrupted workflow or method row until it is settled", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(workflowRow("unsettled", "workflow"));
    store.register(workflowRow("settled", "workflow"));
    store.register(workflowRow("method", "model_method"));
    store.register(workflowRow("settled-method", "model_method"));
    store.register(workflowRow("done", "workflow"));
    store.register(workflowRow("done-method", "model_method"));
    store.complete("done", "completed");
    store.complete("done-method", "cancelled");
    store.reapDeadProcessRuns();
    store.markSettled("settled", "owner_process_dead");
    store.markSettled("settled-method", "record_settled");
  } finally {
    store.close();
  }

  const reopened = reopenAfterRetention(dbPath);
  try {
    assertEquals(
      reopened.findAll().map((r) => r.id).sort(),
      ["method", "unsettled"],
    );
    assertEquals(reopened.findById("unsettled")?.status, "interrupted");
    assertEquals(reopened.findById("method")?.status, "interrupted");
  } finally {
    reopened.close();
  }
});

Deno.test("RunTrackerStore: retention purges an unsettled interrupted row after 90 days (swamp-club#2917)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(workflowRow("unsettled", "workflow"));
    store.register(workflowRow("method", "model_method"));
    store.reapDeadProcessRuns();
  } finally {
    store.close();
  }

  const at89 = reopenAfterRetention(dbPath, 89);
  try {
    assertEquals(at89.findAll().map((r) => r.id).sort(), [
      "method",
      "unsettled",
    ]);
  } finally {
    at89.close();
  }
  const at91 = reopenAfterRetention(dbPath, 91);
  try {
    assertEquals(at91.findAll().length, 0);
  } finally {
    at91.close();
  }
});

Deno.test("RunTrackerStore: a row reads as settled only once markSettled gives it a reason", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(workflowRow("unsettled", "model_method"));
    store.register(workflowRow("settled", "model_method"));
    store.register(workflowRow("cancelled", "model_method"));
    store.complete("cancelled", "cancelled", "Stop it");
    store.reapDeadProcessRuns();
    store.markSettled("settled", "record_settled");

    assertEquals(store.findById("unsettled")?.settled, false);
    assertEquals(store.findById("settled")?.settled, true);
    assertEquals(store.findById("cancelled")?.settled, false);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: markSettled only touches an unsettled interrupted row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(workflowRow("running", "workflow"));
    store.register(workflowRow("completed", "workflow"));
    store.complete("completed", "completed");

    store.markSettled("running", "owner_process_dead");
    store.markSettled("completed", "owner_process_dead");

    assertEquals(store.findById("running")?.status, "running");
    assertEquals(store.findById("completed")?.status, "completed");
  } finally {
    store.close();
  }

  const db = new DatabaseSync(dbPath);
  try {
    const reason = (id: string) =>
      (db.prepare("SELECT cancel_reason FROM active_runs WHERE id = ?").get(
        id,
      ) as { cancel_reason: string | null }).cancel_reason;
    assertEquals(reason("running"), null);
    assertEquals(reason("completed"), null);
  } finally {
    db.close();
  }
});

Deno.test("RunTrackerStore: a resumed run killed again is unsettled once more", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(workflowRow("run-1", "workflow"));
    store.reapDeadProcessRuns();
    store.markSettled("run-1", "owner_process_dead");
    store.reactivate("run-1", 2147483646, hostname());
    store.reapDeadProcessRuns();
  } finally {
    store.close();
  }

  const reopened = reopenAfterRetention(dbPath);
  try {
    assertEquals(reopened.findById("run-1")?.status, "interrupted");
  } finally {
    reopened.close();
  }
});

Deno.test("RunTrackerStore: a row reads back the reason it was completed or settled with", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(workflowRow("settled", "workflow"));
    store.register(workflowRow("cancelled", "workflow"));
    store.register(workflowRow("running", "workflow"));
    store.complete("cancelled", "cancelled", "Stop it");
    store.complete("settled", "interrupted");
    store.markSettled("settled", "record_settled");

    assertEquals(store.findById("settled")?.cancelReason, "record_settled");
    assertEquals(store.findById("cancelled")?.cancelReason, "Stop it");
    assertEquals(store.findById("running")?.cancelReason, null);
    // Read only: the entity never carries it back into a write.
    assertEquals("cancelReason" in store.findById("settled")!.toData(), false);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: register stores the definition id", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.register(makeRun({ id: "with-definition" }));
    store.register(ActiveRun.createWorkflowRun({
      id: "wf-row",
      workflowName: "deploy",
      pid: Deno.pid,
      hostname: "test-host",
    }));

    assertEquals(store.findById("with-definition")?.definitionId, "def-1");
    assertEquals(store.findById("wf-row")?.definitionId, null);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: schema v5 migration adds definition_id to a v4 database", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE run_tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO run_tracker_meta (key, value) VALUES ('schema_version', '4');
    CREATE TABLE active_runs (
      id            TEXT PRIMARY KEY,
      run_kind      TEXT NOT NULL,
      model_type    TEXT,
      method_name   TEXT,
      workflow_name TEXT,
      pid           INTEGER NOT NULL,
      hostname      TEXT NOT NULL,
      started_at    TEXT NOT NULL,
      heartbeat_at  TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'running',
      completed_at  TEXT,
      cancel_reason TEXT,
      initiated_by  TEXT,
      instance_id   TEXT
    );
  `);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO active_runs
       (id, run_kind, model_type, method_name, pid, hostname, started_at, heartbeat_at, status)
     VALUES ('v4-run', 'model_method', '@test/model', 'start', ?, 'test-host', ?, ?, 'running')`,
  ).run(Deno.pid, now, now);
  db.close();

  const store = new RunTrackerStore(dbPath);
  try {
    assertEquals(store.findById("v4-run")?.definitionId, null);
    store.register(makeRun({ id: "v5-run" }));
    assertEquals(store.findById("v5-run")?.definitionId, "def-1");
  } finally {
    store.close();
  }
});

Deno.test("namespacedHostIdentity: refuses a Linux identity that names no pid namespace", () => {
  assertEquals(
    namespacedHostIdentity("host#pid:[4026531836]", "linux"),
    "host#pid:[4026531836]",
  );
  assertEquals(namespacedHostIdentity("host", "linux"), null);
  assertEquals(namespacedHostIdentity("host", "darwin"), "host");
  assertEquals(namespacedHostIdentity("host", "windows"), "host");
});

Deno.test("RunTrackerStore: a pending run keeps its owner, and a claim replaces it", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const owner = {
      instanceId: "instance-A",
      pid: 4242,
      host: "host-a#4026531836",
    };
    store.enqueuePendingRun({
      id: "owned-1",
      source: "webhook",
      workflowIdOrName: "wf",
      createdAt: new Date().toISOString(),
      owner,
    });
    store.enqueuePendingRun({
      id: "ownerless-1",
      source: "cron",
      workflowIdOrName: "wf",
      createdAt: new Date().toISOString(),
    });
    const read = Object.fromEntries(
      store.findAllPendingRuns().map((e) => [e.id, e.owner]),
    );
    assertEquals(read["owned-1"], owner);
    assertEquals(read["ownerless-1"], undefined);

    const claimer = { instanceId: "instance-B", pid: 7 };
    assertEquals(
      store.claimPendingRun("owned-1", claimer, "instance-C"),
      false,
      "a claim from an owner the run no longer has",
    );
    assertEquals(store.claimPendingRun("owned-1", claimer, "instance-A"), true);
    assertEquals(
      store.findAllPendingRuns().find((e) => e.id === "owned-1")?.owner,
      claimer,
    );
    assertEquals(
      store.claimPendingRun(
        "owned-1",
        { instanceId: "instance-C", pid: 8 },
        "instance-A",
      ),
      false,
      "a second claimer that read the same gone owner",
    );
    assertEquals(
      store.claimPendingRun("ownerless-1", claimer, undefined),
      true,
    );
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: v8 migration reads an existing pending run as ownerless", () => {
  using tempDb = makeTempDb();
  const path = tempDb.path;
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE run_tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO run_tracker_meta VALUES ('schema_version', '7');
    CREATE TABLE pending_runs (id TEXT PRIMARY KEY, source TEXT NOT NULL,
      workflow_id_or_name TEXT NOT NULL, payload TEXT, route TEXT,
      traceparent TEXT, tracestate TEXT, created_at TEXT NOT NULL,
      receipt_trace TEXT);
    INSERT INTO pending_runs (id, source, workflow_id_or_name, created_at)
      VALUES ('legacy-pending', 'cron', 'wf', '${new Date().toISOString()}');`,
  );
  db.close();
  const store = new RunTrackerStore(path);
  try {
    const [legacy] = store.findAllPendingRuns();
    assertEquals(legacy.id, "legacy-pending");
    assertEquals(legacy.owner, undefined);
    store.enqueuePendingRun({
      id: "after-migration",
      source: "cron",
      workflowIdOrName: "wf",
      createdAt: new Date().toISOString(),
      owner: { instanceId: "instance-A", pid: 1 },
    });
    assertEquals(
      store.findAllPendingRuns().find((e) => e.id === "after-migration")
        ?.owner,
      { instanceId: "instance-A", pid: 1 },
    );
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: v9 migration adds the automatic continuation, kept once the run ends", () => {
  using tempDb = makeTempDb();
  const path = tempDb.path;
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE run_tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO run_tracker_meta VALUES ('schema_version', '8');
    CREATE TABLE active_runs (id TEXT PRIMARY KEY, run_kind TEXT NOT NULL,
      model_type TEXT, method_name TEXT, workflow_name TEXT,
      pid INTEGER NOT NULL, hostname TEXT NOT NULL, started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
      completed_at TEXT, cancel_reason TEXT, initiated_by TEXT,
      instance_id TEXT, definition_id TEXT, host_identity TEXT);`,
  );
  db.close();
  const store = new RunTrackerStore(path);
  try {
    const run = makeRun();
    store.register(run);
    assertEquals(store.findById(run.id)?.autoContinuedFrom, null);
    store.complete(run.id, "interrupted", "server_crash");
    store.markAutoContinued(run.id, "server_crash");
    store.reactivate(run.id, Deno.pid, "test-host", "instance-A");
    store.complete(run.id, "completed");
    const row = store.findById(run.id);
    assertEquals(row?.status, "completed");
    assertEquals(row?.cancelReason, null);
    assertEquals(row?.autoContinuedFrom, "server_crash");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: a run whose owner does not parse is claimable as ownerless", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    store.enqueuePendingRun({
      id: "corrupt-owner",
      source: "cron",
      workflowIdOrName: "wf",
      createdAt: new Date().toISOString(),
    });
    const db = new DatabaseSync(tempDb.path);
    db.prepare("UPDATE pending_runs SET owner = ? WHERE id = ?").run(
      "{not json",
      "corrupt-owner",
    );
    db.close();
    assertEquals(
      store.findAllPendingRuns().find((e) => e.id === "corrupt-owner")?.owner,
      undefined,
    );
    assertEquals(
      store.claimPendingRun(
        "corrupt-owner",
        { instanceId: "instance-B", pid: 7 },
        undefined,
      ),
      true,
    );
  } finally {
    store.close();
  }
});

Deno.test("parsePendingRunOwner: refuses an owner without an instance id or a positive pid", () => {
  assertEquals(parsePendingRunOwner({ instanceId: "", pid: 1 }), undefined);
  assertEquals(parsePendingRunOwner({ instanceId: "a", pid: 0 }), undefined);
  assertEquals(parsePendingRunOwner({ instanceId: "a", pid: 1.5 }), undefined);
  assertEquals(parsePendingRunOwner("a"), undefined);
  assertEquals(
    parsePendingRunOwner({ instanceId: "a", pid: 1, host: 3 }),
    { instanceId: "a", pid: 1 },
  );
});

function trackerProcess(
  startTime: string | undefined,
  probe: TrackerProcess["probe"] = () => ({ present: true, zombie: false }),
): TrackerProcess {
  return {
    pid: Deno.pid,
    ...(startTime !== undefined ? { startTime } : {}),
    probe,
  };
}

function serveRun(instanceId: string, pid = Deno.pid): ActiveRun {
  return ActiveRun.createWorkflowRun({
    id: crypto.randomUUID(),
    workflowName: "wf",
    pid,
    hostname: hostname(),
    instanceId,
  });
}

Deno.test("RunTrackerStore: v10 migration adds the owner start time to a v9 database", () => {
  using tempDb = makeTempDb();
  const db = new DatabaseSync(tempDb.path);
  db.exec(
    `CREATE TABLE run_tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO run_tracker_meta VALUES ('schema_version', '9');
    CREATE TABLE active_runs (id TEXT PRIMARY KEY, run_kind TEXT NOT NULL,
      model_type TEXT, method_name TEXT, workflow_name TEXT,
      pid INTEGER NOT NULL, hostname TEXT NOT NULL, started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
      completed_at TEXT, cancel_reason TEXT, initiated_by TEXT,
      instance_id TEXT, definition_id TEXT, host_identity TEXT,
      auto_continued TEXT);
    INSERT INTO active_runs (id, run_kind, pid, hostname, started_at,
      heartbeat_at, status)
      VALUES ('legacy', 'workflow', 1, 'h', '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z', 'running');`,
  );
  db.close();
  const store = new RunTrackerStore(tempDb.path, {
    process: trackerProcess("t-now"),
  });
  try {
    assertEquals(store.findById("legacy")?.ownerStartTime, null);
    const run = serveRun("serve-now");
    store.register(run);
    assertEquals(store.findById(run.id)?.ownerStartTime, "t-now");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: register and reactivate stamp only this process's rows with its start time", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path, {
    process: trackerProcess("t-now"),
  });
  try {
    const own = serveRun("serve-now");
    const otherPid = serveRun("serve-now", Deno.pid + 1);
    const otherHost = makeRun({ hostname: `not-${hostname()}` });
    store.register(own);
    store.register(otherPid);
    store.register(otherHost);
    assertEquals(store.findById(own.id)?.ownerStartTime, "t-now");
    assertEquals(store.findById(otherPid.id)?.ownerStartTime, null);
    assertEquals(store.findById(otherHost.id)?.ownerStartTime, null);

    store.complete(otherPid.id, "interrupted");
    store.reactivate(otherPid.id, Deno.pid, hostname(), "serve-now");
    assertEquals(store.findById(otherPid.id)?.ownerStartTime, "t-now");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: a predecessor's row under this process's reused pid is reaped with a fresh heartbeat", () => {
  using tempDb = makeTempDb();
  const before = new RunTrackerStore(tempDb.path, {
    process: trackerProcess("t-before"),
  });
  const run = serveRun("serve-before");
  before.register(run);
  before.close();

  const store = new RunTrackerStore(tempDb.path, {
    process: trackerProcess("t-now"),
  });
  try {
    const own = serveRun("serve-now");
    store.register(own);
    assertEquals(
      store.reapStaleRuns(90_000, "serve-now").map((r) => r.id),
      [],
    );
    assertEquals(
      store.findDeadProcessRuns("serve-now").map((r) => r.id),
      [run.id],
    );
    assertEquals(
      store.reapDeadProcessRuns("serve-now").map((r) => r.id),
      [run.id],
    );
    assertEquals(store.findById(run.id)?.status, "interrupted");
    assertEquals(store.findById(own.id)?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: a row with no start time under this pid is a predecessor's only under another instance id", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path, {
    process: trackerProcess(undefined),
  });
  try {
    const before = serveRun("serve-before");
    const own = serveRun("serve-now");
    store.register(before);
    store.register(own);
    assertEquals(
      store.reapDeadProcessRuns("serve-now").map((r) => r.id),
      [before.id],
    );
    assertEquals(store.findById(own.id)?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: a stale row whose pid a later process holds is reaped, one whose owner still runs is kept", () => {
  using tempDb = makeTempDb();
  const otherPid = Deno.pid + 1;
  const store = new RunTrackerStore(tempDb.path, {
    process: trackerProcess("t-now", () => ({
      present: true,
      zombie: false,
      startTime: "t-later",
    })),
  });
  try {
    const reused = makeRun({ pid: otherPid, hostname: hostname() });
    const alive = makeRun({ pid: otherPid, hostname: hostname() });
    store.register(reused);
    store.register(alive);
    const db = new DatabaseSync(tempDb.path);
    const old = new Date(Date.now() - 120_000).toISOString();
    db.prepare(
      "UPDATE active_runs SET owner_start_time = ?, heartbeat_at = ? WHERE id = ?",
    ).run("t-earlier", old, reused.id);
    db.prepare(
      "UPDATE active_runs SET owner_start_time = ?, heartbeat_at = ? WHERE id = ?",
    ).run("t-later", old, alive.id);
    db.close();

    assertEquals(
      store.reapStaleRuns(90_000).map((r) => r.id),
      [reused.id],
    );
    assertEquals(store.findById(alive.id)?.status, "running");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: v11 migration adds what triggered a method run to a v10 database", () => {
  using tempDb = makeTempDb();
  const db = new DatabaseSync(tempDb.path);
  db.exec(
    `CREATE TABLE run_tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO run_tracker_meta VALUES ('schema_version', '10');
    CREATE TABLE active_runs (id TEXT PRIMARY KEY, run_kind TEXT NOT NULL,
      model_type TEXT, method_name TEXT, workflow_name TEXT,
      pid INTEGER NOT NULL, hostname TEXT NOT NULL, started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
      completed_at TEXT, cancel_reason TEXT, initiated_by TEXT,
      instance_id TEXT, definition_id TEXT, host_identity TEXT,
      auto_continued TEXT, owner_start_time TEXT);
    INSERT INTO active_runs (id, run_kind, pid, hostname, started_at,
      heartbeat_at, status)
      VALUES ('legacy', 'model_method', 1, 'h', '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z', 'running');`,
  );
  db.close();
  const store = new RunTrackerStore(tempDb.path);
  try {
    assertEquals(store.findById("legacy")?.triggeredBy, null);
    const run = ActiveRun.createModelMethodRun({
      id: crypto.randomUUID(),
      modelType: "command/shell",
      definitionId: crypto.randomUUID(),
      methodName: "execute",
      pid: Deno.pid,
      hostname: hostname(),
      triggeredBy: "manual",
    });
    store.register(run);
    assertEquals(store.findById(run.id)?.triggeredBy, "manual");
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore.register: a run started again under its id replaces the row of a launch known to be over, never one that may be live, in this process or another", () => {
  using tempDb = makeTempDb();
  const store = new RunTrackerStore(tempDb.path);
  try {
    const row = (pid: number, initiatedBy: string) =>
      ActiveRun.createWorkflowRun({
        id: "same-run",
        workflowName: "flow",
        pid,
        hostname: hostname(),
        initiatedBy,
      });
    store.register(row(Deno.pid, "first"));
    assertThrows(
      () => store.register(row(Deno.pid, "beside it")),
      RunTrackedElsewhereError,
    );
    assertEquals(store.findById("same-run")?.initiatedBy, "first");
    store.complete("same-run", "failed");
    store.register(row(Deno.pid, "second"));
    // its end was not committed, so its row runs again with no launch behind it
    store.complete("same-run", "completed");
    assertEquals(
      store.reopenCompleted("same-run", Deno.pid, hostname()),
      true,
    );
    store.register(row(Deno.pid, "third"));
    assertEquals(store.findById("same-run")?.initiatedBy, "third");
    assertThrows(
      () => store.register(row(Deno.pid, "beside it")),
      RunTrackedElsewhereError,
    );
    store.complete("same-run", "failed");
    // too high for a process id, so its process counts as gone
    store.register(row(2 ** 30, "gone"));
    store.register(row(Deno.ppid, "live"));
    assertEquals(store.findById("same-run")?.initiatedBy, "live");
    assertThrows(
      () => store.register(row(Deno.pid, "beside it")),
      RunTrackedElsewhereError,
    );
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore.register: no other process can register a run between judging its earlier row and replacing it", () => {
  using tempDb = makeTempDb();
  const row = (pid: number, initiatedBy: string) =>
    ActiveRun.createWorkflowRun({
      id: "same-run",
      workflowName: "flow",
      pid,
      hostname: hostname(),
      initiatedBy,
    });
  const outcomes: string[] = [];
  let contending = false;
  const contend = () => {
    if (!contending) return;
    const other = new DatabaseSync(tempDb.path);
    try {
      other.exec("PRAGMA busy_timeout=0");
      other.exec("BEGIN IMMEDIATE");
      other.exec("ROLLBACK");
      outcomes.push("got in");
    } catch (error) {
      outcomes.push((error as Error).message);
    } finally {
      other.close();
    }
  };
  const store = new RunTrackerStore(tempDb.path, {
    process: {
      pid: Deno.pid,
      probe: () => {
        contend();
        return { present: false, zombie: false };
      },
    },
  });
  try {
    store.register(row(Deno.ppid, "gone"));
    contending = true;
    store.register(row(Deno.pid, "second"));
    assertEquals(outcomes, ["database is locked"]);
    assertEquals(store.findById("same-run")?.initiatedBy, "second");
    // refused with the typed error, and the store still works after it
    assertThrows(
      () => store.register(row(Deno.ppid, "third")),
      RunTrackedElsewhereError,
    );
    store.complete("same-run", "completed");
    assertEquals(store.findById("same-run")?.status, "completed");
  } finally {
    store.close();
  }
});

const ABSENT_PID = 2147483647;

function localRow(id: string, pid: number): ActiveRun {
  return ActiveRun.createWorkflowRun({
    id,
    workflowName: "wf",
    pid,
    hostname: hostname(),
  });
}

/** The tracker as a process in another container of this host writes it. */
function otherContainer(dbPath: string): RunTrackerStore {
  return new RunTrackerStore(dbPath, {
    process: {
      ...trackerProcess("t-other"),
      hostIdentity: `${hostname()}#pid:[other]`,
    },
  });
}

function age(dbPath: string, id: string, ms: number): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE active_runs SET heartbeat_at = ? WHERE id = ?")
      .run(new Date(Date.now() - ms).toISOString(), id);
  } finally {
    db.close();
  }
}

Deno.test("RunTrackerStore: a live run of another container sharing this hostname is not reaped, whatever its pid says here", () => {
  using db = makeTempDb();
  const dbPath = db.path;
  const store = new RunTrackerStore(dbPath);
  const other = otherContainer(dbPath);
  try {
    const run = serveRun("other-serve");
    const cliRun = localRow("cli-run", ABSENT_PID);
    other.register(run);
    other.register(cliRun);

    for (const instanceId of [undefined, "this-serve"]) {
      assertEquals(store.findDeadProcessRuns(instanceId), []);
      assertEquals(store.reapDeadProcessRuns(instanceId), []);
      assertEquals(store.reapStaleRuns(STALE_TTL_MS, instanceId), []);
    }
    assertEquals(store.findById(run.id)?.status, "running");
    assertEquals(store.findById(cliRun.id)?.status, "running");
  } finally {
    other.close();
    store.close();
  }
});

Deno.test("RunTrackerStore: a run of another container is reaped once its heartbeat ages out, though its pid is live here", () => {
  using db = makeTempDb();
  const dbPath = db.path;
  const store = new RunTrackerStore(dbPath);
  const other = otherContainer(dbPath);
  try {
    const run = localRow("aged", Deno.ppid);
    other.register(run);
    age(dbPath, run.id, STALE_TTL_MS + 1_000);

    assertEquals(
      store.reapStaleRuns(STALE_TTL_MS).map((r) => r.id),
      [run.id],
    );
  } finally {
    other.close();
    store.close();
  }
});

Deno.test("RunTrackerStore.register: a run id live in another container still conflicts, and is replaced once it ages out", () => {
  using db = makeTempDb();
  const dbPath = db.path;
  const store = new RunTrackerStore(dbPath);
  const other = otherContainer(dbPath);
  try {
    other.register(localRow("same-id", ABSENT_PID));
    const again = localRow("same-id", Deno.pid);

    assertThrows(() => store.register(again), RunTrackedElsewhereError);
    age(dbPath, "same-id", STALE_TTL_MS + 1_000);
    store.register(again);
    assertEquals(store.findById("same-id")?.pid, Deno.pid);
  } finally {
    other.close();
    store.close();
  }
});

Deno.test("RunTrackerStore: heartbeat reaches a row reaped under its live owner until it is settled", () => {
  using db = makeTempDb();
  const dbPath = db.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(localRow("beating", Deno.pid));
    store.complete("beating", "interrupted");
    age(dbPath, "beating", STALE_TTL_MS * 2);

    store.heartbeat("beating");
    const beaten = store.findById("beating")!;
    assertEquals(beaten.heartbeatExpired(STALE_TTL_MS), false);
    assertEquals(beaten.status, "interrupted");

    store.markSettled("beating", "server_crash");
    age(dbPath, "beating", STALE_TTL_MS * 2);
    store.heartbeat("beating");
    assertEquals(
      store.findById("beating")!.heartbeatExpired(STALE_TTL_MS),
      true,
    );
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: interruptUnmoved takes all of an owner's rows or none", () => {
  using db = makeTempDb();
  const dbPath = db.path;
  const store = new RunTrackerStore(dbPath);
  try {
    store.register(localRow("a", Deno.pid));
    store.register(localRow("b", Deno.pid));
    age(dbPath, "a", 1_000);
    age(dbPath, "b", 1_000);
    const seen = store.findUnsettled();

    store.heartbeat("b");
    assertEquals(store.interruptUnmoved(seen), false);
    assertEquals(store.findById("a")?.status, "running");
    assertEquals(store.findById("b")?.status, "running");

    assertEquals(store.interruptUnmoved(store.findUnsettled()), true);
    assertEquals(store.findById("a")?.status, "interrupted");
    assertEquals(store.findUnsettled().length, 2);

    store.markSettled("a", "server_crash");
    assertEquals(store.findUnsettled().map((r) => r.id), ["b"]);
  } finally {
    store.close();
  }
});

Deno.test("RunTrackerStore: interruptUnmoved keeps when a reaped row ended, so retention still purges it", () => {
  using db = makeTempDb();
  const store = new RunTrackerStore(db.path);
  try {
    store.register(localRow("retried", Deno.pid));
    store.complete("retried", "interrupted");
    const ended = "2026-01-01T00:00:00.000Z";
    const raw = new DatabaseSync(db.path);
    raw.prepare("UPDATE active_runs SET completed_at = ?").run(ended);
    raw.close();

    assertEquals(store.interruptUnmoved(store.findUnsettled()), true);
    assertEquals(completedAtOf(db.path, "retried"), ended);
  } finally {
    store.close();
  }
});

Deno.test("seenHere: only a live process with the same wall-clock start is proven here, and stays so once it stops", () => {
  let alive = true;
  let zombie = false;
  const ranHere = seenHere((pid) => ({
    present: alive && pid === 7,
    zombie,
    startTime: "darwin-us:100",
  }));

  assertEquals(ranHere(8, "darwin-us:100"), false);
  assertEquals(ranHere(7, "darwin-us:101"), false);
  zombie = true;
  assertEquals(ranHere(7, "darwin-us:100"), false);
  zombie = false;
  assertEquals(ranHere(7, "darwin-us:100"), true);
  alive = false;
  assertEquals(ranHere(7, "darwin-us:100"), true);
  assertEquals(ranHere(7, "darwin-us:101"), false);
});

Deno.test("seenHere: a start in ticks after boot proves nothing, since machines share them", () => {
  const ranHere = seenHere(() => ({
    present: true,
    zombie: false,
    startTime: "linux-ticks:100",
  }));
  assertEquals(ranHere(1, "linux-ticks:100"), false);
});

Deno.test({
  name:
    "localOwnerLiveness: a run registered before this machine was renamed is still placed here while its process runs",
  ignore: Deno.build.os !== "darwin",
  fn: () => {
    const before = (startTime: string) =>
      ActiveRun.fromData({
        ...localRow("before-rename", Deno.pid).toData(),
        hostname: "old-name",
        ownerStartTime: startTime,
      });
    const started = localTrackerProcess().startTime!;
    const here = localOwnerLiveness();
    assertEquals(before(started).placementFrom(here), "here");
    assertEquals(before(`${started}1`).placementFrom(here), "other_host");
  },
});
