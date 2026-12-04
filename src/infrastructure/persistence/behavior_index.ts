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
import { dirname, join } from "@std/path";
import { getLogger } from "@logtape/logtape";
import {
  type BehaviorSummary,
  behaviorSummaryFromData,
  behaviorSummaryToData,
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import { useWalJournal } from "./sqlite_wal.ts";
import type { RecordFingerprint } from "./workflow_run_index.ts";

const logger = getLogger(["behavior-index"]);

export const BEHAVIOR_INDEX_VERSION = 1;

// a dropped write costs only a re-parse on the next search, so a search never
// waits long for another one
const DEFAULT_BUSY_TIMEOUT_MS = 1_000;

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_CORRUPT = 11;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;

// exec() errors carry no errcode, only SQLite's fixed message
const CORRUPT_MESSAGES = [
  "database disk image is malformed",
  "file is not a database",
];
const UNWRITABLE_MESSAGES = [
  "attempt to write a readonly database",
  "unable to open database file",
];

const SIDE_FILES = ["-wal", "-shm", ""];

export function behaviorIndexPath(dataDir: string): string {
  return join(dataDir, "behavior-index", `v${BEHAVIOR_INDEX_VERSION}.db`);
}

export type BehaviorIndexUnavailableReason =
  | "unwritable"
  | "newer"
  | "corrupt"
  | "busy"
  | "failed";

export type BehaviorIndexOpenResult =
  | { readonly status: "open"; readonly index: BehaviorIndex }
  | {
    readonly status: "unavailable";
    readonly reason: BehaviorIndexUnavailableReason;
  };

export type BehaviorIndexWrite =
  | { readonly written: true }
  | {
    readonly written: false;
    readonly reason: "busy" | "corrupt" | "closed" | "failed";
  };

/** the fingerprint read back is untrusted: check it with fingerprintMatches */
export interface BehaviorIndexRow {
  readonly fingerprint: unknown;
  readonly summary: BehaviorSummary;
}

export interface BehaviorIndexEntry {
  readonly definitionFile: string;
  readonly fingerprint: RecordFingerprint;
  readonly summary: BehaviorSummary;
}

export interface BehaviorIndexOptions {
  readonly busyTimeoutMs?: number;
}

type Attempt =
  | BehaviorIndexOpenResult
  | { readonly status: "corrupt" };

function errcodeOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { errcode?: unknown }).errcode;
  // extended result codes keep the primary code in the low byte
  return typeof code === "number" ? code & 0xff : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCorrupt(error: unknown): boolean {
  const code = errcodeOf(error);
  if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) return true;
  const message = messageOf(error);
  return CORRUPT_MESSAGES.some((m) => message.includes(m));
}

function isBusy(error: unknown): boolean {
  const code = errcodeOf(error);
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return true;
  return /database is (locked|busy)/i.test(messageOf(error));
}

function unavailableReason(error: unknown): BehaviorIndexUnavailableReason {
  if (
    error instanceof Deno.errors.PermissionDenied ||
    error instanceof Deno.errors.NotCapable
  ) {
    return "unwritable";
  }
  const code = errcodeOf(error);
  if (code === SQLITE_READONLY || code === SQLITE_CANTOPEN) {
    return "unwritable";
  }
  const message = messageOf(error);
  if (UNWRITABLE_MESSAGES.some((m) => message.includes(m))) {
    return "unwritable";
  }
  return isBusy(error) ? "busy" : "failed";
}

function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    db?.close();
  } catch {
    // already closed
  }
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // SQLite already rolled back on the failure
  }
}

/** SQLite gives -wal and -shm the main file's mode, so they inherit 0600 */
function prepareFile(path: string): void {
  Deno.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    Deno.openSync(path, { createNew: true, write: true, mode: 0o600 })
      .close();
    return;
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  // SQLite opens a file it cannot write read-only and still begins write
  // transactions on it, failing only at the first write
  Deno.openSync(path, { write: true }).close();
  if (Deno.build.os === "windows") return;
  const mode = (Deno.statSync(path).mode ?? 0) & 0o777;
  // tightens only: a read-only file stays read-only and reports unwritable
  if (mode !== (mode & 0o600)) Deno.chmodSync(path, mode & 0o600);
}

