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
import { basename, dirname, join, resolve } from "@std/path";
import { getLogger } from "@logtape/logtape";
import {
  type BehaviorSummary,
  behaviorSummaryFromData,
  behaviorSummaryToData,
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import type { BehaviorQuery } from "../../domain/models/behavior_query.ts";
import type { WorkflowQuery } from "../../domain/workflows/workflow_query.ts";
import {
  createWorkflowSummary,
  type WorkflowSummary,
  workflowSummaryFromData,
  workflowSummaryToData,
} from "../../domain/workflows/workflow_summary.ts";
import {
  behaviorFtsExpression,
  behaviorIndexedText,
  workflowFtsExpression,
  workflowIndexedReferences,
  workflowIndexedText,
  workflowUsesLookups,
} from "./behavior_index_text.ts";
import { useWalJournal } from "./sqlite_wal.ts";
import type { RecordFingerprint } from "./workflow_run_index.ts";

const logger = getLogger(["behavior-index"]);

// rows hold parsed summaries, so a change to how a definition or workflow file
// parses into one needs a new version, or old rows keep answering with the old parse
export const BEHAVIOR_INDEX_VERSION = 3;

/** fixed when the file is built, so it never changes under an open handle */
export type BehaviorIndexTextMatch = "fts5" | "plain";

const TEXT_MATCH_KEY = "text_match";

// a dropped write costs only a re-parse on the next search, so a search never
// waits long for another one
const DEFAULT_BUSY_TIMEOUT_MS = 1_000;
const MAX_BUSY_TIMEOUT_MS = 60_000;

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
  "read-only file system",
];

// -journal too: a crash before the switch to WAL can leave a rollback journal
const SIDE_FILES = ["-journal", "-wal", "-shm", ""];

const MAX_LINK_HOPS = 40;

