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

import { DatabaseSync } from "node:sqlite";
import { traceCarrier } from "../../domain/remote/observability.ts";
import { registerTrackedRunSource } from "../../domain/remote/run_progress.ts";

// an owner that cannot be read leaves the entry ownerless, which boot replays
function ownerOf(value: string | null): { owner?: PendingRunOwner } {
  if (value === null) return {};
  try {
    const owner = parsePendingRunOwner(JSON.parse(value));
    return owner ? { owner } : {};
  } catch {
    return {};
  }
}

function parseReceiptTrace(value: string) {
  try {
    return traceCarrier(JSON.parse(value));
  } catch {
    return undefined;
  }
}
import { dirname } from "@std/path";
import { ensureDirSync } from "@std/fs";
import { hostname } from "node:os";
import { getLogger } from "@logtape/logtape";
import {
  ActiveRun,
  type ActiveRunData,
  type ActiveRunStatus,
  type ProcessHost,
} from "../../domain/models/active_run.ts";
import {
  RunTrackedElsewhereError,
  type RunTrackerRepository,
} from "../../domain/models/run_tracker_repository.ts";
import type { OwnerLiveness } from "../../domain/workflows/orphaned_run_reaper.ts";
import {
  judgeTrackedOwner,
  type OwnerProbe,
  trackedOwnerGone,
  type TrackedOwnerRow,
} from "../../domain/models/tracked_owner.ts";
import { isProcessGone, processHostIdentity } from "../runtime/process.ts";
import { processStateOf } from "../runtime/process_ancestry.ts";

import { join } from "@std/path";

const logger = getLogger(["swamp", "persistence", "run-tracker"]);

const RUN_TRACKER_DB_NAME = "run_tracker.db";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export { STALE_TTL_MS as DEFAULT_STALE_TTL_MS } from "../../domain/models/active_run.ts";

export interface TrackerProcess {
  readonly pid: number;
  readonly startTime?: string;
  /** processHostIdentity() of this process; read when absent */
  readonly hostIdentity?: string;
  probe(pid: number): OwnerProbe;
}

/** an unreadable state falls back to the pid probe, with no start time */
function probeOwner(pid: number): OwnerProbe {
  const state = processStateOf(pid);
  if (state !== undefined) {
    return { present: true, zombie: state.zombie, startTime: state.startTime };
  }
  return { present: !isProcessGone(pid), zombie: false };
}

/**
 * a wall-clock start in microseconds names one process on any machine; ticks
 * after boot, which Linux records, repeat across machines and prove nothing. A
 * process once seen stays seen, so a cancel that stops it still settles it here
 */
export function seenHere(
  probe: (pid: number) => OwnerProbe,
): NonNullable<ProcessHost["ranHere"]> {
  const seen = new Set<string>();
  return (pid, startTime) => {
    if (!startTime.startsWith("darwin-us:")) return false;
    const process = `${pid} ${startTime}`;
    if (seen.has(process)) return true;
    const { present, zombie, startTime: found } = probe(pid);
    if (!present || zombie || found !== startTime) return false;
    seen.add(process);
    return true;
  };
}

const ranHere = seenHere(probeOwner);

let cachedTrackerProcess: TrackerProcess | undefined;

export function localTrackerProcess(): TrackerProcess {
  if (cachedTrackerProcess === undefined) {
    const startTime = processStateOf(Deno.pid)?.startTime;
    cachedTrackerProcess = {
      pid: Deno.pid,
      ...(startTime !== undefined ? { startTime } : {}),
      probe: probeOwner,
    };
  }
  return cachedTrackerProcess;
}

export function trackerOwnerGone(
  row: TrackedOwnerRow,
  instanceId?: string,
  self: TrackerProcess = localTrackerProcess(),
): boolean {
  return trackedOwnerGone(row, {
    pid: self.pid,
    probe: (pid) => self.probe(pid),
    ...(self.startTime !== undefined ? { startTime: self.startTime } : {}),
    ...(instanceId !== undefined ? { instanceId } : {}),
  });
}