/**
 * an earlier aside is replaced, so asides never pile up; side files move before
 * the main file, so a failed move never leaves an old WAL beside a fresh file
 */
function moveAside(path: string): boolean {
  const aside = `${path}.corrupt`;
  try {
    for (const suffix of SIDE_FILES) {
      try {
        Deno.removeSync(aside + suffix);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    for (const suffix of SIDE_FILES) {
      try {
        Deno.renameSync(path + suffix, aside + suffix);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    return true;
  } catch (error) {
    logger.debug`Cannot move the corrupt behavior index aside: ${
      messageOf(error)
    }`;
    return false;
  }
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as
    | { user_version: number }
    | undefined;
  return row?.user_version ?? 0;
}

/**
 * the version is read before any lock, since WAL reads never wait: a newer
 * index is seen even while another process writes, and a current one opens
 * without queuing behind a writer
 */
function prepareSchema(db: DatabaseSync): "ready" | "newer" {
  const seen = readUserVersion(db);
  if (seen > BEHAVIOR_INDEX_VERSION) return "newer";
  if (seen === BEHAVIOR_INDEX_VERSION) return "ready";
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    // another process is likely building the same schema; operations answer
    // as misses until it commits
    if (isBusy(error)) return "ready";
    throw error;
  }
  try {
    const version = readUserVersion(db);
    if (version > BEHAVIOR_INDEX_VERSION) {
      db.exec("ROLLBACK");
      return "newer";
    }
    if (version < BEHAVIOR_INDEX_VERSION) {
      // a rowid table, so a later FTS5 external-content table can join on it
      db.exec(`
        DROP TABLE IF EXISTS behavior_rows;
        CREATE TABLE behavior_rows (
          workspace_folder TEXT NOT NULL,
          definition_file  TEXT NOT NULL,
          fingerprint      TEXT NOT NULL,
          summary          TEXT NOT NULL,
          PRIMARY KEY (workspace_folder, definition_file)
        );
        PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION};
      `);
    }
    db.exec("COMMIT");
    return "ready";
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

function storedSummary(summary: BehaviorSummary): string {
  // the registry owns the workspace name, which changes without the files
  const { workspace: _workspace, ...data } = behaviorSummaryToData(summary);
  return JSON.stringify(data);
}

function storedFingerprint(fingerprint: RecordFingerprint): string {
  return JSON.stringify({
    mtimeMs: fingerprint.mtimeMs,
    size: fingerprint.size,
    ...(fingerprint.ctimeMs !== undefined
      ? { ctimeMs: fingerprint.ctimeMs }
      : {}),
    ...(fingerprint.ino !== undefined ? { ino: fingerprint.ino } : {}),
  });
}

// SQLite text cuts at NUL and replaces lone surrogates, so two keys could
// share a row; JSON escapes both, and keeps distinct strings distinct
function storedKey(value: string): string {
  return JSON.stringify(value);
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A cache of behavior summaries across workspaces; the YAML definitions stay
 * the only truth. Every operation answers a failure as a miss, never a throw.
 */
export class BehaviorIndex implements Disposable {
  #db: DatabaseSync | undefined;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /**
   * never throws, and is the only place that heals; an operation meeting
   * corruption only closes its handle. Known limit: another process's handle
   * on a file moved aside deletes the new file's -wal and -shm when it closes
   */
  static open(
    path: string,
    options: BehaviorIndexOptions = {},
  ): BehaviorIndexOpenResult {
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    const first = BehaviorIndex.#attempt(path, busyTimeoutMs);
    if (first.status !== "corrupt") return first;
    logger.debug`Behavior index ${path} is corrupt; moving it aside`;
    if (!moveAside(path)) return { status: "unavailable", reason: "corrupt" };
    const second = BehaviorIndex.#attempt(path, busyTimeoutMs);
    return second.status === "corrupt"
      ? { status: "unavailable", reason: "corrupt" }
      : second;
  }

  static #attempt(path: string, busyTimeoutMs: number): Attempt {
    let db: DatabaseSync | undefined;
    try {
      prepareFile(path);
      db = new DatabaseSync(path);
      db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}`);
      useWalJournal(db);
      db.exec("PRAGMA synchronous=NORMAL");
      if (prepareSchema(db) === "newer") {
        db.close();
        return { status: "unavailable", reason: "newer" };
      }
      return { status: "open", index: new BehaviorIndex(db) };
    } catch (error) {
      closeQuietly(db);
      if (isCorrupt(error)) return { status: "corrupt" };
      const reason = unavailableReason(error);
      logger.debug`Behavior index ${path} is unavailable (${reason}): ${
        messageOf(error)
      }`;
      return { status: "unavailable", reason };
    }
  }

  get isOpen(): boolean {
    return this.#db !== undefined;
  }

  /** a row whose stored summary does not parse is left out */
  rowsFor(workspace: BehaviorWorkspace): Map<string, BehaviorIndexRow> {
    const rows = new Map<string, BehaviorIndexRow>();
    this.#read((db) => {
      const found = db.prepare(
        "SELECT definition_file, fingerprint, summary FROM behavior_rows WHERE workspace_folder = ?",
      ).all(storedKey(workspace.folder));
      for (const row of found) {
        const file = parseJson(row.definition_file);
        const summary = behaviorSummaryFromData(parseJson(row.summary));
        if (summary === undefined || typeof file !== "string") continue;
        rows.set(file, {
          fingerprint: parseJson(row.fingerprint),
          summary: createBehaviorSummary({ ...summary, workspace }),
        });
      }
    });
    return rows;
  }

  workspaceFolders(): string[] {
    const folders: string[] = [];
    this.#read((db) => {
      const found = db.prepare(
        "SELECT DISTINCT workspace_folder FROM behavior_rows",
      ).all();
      for (const row of found) {
        const folder = parseJson(row.workspace_folder);
        if (typeof folder === "string") folders.push(folder);
      }
    });
    return folders.sort();
  }

  upsert(
    workspaceFolder: string,
    entries: readonly BehaviorIndexEntry[],
  ): BehaviorIndexWrite {
    return this.#write((db) => {
      const statement = db.prepare(`
        INSERT INTO behavior_rows
          (workspace_folder, definition_file, fingerprint, summary)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (workspace_folder, definition_file) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          summary = excluded.summary
      `);
      for (const entry of entries) {
        statement.run(
          storedKey(workspaceFolder),
          storedKey(entry.definitionFile),
          storedFingerprint(entry.fingerprint),
          storedSummary(entry.summary),
        );
      }
    });
  }

  deleteFiles(
    workspaceFolder: string,
    definitionFiles: readonly string[],
  ): BehaviorIndexWrite {
    return this.#write((db) => {
      const statement = db.prepare(
        "DELETE FROM behavior_rows WHERE workspace_folder = ? AND definition_file = ?",
      );
      for (const file of definitionFiles) {
        statement.run(storedKey(workspaceFolder), storedKey(file));
      }
    });
  }

  deleteWorkspace(workspaceFolder: string): BehaviorIndexWrite {
    return this.#write((db) => {
      db.prepare("DELETE FROM behavior_rows WHERE workspace_folder = ?")
        .run(storedKey(workspaceFolder));
    });
  }

  close(): void {
    closeQuietly(this.#db);
    this.#db = undefined;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #read(fn: (db: DatabaseSync) => void): void {
    const db = this.#db;
    if (db === undefined) return;
    try {
      fn(db);
    } catch (error) {
      this.#failed(error);
    }
  }

  #write(fn: (db: DatabaseSync) => void): BehaviorIndexWrite {
    const db = this.#db;
    if (db === undefined) return { written: false, reason: "closed" };
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      return { written: false, reason: this.#failed(error) };
    }
    try {
      fn(db);
      db.exec("COMMIT");
      return { written: true };
    } catch (error) {
      rollbackQuietly(db);
      return { written: false, reason: this.#failed(error) };
    }
  }

  /** a corrupt file is left for the next open to heal; this handle closes */
  #failed(error: unknown): "busy" | "corrupt" | "failed" {
    const reason = isCorrupt(error)
      ? "corrupt"
      : isBusy(error)
      ? "busy"
      : "failed";
    logger.debug`Behavior index operation answered as a miss (${reason}): ${
      messageOf(error)
    }`;
    if (reason === "corrupt") this.close();
    return reason;
  }
}