// one name across stored-form versions, so swamp versions sharing a data dir
// share one file and user_version decides which of them may use it
export function behaviorIndexPath(dataDir: string): string {
  return join(dataDir, "behavior-index", "index.db");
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
    readonly reason: "busy" | "corrupt" | "closed" | "changed" | "failed";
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

/** the fingerprint read back is untrusted: check it with fingerprintMatches */
export interface WorkflowIndexRow {
  readonly fingerprint: unknown;
  readonly summary: WorkflowSummary;
  /** the file was read as an extension workflow, which needs a top-level jobs key */
  readonly requireJobs: boolean;
}

export interface WorkflowIndexEntry {
  readonly workflowFile: string;
  readonly fingerprint: RecordFingerprint;
  readonly summary: WorkflowSummary;
  readonly requireJobs: boolean;
}

export interface BehaviorIndexOptions {
  readonly busyTimeoutMs?: number;
  /** false builds as if the FTS5 table could not be created */
  readonly fullTextSearch?: boolean;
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
  const message = messageOf(error).toLowerCase();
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

interface IndexLocation {
  readonly dir: string;
  readonly file: string;
}

/**
 * SQLite here cannot open a database through any symlink in its path, so the
 * index opens on canonical paths and works as its target does
 */
function resolveLocation(path: string): IndexLocation {
  // only the index's own directory is private; a data dir made here keeps the
  // default mode other swamp code expects
  Deno.mkdirSync(dirname(dirname(path)), { recursive: true });
  try {
    Deno.mkdirSync(dirname(path), { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  const dir = Deno.realPathSync(dirname(path));
  let file = join(dir, basename(path));
  // a linked file is followed by its target path, not realPath, so a target
  // moved aside by a heal is built again where the link points
  for (let hops = 0; hops < MAX_LINK_HOPS; hops++) {
    try {
      if (!Deno.lstatSync(file).isSymlink) break;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) break;
      throw error;
    }
    const target = resolve(dirname(file), Deno.readLinkSync(file));
    file = join(Deno.realPathSync(dirname(target)), basename(target));
  }
  return { dir, file };
}

/** SQLite gives -wal and -shm the main file's mode, so they inherit 0600 */
function prepareFile({ dir, file: path }: IndexLocation): void {
  if (Deno.build.os !== "windows") {
    const dirMode = (Deno.statSync(dir).mode ?? 0) & 0o777;
    if (dirMode !== (dirMode & 0o700)) Deno.chmodSync(dir, dirMode & 0o700);
  }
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
  // tightens only, like the directory: a read-only file stays read-only and
  // reports unwritable
  if (mode !== (mode & 0o600)) Deno.chmodSync(path, mode & 0o600);
}

/**
 * an earlier aside is replaced, so asides never pile up; side files move before
 * the main file, so a failed rename never leaves an old WAL beside a fresh file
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

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name) !== undefined;
}

const ROW_TABLES = [
  "behavior_rows",
  "behavior_meta",
  "workflow_rows",
  "workflow_references",
];
const TEXT_TABLES = ["behavior_text", "workflow_text"];

/** undefined unless the recorded mode and the tables agree */
function readTextMatch(db: DatabaseSync): BehaviorIndexTextMatch | undefined {
  if (!ROW_TABLES.every((table) => hasTable(db, table))) return undefined;
  const row = db.prepare("SELECT value FROM behavior_meta WHERE key = ?")
    .get(TEXT_MATCH_KEY);
  const texts = TEXT_TABLES.filter((table) => hasTable(db, table)).length;
  if (row?.value === "fts5" && texts === TEXT_TABLES.length) return "fts5";
  if (row?.value === "plain" && texts === 0) return "plain";
  return undefined;
}

function createTextTable(db: DatabaseSync, fullTextSearch: boolean): boolean {
  if (!fullTextSearch) return false;
  try {
    // case_sensitive 1: the text is lowercased by toLowerCase before it is
    // stored, and FTS5 must not fold it again
    db.exec(`
      CREATE VIRTUAL TABLE behavior_text USING fts5(
        id, name, type, description, tags,
        tokenize = 'trigram case_sensitive 1',
        content = '',
        contentless_delete = 1
      );
      CREATE VIRTUAL TABLE workflow_text USING fts5(
        id, name, description, tags,
        tokenize = 'trigram case_sensitive 1',
        content = '',
        contentless_delete = 1
      );
    `);
    return true;
  } catch (error) {
    if (isCorrupt(error) || isBusy(error)) throw error;
    logger.debug`Behavior index matches without FTS5: ${messageOf(error)}`;
    // one mode covers both kinds, so a text table made before the failure goes
    db.exec(`
      DROP TABLE IF EXISTS behavior_text;
      DROP TABLE IF EXISTS workflow_text;
    `);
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
function prepareSchema(
  db: DatabaseSync,
  fullTextSearch: boolean,
): BehaviorIndexTextMatch | "newer" | "busy" {
  const seen = readUserVersion(db);
  if (seen > BEHAVIOR_INDEX_VERSION) return "newer";
  if (seen === BEHAVIOR_INDEX_VERSION) {
    const textMatch = readTextMatch(db);
    if (textMatch !== undefined) return textMatch;
  }
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    // another process is building or migrating the schema, maybe to a newer
    // version, so this process searches live rather than write into it
    if (isBusy(error)) return "busy";
    throw error;
  }
  try {
    const version = readUserVersion(db);
    if (version > BEHAVIOR_INDEX_VERSION) {
      db.exec("ROLLBACK");
      return "newer";
    }
    let textMatch = version === BEHAVIOR_INDEX_VERSION
      ? readTextMatch(db)
      : undefined;
    if (textMatch === undefined) {
      // an explicit rowid, which VACUUM keeps, since text and reference
      // rows are joined to these by rowid
      db.exec(`
        DROP TABLE IF EXISTS behavior_text;
        DROP TABLE IF EXISTS behavior_meta;
        DROP TABLE IF EXISTS behavior_rows;
        DROP TABLE IF EXISTS workflow_text;
        DROP TABLE IF EXISTS workflow_references;
        DROP TABLE IF EXISTS workflow_rows;
        CREATE TABLE behavior_rows (
          id               INTEGER PRIMARY KEY,
          workspace_folder TEXT NOT NULL,
          definition_file  TEXT NOT NULL,
          fingerprint      TEXT NOT NULL,
          summary          TEXT NOT NULL,
          UNIQUE (workspace_folder, definition_file)
        );
        CREATE TABLE behavior_meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE workflow_rows (
          id               INTEGER PRIMARY KEY,
          workspace_folder TEXT NOT NULL,
          workflow_file    TEXT NOT NULL,
          fingerprint      TEXT NOT NULL,
          summary          TEXT NOT NULL,
          require_jobs     INTEGER NOT NULL,
          UNIQUE (workspace_folder, workflow_file)
        );
        CREATE TABLE workflow_references (
          row_id INTEGER NOT NULL,
          kind   TEXT NOT NULL,
          value  TEXT NOT NULL
        );
        CREATE INDEX workflow_references_value
          ON workflow_references (kind, value);
        CREATE INDEX workflow_references_row ON workflow_references (row_id);
      `);
      textMatch = createTextTable(db, fullTextSearch) ? "fts5" : "plain";
      db.prepare("INSERT INTO behavior_meta (key, value) VALUES (?, ?)")
        .run(TEXT_MATCH_KEY, textMatch);
      db.exec(`PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION}`);
    }
    db.exec("COMMIT");
    return textMatch;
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

function storedWorkflowSummary(summary: WorkflowSummary): string {
  const { workspace: _workspace, ...data } = workflowSummaryToData(summary);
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

function collectRows(
  found: readonly Record<string, unknown>[],
  workspace: BehaviorWorkspace,
  rows: Map<string, BehaviorIndexRow>,
): void {
  for (const row of found) {
    const file = parseJson(row.definition_file);
    const summary = behaviorSummaryFromData(parseJson(row.summary));
    if (summary === undefined || typeof file !== "string") continue;
    rows.set(file, {
      fingerprint: parseJson(row.fingerprint),
      summary: createBehaviorSummary({ ...summary, workspace }),
    });
  }
}

function collectWorkflowRows(
  found: readonly Record<string, unknown>[],
  workspace: BehaviorWorkspace,
  rows: Map<string, WorkflowIndexRow>,
): void {
  for (const row of found) {
    const file = parseJson(row.workflow_file);
    const summary = workflowSummaryFromData(parseJson(row.summary));
    if (summary === undefined || typeof file !== "string") continue;
    rows.set(file, {
      fingerprint: parseJson(row.fingerprint),
      summary: createWorkflowSummary({ ...summary, workspace }),
      requireJobs: row.require_jobs === 1,
    });
  }
}

/**
 * A cache of behavior and workflow summaries across workspaces; the YAML files
 * stay the only truth. Every operation answers a failure as a miss, never a throw.
 */
export class BehaviorIndex implements Disposable {
  #db: DatabaseSync | undefined;
  readonly #path: string;
  readonly #textMatch: BehaviorIndexTextMatch;

  private constructor(
    db: DatabaseSync,
    path: string,
    textMatch: BehaviorIndexTextMatch,
  ) {
    this.#db = db;
    this.#path = path;
    this.#textMatch = textMatch;
  }

  /**
   * never throws; it reads only the header, the schema page and the mode row,
   * so corruption deeper in the file is healed by the operation that meets it
   */
  static open(
    path: string,
    options: BehaviorIndexOptions = {},
  ): BehaviorIndexOpenResult {
    const requested = options.busyTimeoutMs;
    const busyTimeoutMs = requested !== undefined && Number.isFinite(requested)
      ? Math.min(MAX_BUSY_TIMEOUT_MS, Math.max(0, Math.floor(requested)))
      : DEFAULT_BUSY_TIMEOUT_MS;
    let location: IndexLocation;
    try {
      location = resolveLocation(path);
    } catch (error) {
      const reason = unavailableReason(error);
      logger.debug`Behavior index ${path} is unavailable (${reason}): ${
        messageOf(error)
      }`;
      return { status: "unavailable", reason };
    }
    const fullTextSearch = options.fullTextSearch ?? true;
    const first = BehaviorIndex.#attempt(
      location,
      busyTimeoutMs,
      fullTextSearch,
    );
    if (first.status !== "corrupt") return first;
    logger.debug`Behavior index ${location.file} is corrupt; moving it aside`;
    if (!moveAside(location.file)) {
      return { status: "unavailable", reason: "corrupt" };
    }
    const second = BehaviorIndex.#attempt(
      location,
      busyTimeoutMs,
      fullTextSearch,
    );
    return second.status === "corrupt"
      ? { status: "unavailable", reason: "corrupt" }
      : second;
  }

  static #attempt(
    location: IndexLocation,
    busyTimeoutMs: number,
    fullTextSearch: boolean,
  ): Attempt {
    const path = location.file;
    let db: DatabaseSync | undefined;
    try {
      prepareFile(location);
      db = new DatabaseSync(path);
      db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
      // before the WAL switch, which parses the schema: a newer swamp's schema
      // may not parse here, and must not read as corrupt
      if (readUserVersion(db) > BEHAVIOR_INDEX_VERSION) {
        closeQuietly(db);
        return { status: "unavailable", reason: "newer" };
      }
      useWalJournal(db);
      db.exec("PRAGMA synchronous=NORMAL");
      const schema = prepareSchema(db, fullTextSearch);
      if (schema === "newer" || schema === "busy") {
        closeQuietly(db);
        return { status: "unavailable", reason: schema };
      }
      if (schema === "fts5") {
        // a file built with FTS5 must be written with it, or its text table
        // would miss rows; a process that cannot is searched live instead
        if (!fullTextSearch) {
          closeQuietly(db);
          return { status: "unavailable", reason: "failed" };
        }
        db.prepare("SELECT rowid FROM behavior_text WHERE 0").all();
        db.prepare("SELECT rowid FROM workflow_text WHERE 0").all();
      }
      return { status: "open", index: new BehaviorIndex(db, path, schema) };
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

  get textMatch(): BehaviorIndexTextMatch {
    return this.#textMatch;
  }

  /** a row whose stored key or summary does not parse is left out */
  rowsFor(workspace: BehaviorWorkspace): Map<string, BehaviorIndexRow> {
    const rows = new Map<string, BehaviorIndexRow>();
    this.#read((db) => {
      const found = db.prepare(
        "SELECT definition_file, fingerprint, summary FROM behavior_rows WHERE workspace_folder = ?",
      ).all(storedKey(workspace.folder));
      collectRows(found, workspace, rows);
    });
    return rows;
  }

  /**
   * By workspace folder, every row matchBehavior would accept, and maybe more:
   * matchBehavior has the final say. Undefined when the index cannot answer,
   * since an empty map means that nothing matches.
   */
  candidatesFor(
    workspaces: readonly BehaviorWorkspace[],
    query: BehaviorQuery,
  ): Map<string, Map<string, BehaviorIndexRow>> | undefined {
    const expression = this.#textMatch === "fts5"
      ? behaviorFtsExpression(query)
      : undefined;
    const byKey = new Map<string, {
      workspace: BehaviorWorkspace;
      rows: Map<string, BehaviorIndexRow>;
    }>();
    for (const workspace of workspaces) {
      byKey.set(storedKey(workspace.folder), { workspace, rows: new Map() });
    }
    const completed = this.#read((db) => {
      const folders = JSON.stringify([...byKey.keys()]);
      // one statement, so FTS5 matches once however many workspaces it serves
      const found = expression === undefined
        ? db.prepare(`
          SELECT workspace_folder, definition_file, fingerprint, summary
          FROM behavior_rows
          WHERE workspace_folder IN (SELECT value FROM json_each(?))
        `).all(folders)
        : db.prepare(`
          SELECT workspace_folder, definition_file, fingerprint, summary
          FROM behavior_rows
          WHERE workspace_folder IN (SELECT value FROM json_each(?))
            AND id IN (SELECT rowid FROM behavior_text WHERE behavior_text MATCH ?)
        `).all(folders, expression);
      for (const row of found) {
        const target = byKey.get(String(row.workspace_folder));
        if (target !== undefined) {
          collectRows([row], target.workspace, target.rows);
        }
      }
    });
    if (!completed) return undefined;
    return new Map(
      [...byKey.values()].map((
        { workspace, rows },
      ) => [workspace.folder, rows]),
    );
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
    if (entries.length === 0) return { written: true };
    return this.#write((db) => {
      const statement = db.prepare(`
        INSERT INTO behavior_rows
          (workspace_folder, definition_file, fingerprint, summary)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (workspace_folder, definition_file) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          summary = excluded.summary
        RETURNING id
      `);
      const text = this.#textMatch === "fts5"
        ? {
          remove: db.prepare("DELETE FROM behavior_text WHERE rowid = ?"),
          insert: db.prepare(`
            INSERT INTO behavior_text (rowid, id, name, type, description, tags)
            VALUES (?, ?, ?, ?, ?, ?)
          `),
        }
        : undefined;
      for (const entry of entries) {
        const row = statement.get(
          storedKey(workspaceFolder),
          storedKey(entry.definitionFile),
          storedFingerprint(entry.fingerprint),
          storedSummary(entry.summary),
        );
        if (text === undefined) continue;
        const id = row?.id;
        if (typeof id !== "number") throw new Error("upsert returned no id");
        const indexed = behaviorIndexedText(entry.summary);
        text.remove.run(id);
        text.insert.run(
          id,
          indexed.id,
          indexed.name,
          indexed.type,
          indexed.description,
          indexed.tags,
        );
      }
    });
  }

  deleteFiles(
    workspaceFolder: string,
    definitionFiles: readonly string[],
  ): BehaviorIndexWrite {
    if (definitionFiles.length === 0) return { written: true };
    return this.#write((db) => {
      const where = "workspace_folder = ? AND definition_file = ?";
      const text = this.#textMatch === "fts5"
        ? db.prepare(
          `DELETE FROM behavior_text WHERE rowid IN (SELECT id FROM behavior_rows WHERE ${where})`,
        )
        : undefined;
      const statement = db.prepare(`DELETE FROM behavior_rows WHERE ${where}`);
      for (const file of definitionFiles) {
        text?.run(storedKey(workspaceFolder), storedKey(file));
        statement.run(storedKey(workspaceFolder), storedKey(file));
      }
    });
  }

  deleteWorkspace(workspaceFolder: string): BehaviorIndexWrite {
    return this.#write((db) => {
      if (this.#textMatch === "fts5") {
        db.prepare(
          "DELETE FROM behavior_text WHERE rowid IN (SELECT id FROM behavior_rows WHERE workspace_folder = ?)",
        ).run(storedKey(workspaceFolder));
      }
      db.prepare("DELETE FROM behavior_rows WHERE workspace_folder = ?")
        .run(storedKey(workspaceFolder));
    });
  }

  /** a row whose stored key or summary does not parse is left out */
  workflowRowsFor(workspace: BehaviorWorkspace): Map<string, WorkflowIndexRow> {
    const rows = new Map<string, WorkflowIndexRow>();
    this.#read((db) => {
      const found = db.prepare(
        "SELECT workflow_file, fingerprint, summary, require_jobs FROM workflow_rows WHERE workspace_folder = ?",
      ).all(storedKey(workspace.folder));
      collectWorkflowRows(found, workspace, rows);
    });
    return rows;
  }

  /**
   * By workspace folder, every row matchWorkflow would accept, and maybe more:
   * matchWorkflow has the final say. Undefined when the index cannot answer,
   * since an empty map means that nothing matches.
   */
  workflowCandidatesFor(
    workspaces: readonly BehaviorWorkspace[],
    query: WorkflowQuery,
  ): Map<string, Map<string, WorkflowIndexRow>> | undefined {
    const byKey = new Map<string, {
      workspace: BehaviorWorkspace;
      rows: Map<string, WorkflowIndexRow>;
    }>();
    for (const workspace of workspaces) {
      byKey.set(storedKey(workspace.folder), { workspace, rows: new Map() });
    }
    const conditions = [
      "workspace_folder IN (SELECT value FROM json_each(?))",
    ];
    const params: string[] = [JSON.stringify([...byKey.keys()])];
    const expression = this.#textMatch === "fts5"
      ? workflowFtsExpression(query)
      : undefined;
    if (expression !== undefined) {
      conditions.push(
        "id IN (SELECT rowid FROM workflow_text WHERE workflow_text MATCH ?)",
      );
      params.push(expression);
    }
    for (const lookup of workflowUsesLookups(query)) {
      if (lookup.type === undefined) {
        conditions.push(
          "id IN (SELECT row_id FROM workflow_references WHERE kind = 'name' AND value = ?)",
        );
        params.push(lookup.name);
      } else {
        // a range rather than LIKE, so no character in the type is a wildcard
        conditions.push(`id IN (SELECT row_id FROM workflow_references WHERE
          (kind = 'name' AND value = ?) OR
          (kind = 'type' AND (value = ? OR (value >= ? AND value < ?))))`);
        params.push(
          lookup.name,
          lookup.type,
          `${lookup.type}/`,
          `${lookup.type}0`,
        );
      }
    }
    const completed = this.#read((db) => {
      const found = db.prepare(`
        SELECT workspace_folder, workflow_file, fingerprint, summary, require_jobs
        FROM workflow_rows
        WHERE ${conditions.join(" AND ")}
      `).all(...params);
      for (const row of found) {
        const target = byKey.get(String(row.workspace_folder));
        if (target !== undefined) {
          collectWorkflowRows([row], target.workspace, target.rows);
        }
      }
    });
    if (!completed) return undefined;
    return new Map(
      [...byKey.values()].map((
        { workspace, rows },
      ) => [workspace.folder, rows]),
    );
  }

  workflowWorkspaceFolders(): string[] {
    const folders: string[] = [];
    this.#read((db) => {
      const found = db.prepare(
        "SELECT DISTINCT workspace_folder FROM workflow_rows",
      ).all();
      for (const row of found) {
        const folder = parseJson(row.workspace_folder);
        if (typeof folder === "string") folders.push(folder);
      }
    });
    return folders.sort();
  }

  upsertWorkflows(
    workspaceFolder: string,
    entries: readonly WorkflowIndexEntry[],
  ): BehaviorIndexWrite {
    if (entries.length === 0) return { written: true };
    return this.#write((db) => {
      const statement = db.prepare(`
        INSERT INTO workflow_rows
          (workspace_folder, workflow_file, fingerprint, summary, require_jobs)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (workspace_folder, workflow_file) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          summary = excluded.summary,
          require_jobs = excluded.require_jobs
        RETURNING id
      `);
      const removeReferences = db.prepare(
        "DELETE FROM workflow_references WHERE row_id = ?",
      );
      const insertReference = db.prepare(
        "INSERT INTO workflow_references (row_id, kind, value) VALUES (?, ?, ?)",
      );
      const text = this.#textMatch === "fts5"
        ? {
          remove: db.prepare("DELETE FROM workflow_text WHERE rowid = ?"),
          insert: db.prepare(`
            INSERT INTO workflow_text (rowid, id, name, description, tags)
            VALUES (?, ?, ?, ?, ?)
          `),
        }
        : undefined;
      for (const entry of entries) {
        const row = statement.get(
          storedKey(workspaceFolder),
          storedKey(entry.workflowFile),
          storedFingerprint(entry.fingerprint),
          storedWorkflowSummary(entry.summary),
          entry.requireJobs ? 1 : 0,
        );
        const id = row?.id;
        if (typeof id !== "number") throw new Error("upsert returned no id");
        removeReferences.run(id);
        for (const key of workflowIndexedReferences(entry.summary)) {
          insertReference.run(id, key.kind, key.value);
        }
        if (text === undefined) continue;
        const indexed = workflowIndexedText(entry.summary);
        text.remove.run(id);
        text.insert.run(
          id,
          indexed.id,
          indexed.name,
          indexed.description,
          indexed.tags,
        );
      }
    });
  }

  deleteWorkflowFiles(
    workspaceFolder: string,
    workflowFiles: readonly string[],
  ): BehaviorIndexWrite {
    if (workflowFiles.length === 0) return { written: true };
    return this.#write((db) => {
      const rows =
        "SELECT id FROM workflow_rows WHERE workspace_folder = ? AND workflow_file = ?";
      const statements = this.#workflowDeletes(db, rows);
      for (const file of workflowFiles) {
        for (const statement of statements) {
          statement.run(storedKey(workspaceFolder), storedKey(file));
        }
      }
    });
  }

  deleteWorkflowWorkspace(workspaceFolder: string): BehaviorIndexWrite {
    return this.#write((db) => {
      const rows = "SELECT id FROM workflow_rows WHERE workspace_folder = ?";
      for (const statement of this.#workflowDeletes(db, rows)) {
        statement.run(storedKey(workspaceFolder));
      }
    });
  }

  /** text and references go before the rows that name them */
  #workflowDeletes(db: DatabaseSync, rows: string) {
    return [
      ...(this.#textMatch === "fts5"
        ? [db.prepare(`DELETE FROM workflow_text WHERE rowid IN (${rows})`)]
        : []),
      db.prepare(`DELETE FROM workflow_references WHERE row_id IN (${rows})`),
      db.prepare(`DELETE FROM workflow_rows WHERE id IN (${rows})`),
    ];
  }

  close(): void {
    closeQuietly(this.#db);
    this.#db = undefined;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** whether fn ran and finished; the version is read inside the transaction */
  #read(fn: (db: DatabaseSync) => void): boolean {
    const db = this.#db;
    if (db === undefined) return false;
    try {
      db.exec("BEGIN");
      if (!this.#current(db)) return false;
      fn(db);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      rollbackQuietly(db);
      this.#failed(error);
      return false;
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
      if (!this.#current(db)) return { written: false, reason: "changed" };
      fn(db);
      db.exec("COMMIT");
      return { written: true };
    } catch (error) {
      rollbackQuietly(db);
      return { written: false, reason: this.#failed(error) };
    }
  }

  /**
   * another swamp version may rebuild the file under an open handle; the handle
   * then closes, so the caller's reopen applies the version rules
   */
  #current(db: DatabaseSync): boolean {
    const version = readUserVersion(db);
    if (version === BEHAVIOR_INDEX_VERSION) return true;
    logger
      .debug`Behavior index stored form changed to version ${version} under an open handle`;
    rollbackQuietly(db);
    this.close();
    return false;
  }

  /**
   * a corrupt file is moved aside once this handle closes, and the next open
   * rebuilds it. Known limit: if another process healed first, its fresh file
   * is moved aside instead, losing only cached rows
   */
  #failed(error: unknown): "busy" | "corrupt" | "failed" {
    const reason = isCorrupt(error)
      ? "corrupt"
      : isBusy(error)
      ? "busy"
      : "failed";
    logger.debug`Behavior index operation answered as a miss (${reason}): ${
      messageOf(error)
    }`;
    if (reason === "corrupt") {
      this.close();
      moveAside(this.#path);
    }
    return reason;
  }
}