/**
 * ownInstanceId only tells a predecessor's row under this pid from this
 * process's; it does not make rows local by instance id
 */
export function localOwnerLiveness(ownInstanceId?: string): OwnerLiveness {
  return {
    hostname: hostname(),
    hostIdentity: processHostIdentity(),
    ranHere,
    isDead: isProcessGone,
    ownerGone: (row) => trackerOwnerGone(row, ownInstanceId),
  };
}

/**
 * on Linux an identity without a pid namespace is only a hostname, which
 * sibling containers share, so it vouches for nothing
 */
export function namespacedHostIdentity(
  identity: string,
  os: typeof Deno.build.os,
): string | null {
  return os === "linux" && !identity.includes("#") ? null : identity;
}

const RETENTION_DAYS = 7;
/** backstop retention for an interrupted row that no path ever settles */
const UNSETTLED_RETENTION_DAYS = 90;
const SCHEMA_VERSION = 11;

/** the serve process that queued a pending run, judged before another replays it */
export interface PendingRunOwner {
  instanceId: string;
  pid: number;
  /** processHostIdentity() of the owner, which places its pid on this kernel */
  host?: string;
}

export function parsePendingRunOwner(
  value: unknown,
): PendingRunOwner | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { instanceId, pid, host } = value as Record<string, unknown>;
  if (typeof instanceId !== "string" || instanceId.length === 0) {
    return undefined;
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  return {
    instanceId,
    pid,
    ...(typeof host === "string" && host.length > 0 ? { host } : {}),
  };
}

export interface PendingRunEntry {
  id: string;
  source: "webhook" | "cron";
  workflowIdOrName: string;
  payload?: string;
  route?: string;
  traceparent?: string;
  tracestate?: string;
  createdAt: string;
  receiptTrace?: { traceparent: string; tracestate?: string };
  owner?: PendingRunOwner;
}

interface PendingRunRow {
  id: string;
  source: string;
  workflow_id_or_name: string;
  payload: string | null;
  route: string | null;
  traceparent: string | null;
  tracestate: string | null;
  created_at: string;
  receipt_trace: string | null;
  owner: string | null;
}

interface ActiveRunRow {
  id: string;
  run_kind: string;
  model_type: string | null;
  definition_id: string | null;
  method_name: string | null;
  workflow_name: string | null;
  pid: number;
  hostname: string;
  started_at: string;
  heartbeat_at: string;
  status: string;
  completed_at: string | null;
  cancel_reason: string | null;
  initiated_by: string | null;
  instance_id: string | null;
  host_identity: string | null;
  auto_continued?: string | null;
  owner_start_time?: string | null;
  triggered_by?: string | null;
}

export interface RunTrackerOptions {
  process?: TrackerProcess;
  /** holds a change that must follow the run's record until that commits */
  whenRunCommits?: (runId: string, change: () => void) => void;
}

export class RunTrackerStore implements RunTrackerRepository {
  private db: DatabaseSync;
  private readonly dbPath: string;
  private closed = false;
  /** put back to running here after their launch ended, so none is live */
  private readonly reopened = new Set<string>();
  private readonly removeObservationSource: () => void;
  private readonly process: TrackerProcess;
  private readonly whenRunCommits: NonNullable<
    RunTrackerOptions["whenRunCommits"]
  >;

  constructor(dbPath: string, options: RunTrackerOptions = {}) {
    this.whenRunCommits = options.whenRunCommits ?? ((_runId, change) => {
      change();
    });
    this.dbPath = dbPath;
    this.process = options.process ?? localTrackerProcess();
    ensureDirSync(dirname(dbPath));
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout=5000");
    this.initializeWithRetry();
    const here = this.processHost();
    this.removeObservationSource = registerTrackedRunSource(() =>
      this.findAllRunning().filter((run) =>
        run.pid === Deno.pid && run.placementFrom(here) === "here"
      )
        .map((run) => ({ runId: run.id, kind: run.runKind }))
    );
  }

  private processHost(): ProcessHost {
    return {
      hostname: hostname(),
      hostIdentity: this.process.hostIdentity ?? processHostIdentity(),
      ranHere,
    };
  }

  private initializeWithRetry(): void {
    const MAX_RETRIES = 5;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const modeRow = this.db.prepare("PRAGMA journal_mode").get() as
          | { journal_mode: string }
          | undefined;
        if (modeRow?.journal_mode !== "wal") {
          this.db.exec("PRAGMA journal_mode=WAL");
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS run_tracker_meta (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
        `);
        // Lock before reading the version: concurrent openers must not both
        // decide to add the same column from an obsolete schema snapshot.
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.migrateIfNeeded();
          this.createSchema();
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
        this.purgeOldRuns();
        return;
      } catch (error: unknown) {
        const isLock = error instanceof Error &&
          /database is (locked|busy)/i.test(error.message);
        if (isLock && attempt < MAX_RETRIES) {
          const delay = 100 * Math.pow(2, attempt) +
            Math.floor(Math.random() * 50);
          Atomics.wait(
            new Int32Array(new SharedArrayBuffer(4)),
            0,
            0,
            delay,
          );
          continue;
        }
        throw error;
      }
    }
  }

  private migrateIfNeeded(): void {
    const row = this.db.prepare(
      "SELECT value FROM run_tracker_meta WHERE key = 'schema_version'",
    ).get() as { value: string } | undefined;
    const currentVersion = row ? Number(row.value) : 0;
    if (currentVersion >= SCHEMA_VERSION) return;

    if (currentVersion < 1) {
      const tableExists = this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='active_runs'",
      ).get();
      if (tableExists) {
        const columns = this.db.prepare(
          "PRAGMA table_info(active_runs)",
        ).all() as unknown as { name: string }[];
        if (!columns.some((c) => c.name === "completed_at")) {
          this.db.exec(
            "ALTER TABLE active_runs ADD COLUMN completed_at TEXT",
          );
        }
        if (!columns.some((c) => c.name === "cancel_reason")) {
          this.db.exec(
            "ALTER TABLE active_runs ADD COLUMN cancel_reason TEXT",
          );
        }
      }
    }

    if (currentVersion < 2) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pending_runs (
          id                   TEXT PRIMARY KEY,
          source               TEXT NOT NULL,
          workflow_id_or_name  TEXT NOT NULL,
          payload              TEXT,
          route                TEXT,
          traceparent          TEXT,
          tracestate           TEXT,
          created_at           TEXT NOT NULL
        );
      `);
    }

    if (currentVersion < 3) {
      const tableExists = this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='active_runs'",
      ).get();
      if (tableExists) {
        const columns = this.db.prepare(
          "PRAGMA table_info(active_runs)",
        ).all() as unknown as { name: string }[];
        if (!columns.some((c) => c.name === "initiated_by")) {
          this.db.exec(
            "ALTER TABLE active_runs ADD COLUMN initiated_by TEXT",
          );
        }
      }
    }

    if (currentVersion < 4) {
      const tableExists = this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='active_runs'",
      ).get();
      if (tableExists) {
        const columns = this.db.prepare(
          "PRAGMA table_info(active_runs)",
        ).all() as unknown as { name: string }[];
        if (!columns.some((c) => c.name === "instance_id")) {
          this.db.exec(
            "ALTER TABLE active_runs ADD COLUMN instance_id TEXT",
          );
        }
      }
    }

    if (currentVersion < 5) {
      const tableExists = this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='active_runs'",
      ).get();
      if (tableExists) {
        const columns = this.db.prepare(
          "PRAGMA table_info(active_runs)",
        ).all() as unknown as { name: string }[];
        if (!columns.some((c) => c.name === "definition_id")) {
          this.db.exec(
            "ALTER TABLE active_runs ADD COLUMN definition_id TEXT",
          );
        }
      }
    }

    if (currentVersion < 6) {
      const columns = this.db.prepare("PRAGMA table_info(pending_runs)")
        .all() as unknown as { name: string }[];
      if (columns.length && !columns.some((c) => c.name === "receipt_trace")) {
        this.db.exec("ALTER TABLE pending_runs ADD COLUMN receipt_trace TEXT");
      }
    }

    if (currentVersion < 7) {
      const columns = this.db.prepare("PRAGMA table_info(active_runs)")
        .all() as unknown as { name: string }[];
      if (columns.length && !columns.some((c) => c.name === "host_identity")) {
        this.db.exec("ALTER TABLE active_runs ADD COLUMN host_identity TEXT");
      }
    }

    if (currentVersion < 8) {
      const columns = this.db.prepare("PRAGMA table_info(pending_runs)")
        .all() as unknown as { name: string }[];
      if (columns.length && !columns.some((c) => c.name === "owner")) {
        this.db.exec("ALTER TABLE pending_runs ADD COLUMN owner TEXT");
      }
    }

    if (currentVersion < 9) {
      const columns = this.db.prepare("PRAGMA table_info(active_runs)")
        .all() as unknown as { name: string }[];
      if (columns.length && !columns.some((c) => c.name === "auto_continued")) {
        this.db.exec("ALTER TABLE active_runs ADD COLUMN auto_continued TEXT");
      }
    }

    if (currentVersion < 10) {
      const columns = this.db.prepare("PRAGMA table_info(active_runs)")
        .all() as unknown as { name: string }[];
      if (
        columns.length && !columns.some((c) => c.name === "owner_start_time")
      ) {
        this.db.exec(
          "ALTER TABLE active_runs ADD COLUMN owner_start_time TEXT",
        );
      }
    }

    if (currentVersion < 11) {
      const columns = this.db.prepare("PRAGMA table_info(active_runs)")
        .all() as unknown as { name: string }[];
      if (columns.length && !columns.some((c) => c.name === "triggered_by")) {
        this.db.exec("ALTER TABLE active_runs ADD COLUMN triggered_by TEXT");
      }
    }
    this.db.prepare(
      "INSERT OR REPLACE INTO run_tracker_meta (key, value) VALUES ('schema_version', ?)",
    ).run(String(SCHEMA_VERSION));
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS active_runs (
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
        instance_id   TEXT,
        definition_id TEXT,
        host_identity TEXT,
        auto_continued TEXT,
        owner_start_time TEXT,
        triggered_by TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_active_runs_status
        ON active_runs(status);
      CREATE INDEX IF NOT EXISTS idx_active_runs_heartbeat
        ON active_runs(heartbeat_at);

      CREATE TABLE IF NOT EXISTS pending_runs (
        id                   TEXT PRIMARY KEY,
        source               TEXT NOT NULL,
        workflow_id_or_name  TEXT NOT NULL,
        payload              TEXT,
        route                TEXT,
        traceparent          TEXT,
        tracestate           TEXT,
        created_at           TEXT NOT NULL,
        receipt_trace        TEXT,
        owner                TEXT
      );
    `);
  }

  private purgeOldRuns(): void {
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    // an interrupted row with no reason was reaped on liveness alone and its
    // run record may still say running, so it is kept until markSettled gives a
    // reason, or for UNSETTLED_RETENTION_DAYS
    const result = this.db.prepare(
      `DELETE FROM active_runs
       WHERE status NOT IN ('running', 'suspended')
         AND completed_at IS NOT NULL AND completed_at < ?
         AND NOT (run_kind IN ('workflow', 'model_method')
                  AND status = 'interrupted' AND cancel_reason IS NULL
                  AND completed_at >= ?)`,
    ).run(daysAgo(RETENTION_DAYS), daysAgo(UNSETTLED_RETENTION_DAYS));
    if (result.changes > 0) {
      logger
        .debug`Purged ${result.changes} terminal run(s) older than ${RETENTION_DAYS} days`;
    }
  }

  register(run: ActiveRun): void {
    // one transaction, or another process could judge the same earlier row and
    // replace the launch this one just registered
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.replaceOrInsert(run);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.reopened.delete(run.id);
  }

  private replaceOrInsert(run: ActiveRun): void {
    const data = run.toData();
    // serve starts a lost run again under its id, so the row of a launch known
    // to be over is replaced; one that may be live, here or in another process
    // of this host, still conflicts
    const earlier = this.findById(data.id);
    if (earlier !== null) {
      const over = earlier.status !== "running" ||
        this.reopened.has(data.id) ||
        judgeTrackedOwner(earlier, {
            ...this.processHost(),
            ownerGone: (row) => trackerOwnerGone(row, undefined, this.process),
          }) !== "live";
      if (!over) throw new RunTrackedElsewhereError(data.id, earlier.pid);
      this.db.prepare("DELETE FROM active_runs WHERE id = ?").run(data.id);
    }
    this.db.prepare(`
      INSERT INTO active_runs
        (id, run_kind, model_type, method_name, workflow_name,
         pid, hostname, started_at, heartbeat_at, status, initiated_by, instance_id,
         definition_id, host_identity, owner_start_time, triggered_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.id,
      data.runKind,
      data.modelType,
      data.methodName,
      data.workflowName,
      data.pid,
      data.hostname,
      data.startedAt,
      data.heartbeatAt,
      data.status,
      data.initiatedBy ?? null,
      data.instanceId ?? null,
      data.definitionId ?? null,
      this.ownHostIdentity(data.hostname),
      this.ownStartTime(data.pid, data.hostname),
      data.triggeredBy ?? null,
    );
  }

  /** a row naming another host was not registered by its owner, so says nothing */
  private ownHostIdentity(rowHostname: string): string | null {
    const here = this.processHost();
    return rowHostname === here.hostname
      ? namespacedHostIdentity(here.hostIdentity, Deno.build.os)
      : null;
  }

  /** a row written for another process is never stamped with this one's */
  private ownStartTime(pid: number, rowHostname: string): string | null {
    return pid === this.process.pid && rowHostname === hostname()
      ? this.process.startTime ?? null
      : null;
  }

  heartbeat(runId: string): void {
    const now = new Date().toISOString();
    // a live owner whose row was reaped keeps beating, so it is not read as gone
    const result = this.db.prepare(`
      UPDATE active_runs SET heartbeat_at = ?
      WHERE id = ? AND (status = 'running'
        OR (status = 'interrupted' AND cancel_reason IS NULL))
    `).run(now, runId);
    if (result.changes === 0) {
      logger
        .debug`Heartbeat skipped for run ${runId} — not found or not running`;
    }
  }

  complete(runId: string, status: ActiveRunStatus, reason?: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE active_runs SET status = ?, completed_at = ?, cancel_reason = ?
      WHERE id = ? AND status IN ('running', 'suspended')
    `).run(status, now, reason ?? null, runId);
  }

  closeWithRecord(
    runId: string,
    status: ActiveRunStatus,
    reason?: string,
  ): void {
    this.whenRunCommits(runId, () => {
      if (!this.closed) {
        this.closeRow(runId, status, reason);
        return;
      }
      // a command closes its tracker before its unit of work commits
      const reopened = new RunTrackerStore(this.dbPath);
      try {
        reopened.closeRow(runId, status, reason);
      } finally {
        reopened.close();
      }
    });
  }

  private closeRow(
    runId: string,
    status: ActiveRunStatus,
    reason: string | undefined,
  ): void {
    this.db.prepare(`
      UPDATE active_runs SET status = ?, completed_at = ?, cancel_reason = ?
      WHERE id = ? AND status IN ('suspended', 'interrupted')
    `).run(status, new Date().toISOString(), reason ?? null, runId);
  }

  reopenSuspended(runId: string): void {
    this.db.prepare(`
      UPDATE active_runs
      SET status = 'suspended', completed_at = NULL, cancel_reason = NULL
      WHERE id = ? AND status IN ('cancelled', 'failed')
    `).run(runId);
  }

  /**
   * only a row owned by pid on hostname that this owner ended, never one
   * interrupted or settled by another process
   */
  reopenCompleted(runId: string, pid: number, hostname: string): boolean {
    const result = this.db.prepare(`
      UPDATE active_runs
      SET status = 'running', completed_at = NULL, cancel_reason = NULL
      WHERE id = ? AND pid = ? AND hostname = ? AND run_kind = 'workflow'
        AND status IN ('completed', 'failed', 'cancelled', 'suspended')
    `).run(runId, pid, hostname);
    if (result.changes === 0) return false;
    if (pid === this.process.pid) this.reopened.add(runId);
    return true;
  }

  /** kept for the life of the row, so history shows it after the run ends */
  markAutoContinued(runId: string, interruptReason: string): void {
    this.db.prepare(`
      UPDATE active_runs SET auto_continued = ? WHERE id = ?
    `).run(interruptReason, runId);
  }

  markSettled(runId: string, reason: string): void {
    this.db.prepare(`
      UPDATE active_runs SET cancel_reason = ?
      WHERE id = ? AND status = 'interrupted' AND cancel_reason IS NULL
    `).run(reason, runId);
  }

  recordCancelReason(runId: string, reason: string): void {
    this.db.prepare(`
      UPDATE active_runs SET cancel_reason = ?
      WHERE id = ? AND status = 'cancelled' AND cancel_reason IS NULL
    `).run(reason, runId);
  }

  interruptCancelled(runId: string, reason: string): void {
    this.db.prepare(`
      UPDATE active_runs SET status = 'interrupted', cancel_reason = ?
      WHERE id = ? AND status = 'cancelled'
    `).run(reason, runId);
  }

  reactivate(
    runId: string,
    pid: number,
    hostname: string,
    instanceId?: string,
  ): boolean {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE active_runs
      SET status = 'running', pid = ?, hostname = ?, instance_id = ?,
          host_identity = ?, owner_start_time = ?, heartbeat_at = ?,
          completed_at = NULL
      WHERE id = ?
        AND status IN ('suspended', 'failed', 'interrupted', 'cancelled')
    `).run(
      pid,
      hostname,
      instanceId ?? null,
      this.ownHostIdentity(hostname),
      this.ownStartTime(pid, hostname),
      now,
      runId,
    );
    return Number(result.changes) > 0;
  }

  findById(runId: string): ActiveRun | null {
    const row = this.db.prepare(
      "SELECT * FROM active_runs WHERE id = ?",
    ).get(runId) as ActiveRunRow | undefined;
    if (!row) return null;
    return ActiveRun.fromData(this.rowToData(row));
  }

  findAllRunning(): ActiveRun[] {
    const rows = this.db.prepare(
      "SELECT * FROM active_runs WHERE status = 'running' ORDER BY started_at DESC",
    ).all() as unknown as ActiveRunRow[];
    return rows.map((r) => ActiveRun.fromData(this.rowToData(r)));
  }

  findUnsettled(): ActiveRun[] {
    const rows = this.db.prepare(
      `SELECT * FROM active_runs WHERE status = 'running'
         OR (status = 'interrupted' AND cancel_reason IS NULL)`,
    ).all() as unknown as ActiveRunRow[];
    return rows.map((r) => ActiveRun.fromData(this.rowToData(r)));
  }

  interruptUnmoved(rows: readonly ActiveRun[]): boolean {
    const interrupt = this.db.prepare(`
      UPDATE active_runs
      SET status = 'interrupted', cancel_reason = NULL,
          completed_at = CASE status WHEN 'running' THEN ? ELSE completed_at END
      WHERE id = ? AND pid = ? AND heartbeat_at = ? AND (status = 'running'
        OR (status = 'interrupted' AND cancel_reason IS NULL))
    `);
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const all = rows.every((row) =>
        Number(
          interrupt.run(now, row.id, row.pid, row.heartbeatAt.toISOString())
            .changes,
        ) === 1
      );
      this.db.exec(all ? "COMMIT" : "ROLLBACK");
      return all;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  findStaleRuns(ttlMs: number): ActiveRun[] {
    const cutoff = new Date(Date.now() - ttlMs).toISOString();
    const rows = this.db.prepare(
      "SELECT * FROM active_runs WHERE status = 'running' AND heartbeat_at < ? ORDER BY started_at DESC",
    ).all(cutoff) as unknown as ActiveRunRow[];
    return rows.map((r) => ActiveRun.fromData(this.rowToData(r)));
  }

  findAll(): ActiveRun[] {
    const rows = this.db.prepare(
      "SELECT * FROM active_runs ORDER BY started_at DESC",
    ).all() as unknown as ActiveRunRow[];
    return rows.map((r) => ActiveRun.fromData(this.rowToData(r)));
  }

  findRecent(hours: number = 24): ActiveRun[] {
    const cutoff = new Date(
      Date.now() - hours * 60 * 60 * 1000,
    ).toISOString();
    const rows = this.db.prepare(
      "SELECT * FROM active_runs WHERE started_at > ? OR status = 'running' ORDER BY started_at DESC",
    ).all(cutoff) as unknown as ActiveRunRow[];
    return rows.map((r) => ActiveRun.fromData(this.rowToData(r)));
  }

  reapStaleRuns(
    ttlMs: number,
    instanceId?: string,
    keep: (run: ActiveRun) => boolean = () => false,
  ): ActiveRun[] {
    const here = this.processHost();
    const stale = this.findStaleRuns(ttlMs).filter((run) => !keep(run));
    const reaped: ActiveRun[] = [];

    for (const run of stale) {
      const ownInstance = instanceId !== undefined &&
        run.instanceId === instanceId;
      const pidDecides = ownInstance ||
        (!run.isOtherInstanceThan(instanceId) &&
          run.placementFrom(here) === "here");

      const shouldReap = pidDecides
        ? trackerOwnerGone(run, instanceId, this.process)
        : true;

      if (shouldReap) {
        this.complete(run.id, "interrupted");
        reaped.push(run);
      }
    }

    return reaped;
  }

  findDeadProcessRuns(instanceId?: string): ActiveRun[] {
    const here = this.processHost();
    // serve's instance id is new each start, so its own earlier rows are
    // judged by pid namespace; reapStaleRuns keeps the instance-id rule
    return this.findAllRunning().filter((run) =>
      run.placementFrom(here) === "here" &&
      (run.hostIdentity !== null || !run.isOtherInstanceThan(instanceId)) &&
      trackerOwnerGone(run, instanceId, this.process)
    );
  }

  reapDeadProcessRuns(instanceId?: string): ActiveRun[] {
    const reaped = this.findDeadProcessRuns(instanceId);
    for (const run of reaped) {
      this.complete(run.id, "interrupted");
    }
    return reaped;
  }

  enqueuePendingRun(entry: PendingRunEntry): void {
    this.db.prepare(
      `INSERT INTO pending_runs (id, source, workflow_id_or_name, payload, route, traceparent, tracestate, created_at, receipt_trace, owner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id,
      entry.source,
      entry.workflowIdOrName,
      entry.payload ?? null,
      entry.route ?? null,
      entry.traceparent ?? null,
      entry.tracestate ?? null,
      entry.createdAt,
      entry.receiptTrace ? JSON.stringify(entry.receiptTrace) : null,
      entry.owner ? JSON.stringify(entry.owner) : null,
    );
  }

  /**
   * takes the run only from the owner the caller read, so two processes that
   * judged the same gone owner cannot both replay it
   */
  claimPendingRun(
    id: string,
    owner: PendingRunOwner,
    expectedInstanceId: string | undefined,
  ): boolean {
    const result = this.db.prepare(
      // an owner that does not parse was read as none, so it matches none
      `UPDATE pending_runs SET owner = ?
       WHERE id = ? AND CASE
         WHEN owner IS NULL OR NOT json_valid(owner) THEN ? IS NULL
         ELSE json_extract(owner, '$.instanceId') IS ?
       END`,
    ).run(
      JSON.stringify(owner),
      id,
      expectedInstanceId ?? null,
      expectedInstanceId ?? null,
    );
    return Number(result.changes) === 1;
  }

  deletePendingRun(id: string): void {
    this.db.prepare("DELETE FROM pending_runs WHERE id = ?").run(id);
  }

  scrubPendingRunHeaders(
    isSensitive: (header: string) => boolean,
  ): number {
    const rows = this.db.prepare(
      "SELECT id, payload FROM pending_runs WHERE payload IS NOT NULL",
    ).all() as unknown as { id: string; payload: string }[];
    let scrubbed = 0;
    const update = this.db.prepare(
      "UPDATE pending_runs SET payload = ? WHERE id = ?",
    );
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload);
        if (
          !parsed || typeof parsed !== "object" ||
          typeof parsed.headers !== "object" || parsed.headers === null
        ) continue;
        const headers = parsed.headers as Record<string, string>;
        let changed = false;
        for (const name of Object.keys(headers)) {
          if (isSensitive(name)) {
            delete headers[name];
            changed = true;
          }
        }
        if (changed) {
          update.run(JSON.stringify(parsed), row.id);
          scrubbed++;
        }
      } catch {
        // Corrupt payload — leave it for replay to discard
      }
    }
    return scrubbed;
  }

  findAllPendingRuns(): PendingRunEntry[] {
    const rows = this.db.prepare(
      "SELECT * FROM pending_runs ORDER BY created_at ASC",
    ).all() as unknown as PendingRunRow[];
    return rows.map((r) => ({
      id: r.id,
      source: r.source as "webhook" | "cron",
      workflowIdOrName: r.workflow_id_or_name,
      payload: r.payload ?? undefined,
      route: r.route ?? undefined,
      traceparent: r.traceparent ?? undefined,
      tracestate: r.tracestate ?? undefined,
      createdAt: r.created_at,
      ...(r.receipt_trace
        ? { receiptTrace: parseReceiptTrace(r.receipt_trace) }
        : {}),
      ...ownerOf(r.owner),
    }));
  }

  close(): void {
    this.removeObservationSource();
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  static fromSwampDir(
    swampDir: string,
    options: RunTrackerOptions = {},
  ): RunTrackerStore {
    return new RunTrackerStore(join(swampDir, RUN_TRACKER_DB_NAME), options);
  }

  private rowToData(row: ActiveRunRow): ActiveRunData {
    return {
      id: row.id,
      runKind: row.run_kind as ActiveRunData["runKind"],
      modelType: row.model_type,
      definitionId: row.definition_id,
      methodName: row.method_name,
      workflowName: row.workflow_name,
      pid: row.pid,
      hostname: row.hostname,
      startedAt: row.started_at,
      heartbeatAt: row.heartbeat_at,
      status: row.status as ActiveRunStatus,
      initiatedBy: row.initiated_by,
      instanceId: row.instance_id ?? undefined,
      settled: row.status === "interrupted" && row.cancel_reason !== null,
      cancelReason: row.cancel_reason,
      hostIdentity: row.host_identity,
      autoContinuedFrom: row.auto_continued ?? null,
      ownerStartTime: row.owner_start_time ?? null,
      triggeredBy: row.triggered_by ?? null,
    };
  }
}
