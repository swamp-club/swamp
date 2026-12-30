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

import {
  refusedByNamespace,
  type RefusedDefinitions,
} from "./refused_definitions.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { dirname } from "@std/path";
import { ensureDirSync } from "@std/fs";
import { getLogger } from "@logtape/logtape";
import type { SharedDatastoreWriteTracker } from "./shared_datastore_write_tracker.ts";
import { RECORD_KIND_TAG } from "../../domain/data/data.ts";

const logger = getLogger(["swamp", "persistence", "catalog"]);

// a populated catalog lacking this key gains it at its next population
const POPULATED_ONCE_KEY = "populated_once";
const CACHE_DIRECTORY_KEY = "cache_directory";

/**
 * is_latest marks the highest promoted version per group; is_step_latest marks
 * each step's latest and is always set on the is_latest row; is_pending is a
 * deferred write holding neither flag until promoted
 */
export interface CatalogRow {
  namespace: string;
  type_normalized: string;
  model_id: string;
  data_name: string;
  id: string;
  version: number;
  is_latest: number;
  is_step_latest: number;
  model_name: string;
  spec_name: string;
  data_type: string;
  content_type: string;
  lifetime: string;
  garbage_collection: string;
  /**
   * deleted for a deletion marker, active otherwise; empty when unknown, such
   * as a foreign row exported before the column existed
   */
  lifecycle: string;
  owner_type: string;
  streaming: number;
  size: number;
  created_at: string;
  tags: string;
  owner_ref: string;
  workflow_run_id: string;
  workflow_name: string;
  job_name: string;
  step_name: string;
  source: string;
  /**
   * 1 while a deferred write is not yet promoted, so recomputing the latest
   * flags can tell it apart from a superseded row (both hold neither flag).
   * Absent means 0.
   */
  is_pending?: number;
  /**
   * pid and host identity of the process that wrote a pending row, so GC can
   * tell a dead writer's row from one in flight; 0 and empty when not pending
   */
  pending_pid?: number;
  pending_host?: string;
}

export interface RenameForwardRow {
  namespace: string;
  type_normalized: string;
  model_id: string;
  data_name: string;
  renamed_to: string;
}

export interface CatalogVersionKey {
  type_normalized: string;
  model_id: string;
  data_name: string;
  version: number;
  is_latest: number;
  size: number;
  model_name: string;
}

export interface CatalogVersionKind {
  type_normalized: string;
  model_id: string;
  data_name: string;
  version: number;
  model_name: string;
  data_type: string;
  spec_name: string;
  lifecycle: string;
  record_kind: string;
}

export interface CatalogDeclaredLimitCandidate {
  type_normalized: string;
  model_id: string;
  data_name: string;
  garbage_collection: string;
  versions: number;
}

export interface CatalogVersionTime {
  version: number;
  created_at: string;
  size: number;
}

export interface CatalogAgedRow {
  row_id: number;
  type_normalized: string;
  model_id: string;
  data_name: string;
  version: number;
  created_at: string;
  size: number;
}

/**
 * local-only and excluded from datastore sync; stores no content, which stays
 * on disk; self-heals by backfilling when missing or unpopulated
 */
export const ITERATE_PAGE_SIZE = 1000;

export interface CatalogCheckpointStats {
  walPagesTotal: number;
  walPagesCheckpointed: number;
}

const BUSY_TIMEOUT_MS = 5000;

/** rows one transaction drops, so other processes wait well under BUSY_TIMEOUT_MS */
export const DROP_BATCH_ROWS = 5000;

/**
 * bump when the table structure changes; a differing stored version drops the
 * catalog and rebuilds it by backfill
 */
export const CATALOG_SCHEMA_VERSION = "9";

/**
 * a catalog missing any of these columns is rebuilt on open even when its
 * version matches, since processes on different schema versions racing on one
 * file can leave the current version over an older table
 */
export const CATALOG_COLUMNS: readonly (keyof CatalogRow)[] = [
  "namespace",
  "type_normalized",
  "model_id",
  "data_name",
  "id",
  "version",
  "is_latest",
  "is_step_latest",
  "model_name",
  "spec_name",
  "data_type",
  "content_type",
  "lifetime",
  "garbage_collection",
  "lifecycle",
  "owner_type",
  "streaming",
  "size",
  "created_at",
  "tags",
  "owner_ref",
  "workflow_run_id",
  "workflow_name",
  "job_name",
  "step_name",
  "source",
  "is_pending",
  "pending_pid",
  "pending_host",
];

type SqlValue = null | number | bigint | string | Uint8Array;

export interface CatalogStoreOptions {
  /**
   * set when the datastore is a filesystem directory shared with other
   * repositories, whose writes then invalidate this catalog
   */
  writeTracker?: SharedDatastoreWriteTracker;
  /** WAL growth past the last drain that makes new snapshots wait for one */
  walDrainBytes?: number;
  /**
   * the checkout it indexes: a read that answers a user leaves out the data of
   * creates refused there for good; reads that keep the catalog right do not
   */
  repoDir?: string;
}

type HiddenOwners = () => ReadonlyMap<string, RefusedDefinitions> | undefined;

type OwnerColumns = Pick<CatalogRow, "namespace" | "model_id">;

function* visibleRows<T>(
  rows: Iterable<T>,
  hidden: HiddenOwners,
  ownerOf: (row: T) => OwnerColumns,
): IterableIterator<T> {
  for (const row of rows) {
    const held = hidden();
    if (held !== undefined) {
      const { namespace, model_id } = ownerOf(row);
      if (held.get(namespace)?.withoutData.has(model_id) === true) continue;
    }
    yield row;
  }
}

function rowKey(row: {
  namespace: string;
  type_normalized: string;
  model_id: string;
  data_name: string;
  version: number;
}): string {
  return `${row.namespace}\0${row.type_normalized}\0${row.model_id}\0${row.data_name}\0${row.version}`;
}

function groupKeyOf(row: CatalogDataName): string {
  return `${row.namespace}\0${row.type_normalized}\0${row.model_id}\0${row.data_name}`;
}

/** a published catalog row as selected, so a later removal can tell it was not written again */
export interface PublishedRowRef {
  readonly namespace: string;
  readonly type_normalized: string;
  readonly model_id: string;
  readonly data_name: string;
  readonly version: number;
  readonly id: string;
}

export interface CatalogRowKey {
  readonly namespace: string;
  readonly type_normalized: string;
  readonly model_id: string;
  readonly data_name: string;
  readonly version?: number;
}

export const MAX_SORTED_PAGE_SIZE = 16 * ITERATE_PAGE_SIZE;

const CATALOG_IDENTITY_COLUMNS = [
  "namespace",
  "type_normalized",
  "model_id",
  "data_name",
  "version",
] as const;

export interface CatalogSortOrder {
  readonly tagKey: string | null;
  /** takes precedence over tagKey */
  readonly column?: "size";
  readonly direction: "asc" | "desc";
  readonly after?: {
    readonly key: string;
    readonly id: readonly [string, string, string, string, number];
  };
}

export interface SortedCatalogRow {
  row: CatalogRow;
  sortKey: string;
}

export interface CatalogWriter {
  upsertNewVersion(row: CatalogRow): void;
  removeVersion(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
    version: number,
    computeFlags: (rows: CatalogRow[]) => void,
  ): void;
  remove(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): void;
  /**
   * the rows of one name, flagged by computeFlags when the name holds none and
   * no version repeats, else written one by one as upsertNewVersion writes them
   */
  insertNameRows(
    rows: readonly CatalogRow[],
    computeFlags: (rows: CatalogRow[]) => void,
  ): void;
  recordRename(row: RenameForwardRow): void;
  removeRename(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): void;
  /** rows and forwards of the names that `clears` clears, as clearRows judges them */
  clearNames(
    names: readonly CatalogDataName[],
    clears: (row: CatalogRowKey) => boolean,
  ): void;
  /** the names stop being dirty, and lose their pins */
  forgetDirty(names: readonly CatalogDataName[]): void;
  /**
   * leaves the names' rows and forwards as clearNames then `apply` would, but
   * writes only the rows and forwards that differ; `apply` must touch no
   * other name
   */
  reconcileNames(
    names: readonly CatalogDataName[],
    clears: (row: CatalogRowKey) => boolean,
    apply: (writer: CatalogWriter) => void,
  ): void;
}

export interface CatalogRecordedOwner {
  readonly type_normalized: string;
  readonly model_id: string;
  readonly model_name: string;
}

export interface CatalogDataName {
  readonly namespace: string;
  readonly type_normalized: string;
  readonly model_id: string;
  readonly data_name: string;
}

export interface CatalogDataNameCount extends CatalogDataName {
  /** 0 for a name only a rename forward indexes */
  readonly rows: number;
  readonly pending: boolean;
}

/**
 * a checkout path a unit recorded before writing under it; the data name when
 * the path is under one, else empty strings
 */
export interface CatalogTouchedScope extends CatalogDataName {
  readonly id: number;
  readonly scope: string;
  readonly unit_id: string;
  /** the writer's token; empty for an older swamp's rows */
  readonly instance: string;
}

/**
 * written by every writer before it writes, kept until its commits are
 * confirmed, so a recovery repairs only what an unfinished writer touched
 */
export const TOUCHED_TRACKING_SQL = `
  CREATE TABLE IF NOT EXISTS catalog_touched (
    id              INTEGER PRIMARY KEY,
    unit_id         TEXT NOT NULL,
    namespace       TEXT NOT NULL,
    scope           TEXT NOT NULL,
    type_normalized TEXT NOT NULL DEFAULT '',
    model_id        TEXT NOT NULL DEFAULT '',
    data_name       TEXT NOT NULL DEFAULT '',
    instance        TEXT NOT NULL DEFAULT '',
    UNIQUE (unit_id, namespace, scope)
  );
  CREATE INDEX IF NOT EXISTS idx_catalog_touched_name
    ON catalog_touched(namespace, type_normalized, model_id, data_name);
`;

/**
 * what a unit dropped of a behavior, as a JSON list of record keys and
 * directories, until a holder of the behavior's lock has put it back
 */
export const DROPPED_WRITES_SQL = `
  CREATE TABLE IF NOT EXISTS catalog_dropped_writes (
    id        INTEGER PRIMARY KEY,
    unit_id   TEXT NOT NULL,
    namespace TEXT NOT NULL,
    partition TEXT NOT NULL,
    paths     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_catalog_dropped_writes_partition
    ON catalog_dropped_writes(namespace, partition);
`;

/**
 * the data versions a unit finished writing and has not committed, so a
 * recovery commits them where it removes the rest
 */
export const FINISHED_WRITES_SQL = `
  CREATE TABLE IF NOT EXISTS catalog_finished_writes (
    id        INTEGER PRIMARY KEY,
    unit_id   TEXT NOT NULL,
    namespace TEXT NOT NULL,
    key       TEXT NOT NULL,
    instance  TEXT NOT NULL,
    UNIQUE (unit_id, namespace, key)
  );
`;

/** a table an older swamp created gains the writer's token, empty in its rows */
export function ensureTouchedInstanceColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(catalog_touched)").all() as {
    name: string;
  }[];
  if (columns.length === 0 || columns.some((c) => c.name === "instance")) {
    return;
  }
  try {
    db.exec(
      "ALTER TABLE catalog_touched ADD COLUMN instance TEXT NOT NULL DEFAULT ''",
    );
  } catch (error) {
    // another process sharing the checkout added it between the look and here
    if (!/duplicate column name/i.test(String(error))) throw error;
  }
}

/** a dirty name held by a commit not known to have landed */
export interface CatalogDirtyPin extends CatalogDataName {
  readonly partition: string;
  readonly txn_id: string;
}

const DIRTY_TRACKED_TABLES = ["catalog", "catalog_renames"] as const;

const DIRTY_TRIGGER_NAMES = DIRTY_TRACKED_TABLES.flatMap((table) =>
  ["insert", "update", "delete"].map((event) => `${table}_dirty_${event}`)
);

const DIRTY_TRIGGER_COUNT = DIRTY_TRIGGER_NAMES.length;

/**
 * set only inside the read model's own transactions, which no other connection
 * can see, so committed work marks nothing and a crash leaves no flag
 */
const DIRTY_SUPPRESSED_KEY = "dirty_suppressed";

const DIRTY_ON =
  `NOT EXISTS (SELECT 1 FROM catalog_meta WHERE key = '${DIRTY_SUPPRESSED_KEY}')`;

function dirtyInsert(row: "NEW" | "OLD"): string {
  return `INSERT OR IGNORE INTO catalog_dirty (namespace, type_normalized, model_id, data_name) VALUES (${row}.namespace, ${row}.type_normalized, ${row}.model_id, ${row}.data_name);`;
}

/**
 * every write to a name's rows marks it, whichever connection makes it, so a
 * recovery finds rows a writer left uncommitted
 */
const DIRTY_TRACKING_SQL = `
  CREATE TABLE IF NOT EXISTS catalog_dirty (
    namespace       TEXT NOT NULL,
    type_normalized TEXT NOT NULL,
    model_id        TEXT NOT NULL,
    data_name       TEXT NOT NULL,
    PRIMARY KEY (namespace, type_normalized, model_id, data_name)
  );
  CREATE TABLE IF NOT EXISTS catalog_dirty_pins (
    namespace       TEXT NOT NULL,
    type_normalized TEXT NOT NULL,
    model_id        TEXT NOT NULL,
    data_name       TEXT NOT NULL,
    partition       TEXT NOT NULL,
    txn_id          TEXT NOT NULL,
    PRIMARY KEY (namespace, type_normalized, model_id, data_name, partition, txn_id)
  );
  ${
  DIRTY_TRACKED_TABLES.map((table) => `
  CREATE TRIGGER IF NOT EXISTS ${table}_dirty_insert AFTER INSERT ON ${table}
    WHEN ${DIRTY_ON} BEGIN ${dirtyInsert("NEW")} END;
  CREATE TRIGGER IF NOT EXISTS ${table}_dirty_update AFTER UPDATE ON ${table}
    WHEN ${DIRTY_ON} BEGIN ${dirtyInsert("OLD")} ${dirtyInsert("NEW")} END;
  CREATE TRIGGER IF NOT EXISTS ${table}_dirty_delete AFTER DELETE ON ${table}
    WHEN ${DIRTY_ON} BEGIN ${dirtyInsert("OLD")} END;`).join("")
}
`;

const CLEAR_PAGE_ROWS = 500;

const DIRTY_NAME_WHERE =
  "namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?";

function dataNameArgs(name: CatalogDataName): string[] {
  return [name.namespace, name.type_normalized, name.model_id, name.data_name];
}

/**
 * created on open like every other index, so a catalog written before it gains
 * it without a rebuild
 */
const GROUP_STEP_INDEX = "idx_catalog_group_step_version";

// Without it, clearing a step flag scans every earlier version of the name, so
// replaying a name's history costs the square of its versions.
const STEP_LATEST_FLAG_INDEX = "idx_catalog_group_step_latest_version";

// Led by model_id alone so every identity read pages in rowid order; an index
// led by type_normalized would make type-only reads re-sort on every page.
const MODEL_ID_INDEX = "idx_catalog_model_id";

/**
 * is_latest goes on the highest version; a model-method row (empty step_name)
 * is step-latest only as the highest; a step row is step-latest as its step's
 * highest unless a model-method version is higher
 */
const NAME_COLUMNS =
  "namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?";

// the published maxima, each one seek down an index; nothing is read into JS
const FLAG_TOP = `WITH top AS (
  SELECT
    (SELECT version FROM catalog
     WHERE ${NAME_COLUMNS} AND is_pending = 0
     ORDER BY version DESC LIMIT 1) AS overall,
    (SELECT version FROM catalog
     WHERE ${NAME_COLUMNS} AND is_pending = 0 AND step_name = ''
     ORDER BY version DESC LIMIT 1) AS method
)`;

const TARGET_LATEST =
  "CASE WHEN catalog.version = top.overall THEN 1 ELSE 0 END";

const TARGET_STEP_LATEST = `CASE
  WHEN catalog.step_name = '' THEN ${TARGET_LATEST}
  WHEN top.method IS NOT NULL AND catalog.version < top.method THEN 0
  WHEN catalog.version = (
    SELECT s.version FROM catalog s
    WHERE s.namespace = catalog.namespace
      AND s.type_normalized = catalog.type_normalized
      AND s.model_id = catalog.model_id AND s.data_name = catalog.data_name
      AND s.step_name = catalog.step_name AND s.is_pending = 0
    ORDER BY s.version DESC LIMIT 1
  ) THEN 1
  ELSE 0
END`;

/**
 * sets the flags the rules give on the published rows of one name that pick
 * out `rows`, writing only a row whose flags differ, so the dirty triggers fire
 * where a full recompute's would
 */
function flagUpdate(rows: string): string {
  return `${FLAG_TOP}
  UPDATE catalog
  SET is_latest = ${TARGET_LATEST}, is_step_latest = ${TARGET_STEP_LATEST}
  FROM top
  WHERE catalog.namespace = ? AND catalog.type_normalized = ?
    AND catalog.model_id = ? AND catalog.data_name = ?
    AND catalog.is_pending = 0 AND ${rows}
    AND (catalog.is_latest IS NOT ${TARGET_LATEST}
      OR catalog.is_step_latest IS NOT ${TARGET_STEP_LATEST})`;
}

// a flag may hold anything a pulled export stored: text sorts above numbers
const FLAGGED_ROWS = [
  "catalog.is_latest > 0",
  "catalog.is_latest < 0",
  "catalog.is_step_latest > 0",
  "catalog.is_step_latest < 0",
].map(flagUpdate);

const OVERALL_MAX_ROW = flagUpdate("catalog.version = top.overall");

const STEP_MAX_ROW = flagUpdate(`catalog.step_name = ? AND catalog.version = (
  SELECT version FROM catalog
  WHERE ${NAME_COLUMNS} AND is_pending = 0 AND step_name = ?
  ORDER BY version DESC LIMIT 1
)`);

/**
 * past this many step names a name's seeks cost more than reading its rows
 * once, so the whole-name statement runs instead
 */
export const STEP_SEEK_LIMIT = 8;

const WHOLE_NAME =
  "namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND is_pending = 0";

// every published row of the name in one pass, rewriting only rows that differ
const WHOLE_NAME_RECOMPUTE = `
  WITH top AS (
    SELECT
      (SELECT MAX(version) FROM catalog WHERE ${WHOLE_NAME}) AS overall,
      (SELECT MAX(version) FROM catalog WHERE ${WHOLE_NAME} AND step_name = '') AS method
  ),
  flags AS (
    SELECT c.rowid AS id,
      CASE WHEN c.version = top.overall THEN 1 ELSE 0 END AS latest,
      CASE
        WHEN c.step_name = '' THEN CASE WHEN c.version = top.overall THEN 1 ELSE 0 END
        WHEN top.method IS NOT NULL AND c.version < top.method THEN 0
        WHEN c.version = (
          SELECT MAX(s.version) FROM catalog s
          WHERE s.namespace = c.namespace AND s.type_normalized = c.type_normalized
            AND s.model_id = c.model_id AND s.data_name = c.data_name
            AND s.step_name = c.step_name AND s.is_pending = 0
        ) THEN 1
        ELSE 0
      END AS step
    FROM catalog c, top
    WHERE c.namespace = ? AND c.type_normalized = ? AND c.model_id = ?
      AND c.data_name = ? AND c.is_pending = 0
  )
  UPDATE catalog SET is_latest = flags.latest, is_step_latest = flags.step
  FROM flags
  WHERE catalog.rowid = flags.id
    AND (catalog.is_latest IS NOT flags.latest OR catalog.is_step_latest IS NOT flags.step)
`;

const NEXT_STEP_NAME = `SELECT step_name FROM catalog
  WHERE ${NAME_COLUMNS} AND step_name > ?
  ORDER BY step_name LIMIT 1`;

const NEWER_OF_SPEC = `SELECT 1 FROM catalog newer
  WHERE newer.namespace = catalog.namespace
    AND newer.type_normalized = catalog.type_normalized
    AND newer.model_id = catalog.model_id
    AND newer.data_name = catalog.data_name
    AND newer.version > catalog.version
    AND newer.is_pending = 0
    AND (newer.spec_name = catalog.spec_name OR newer.lifecycle = 'deleted')`;

/**
 * a published row no newer version of its own spec, or deletion marker, has
 * replaced: the is_latest row of a name whose versions share one spec; a
 * deletion marker only while it is the name's latest
 */
export const SPEC_LATEST_ROWS = `catalog.is_pending = 0
  AND (catalog.lifecycle != 'deleted' OR catalog.is_latest = 1)
  AND NOT EXISTS (${NEWER_OF_SPEC})`;

/** the same per step, by the rule is_step_latest follows */
export const SPEC_STEP_LATEST_ROWS = `catalog.is_pending = 0
  AND (catalog.lifecycle != 'deleted' OR catalog.is_step_latest = 1)
  AND NOT EXISTS (${NEWER_OF_SPEC}
    AND (newer.step_name = catalog.step_name OR newer.step_name = ''
      OR catalog.step_name = ''))`;

// ordered as idx_catalog_pending is, so the planner reads that partial index;
// without table statistics it otherwise scans the whole namespace
export const PENDING_ROWS_SQL = `SELECT * FROM catalog
  WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND is_pending = 1
  ORDER BY data_name, version`;

// +namespace keeps SQLite off the namespace-led indexes, which scan nearly
// every row, so it searches idx_catalog_latest_lookup instead
export const OWNERS_BY_MODEL_NAME_SQL =
  `SELECT DISTINCT type_normalized, model_id FROM catalog
  WHERE model_name = ? AND data_name = ? AND +namespace = ?
    AND type_normalized != 'workflow'
  ORDER BY type_normalized, model_id`;

type KeyedRow = CatalogRow & { __catalog_rowid: number };

// pages by rowid, not OFFSET, so every page costs the same and a removed row
// never shifts the next one; a caller that rewrites rows while iterating would
// meet them again, since INSERT OR REPLACE gives a row a new rowid
function* iterateKeysetRowsOf(
  db: DatabaseSync,
  whereClause: string,
  params: readonly (string | number)[],
): IterableIterator<CatalogRow> {
  const filter = whereClause ? `(${whereClause}) AND ` : "";
  const stmt = db.prepare(
    `SELECT rowid AS __catalog_rowid, * FROM catalog WHERE ${filter}rowid > ? ORDER BY rowid LIMIT ?`,
  );
  let after = -Number.MAX_SAFE_INTEGER;
  while (true) {
    const page = stmt.all(
      ...params,
      after,
      ITERATE_PAGE_SIZE,
    ) as unknown as KeyedRow[];
    if (page.length === 0) return;
    after = page[page.length - 1].__catalog_rowid;
    for (const { __catalog_rowid: _rowid, ...row } of page) yield row;
    if (page.length < ITERATE_PAGE_SIZE) return;
  }
}

function iterateRowsOf(db: DatabaseSync): IterableIterator<CatalogRow> {
  return iterateKeysetRowsOf(db, "", []);
}

function iterateFilteredRowsOf(
  db: DatabaseSync,
  whereClause: string,
  params: readonly (string | number)[],
): IterableIterator<CatalogRow> {
  return iterateKeysetRowsOf(db, whereClause, params);
}

/**
 * total order by sort value then row identity; pages start after the previous
 * last row, not an offset; a tag sort has no index, so pages double in size
 * up to MAX_SORTED_PAGE_SIZE to keep scans logarithmic
 */
function* iterateSortedRowsOf(
  db: DatabaseSync,
  whereClause: string,
  params: readonly (string | number)[],
  order: CatalogSortOrder,
): IterableIterator<SortedCatalogRow> {
  if (order.tagKey !== null && /["\\]/.test(order.tagKey)) {
    throw new Error(`Invalid sort tag key: ${order.tagKey}`);
  }
  const byTag = order.column === undefined && order.tagKey !== null;
  // zero-padded, so the text key, and a cursor holding it, compares in
  // numeric order
  const sortExpr = order.column === "size"
    ? "printf('%020d', COALESCE(size, 0))"
    : !byTag
    ? "created_at"
    : "COALESCE(CASE WHEN json_valid(tags) THEN CAST(json_extract(tags, ?) AS TEXT) END, '')";
  const sortParams = byTag ? [`$."${order.tagKey}"`] : [];
  const dir = order.direction === "desc" ? "DESC" : "ASC";
  const cmp = order.direction === "desc" ? "<" : ">";
  const orderBy = [
    "sort_key",
    ...CATALOG_IDENTITY_COLUMNS,
  ].map((column) => `${column} ${dir}`).join(", ");
  const inner = `SELECT *, ${sortExpr} AS sort_key FROM catalog WHERE ${
    whereClause || "1"
  }`;
  const firstPage = db.prepare(
    `SELECT * FROM (${inner}) ORDER BY ${orderBy} LIMIT ?`,
  );
  const nextPage = db.prepare(
    `SELECT * FROM (${inner}) WHERE (sort_key, ${
      CATALOG_IDENTITY_COLUMNS.join(", ")
    }) ${cmp} (?, ?, ?, ?, ?, ?) ORDER BY ${orderBy} LIMIT ?`,
  );
  let after = order.after;
  let pageSize = ITERATE_PAGE_SIZE;
  while (true) {
    const raw = (after
      ? nextPage.all(
        ...sortParams,
        ...params,
        after.key,
        ...after.id,
        pageSize,
      )
      : firstPage.all(
        ...sortParams,
        ...params,
        pageSize,
      )) as unknown as (CatalogRow & { sort_key: string })[];
    for (const { sort_key: sortKey, ...row } of raw) {
      yield { row, sortKey };
    }
    if (raw.length < pageSize) break;
    pageSize = Math.min(pageSize * 2, MAX_SORTED_PAGE_SIZE);
    const last = raw[raw.length - 1];
    after = {
      key: last.sort_key,
      id: [
        last.namespace,
        last.type_normalized,
        last.model_id,
        last.data_name,
        last.version,
      ],
    };
  }
}

function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    db?.close();
  } catch {
    // already closed
  }
}

/** past this many open snapshots a reader uses the main connection */
export const MAX_OPEN_SNAPSHOTS = 8;
/** released connections kept for reuse; the rest are closed */
export const MAX_IDLE_SNAPSHOTS = 2;
/** four times SQLite's default auto-checkpoint of 1000 4 KiB pages */
export const WAL_DRAIN_BYTES = 16 * 1024 * 1024;

export class CatalogSnapshotClosedError extends Error {
  constructor() {
    super(
      "The data catalog was closed or compacted while a query was reading it",
    );
    this.name = "CatalogSnapshotClosedError";
  }
}

/** the catalog reads a query walks, from the live store or one snapshot */
export interface CatalogRowSource {
  iterate(): IterableIterator<CatalogRow>;
  iterateFiltered(
    whereClause: string,
    params: readonly (string | number)[],
  ): IterableIterator<CatalogRow>;
  iterateSorted(
    whereClause: string,
    params: readonly (string | number)[],
    order: CatalogSortOrder,
  ): IterableIterator<SortedCatalogRow>;
}

/**
 * every page reads the catalog as it stood when the snapshot opened, so a
 * reader may yield between rows while writers commit
 */
export class CatalogReadSnapshot implements CatalogRowSource, Disposable {
  #db: DatabaseSync | undefined;
  readonly #release: (db: DatabaseSync, snapshot: CatalogReadSnapshot) => void;
  readonly #hidden: HiddenOwners;

  constructor(
    db: DatabaseSync,
    release: (db: DatabaseSync, snapshot: CatalogReadSnapshot) => void,
    hidden: HiddenOwners = () => undefined,
  ) {
    this.#db = db;
    this.#release = release;
    this.#hidden = hidden;
  }

  iterate(): IterableIterator<CatalogRow> {
    return this.#visible(iterateRowsOf(this.#open()));
  }

  iterateFiltered(
    whereClause: string,
    params: readonly (string | number)[],
  ): IterableIterator<CatalogRow> {
    return this.#visible(
      iterateFilteredRowsOf(this.#open(), whereClause, params),
    );
  }

  iterateSorted(
    whereClause: string,
    params: readonly (string | number)[],
    order: CatalogSortOrder,
  ): IterableIterator<SortedCatalogRow> {
    return visibleRows(
      this.#guarded(
        iterateSortedRowsOf(this.#open(), whereClause, params, order),
      ),
      this.#hidden,
      ({ row }) => row,
    );
  }

  #visible(rows: Iterator<CatalogRow>): IterableIterator<CatalogRow> {
    return visibleRows(
      this.#guarded(rows),
      this.#hidden,
      (row) => row,
    );
  }

  /** the store closed the connection under this snapshot */
  invalidate(): void {
    closeQuietly(this.#db);
    this.#db = undefined;
  }

  // never throws, so it cannot replace the error that ended the walk
  [Symbol.dispose](): void {
    const db = this.#db;
    this.#db = undefined;
    if (db !== undefined) this.#release(db, this);
  }

  #open(): DatabaseSync {
    if (this.#db === undefined) throw new CatalogSnapshotClosedError();
    return this.#db;
  }

  // checked before every row, so a page is never read on a closed connection
  *#guarded<T>(rows: Iterator<T>): IterableIterator<T> {
    try {
      while (true) {
        this.#open();
        const next = rows.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      rows.return?.();
    }
  }
}

export class CatalogStore {
  private db: DatabaseSync;
  private readonly dbPath: string;
  private readonly writeTracker?: SharedDatastoreWriteTracker;
  private closed = false;
  readonly #hidden: HiddenOwners;
  // statements of the current connection only: one prepared on a closed
  // connection throws when run
  #statements = new Map<string, StatementSync>();
  #openSnapshots = new Set<CatalogReadSnapshot>();
  #idleSnapshots: DatabaseSync[] = [];
  readonly #walDrainBytes: number;
  // the WAL size the last drain left: after a restart SQLite reuses the WAL
  // file without shrinking it, so growth is measured from here, not from 0
  #walBaseline = 0;
  #drain: PromiseWithResolvers<void> | undefined;

  constructor(dbPath: string, options: CatalogStoreOptions = {}) {
    this.dbPath = dbPath;
    this.writeTracker = options.writeTracker;
    const { repoDir } = options;
    this.#hidden = repoDir === undefined
      ? () => undefined
      : () => refusedByNamespace(repoDir);
    this.#walDrainBytes = options.walDrainBytes ?? WAL_DRAIN_BYTES;
    this.db = this.openConnection(dbPath);
    this.initializeWithRetry();
    // a WAL an earlier run left is old growth, not this store's
    this.#walBaseline = this.#walBytes();
  }

  // once the WAL is walDrainBytes past the last drain, new readers wait for the
  // open snapshots; the last one out checkpoints. The wait yields.
  async acquireReadSnapshot(): Promise<CatalogReadSnapshot | undefined> {
    while (true) {
      if (this.#drain !== undefined) {
        await this.#drain.promise;
        continue;
      }
      const wal = this.#walBytes();
      // a checkpoint outside a drain (gc, prune, retention) can truncate it
      if (wal < this.#walBaseline) this.#walBaseline = wal;
      if (
        this.#openSnapshots.size > 0 &&
        wal - this.#walBaseline > this.#walDrainBytes
      ) {
        this.#drain = Promise.withResolvers<void>();
        continue;
      }
      return this.openReadSnapshot();
    }
  }

  // callers use acquireReadSnapshot so none skips a drain; undefined
  // (in-memory, closed, past MAX_OPEN_SNAPSHOTS, cannot open): read live
  openReadSnapshot(): CatalogReadSnapshot | undefined {
    if (this.closed || this.dbPath === ":memory:") return undefined;
    if (this.#openSnapshots.size >= MAX_OPEN_SNAPSHOTS) return undefined;
    let db: DatabaseSync | undefined;
    try {
      db = this.#idleSnapshots.pop() ?? this.#openSnapshotConnection();
      db.exec("BEGIN");
      // the first read fixes the snapshot, so a write after this call is unseen
      db.prepare("SELECT 1 FROM catalog LIMIT 1").get();
    } catch (error) {
      logger.debug`Catalog read snapshot unavailable: ${error}`;
      closeQuietly(db);
      return undefined;
    }
    const snapshot = new CatalogReadSnapshot(
      db,
      (released, owner) => this.#releaseSnapshot(released, owner),
      this.#hidden,
    );
    this.#openSnapshots.add(snapshot);
    return snapshot;
  }

  get snapshotConnections(): { open: number; idle: number } {
    return {
      open: this.#openSnapshots.size,
      idle: this.#idleSnapshots.length,
    };
  }

  #openSnapshotConnection(): DatabaseSync {
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    return db;
  }

  // a connection whose transaction did not end is closed, never pooled
  #releaseSnapshot(db: DatabaseSync, snapshot: CatalogReadSnapshot): void {
    this.#openSnapshots.delete(snapshot);
    try {
      db.exec("ROLLBACK");
    } catch {
      closeQuietly(db);
      this.#settleDrain();
      return;
    }
    if (this.closed || this.#idleSnapshots.length >= MAX_IDLE_SNAPSHOTS) {
      closeQuietly(db);
    } else {
      this.#idleSnapshots.push(db);
    }
    this.#settleDrain();
  }

  // the last snapshot out ends the drain: with no reader on an old WAL mark the
  // checkpoint can restart and truncate the WAL; a reader in another process
  // can still keep it partial, so the baseline moves to what it left
  #settleDrain(): void {
    if (this.#drain === undefined || this.#openSnapshots.size > 0) return;
    if (!this.closed) {
      try {
        this.checkpoint();
      } catch (error) {
        logger.debug`Catalog WAL drain checkpoint failed: ${error}`;
      }
      this.#walBaseline = this.#walBytes();
    }
    const drain = this.#drain;
    this.#drain = undefined;
    drain.resolve();
  }

  #walBytes(): number {
    try {
      return Deno.statSync(`${this.dbPath}-wal`).size;
    } catch {
      return 0;
    }
  }

  // before the main connection closes or its file is swapped: a reader left
  // open would hold deleted WAL sidecars, or block the rename on Windows
  #closeSnapshots(): void {
    for (const snapshot of this.#openSnapshots) snapshot.invalidate();
    this.#openSnapshots.clear();
    for (const db of this.#idleSnapshots) closeQuietly(db);
    this.#idleSnapshots = [];
    this.#settleDrain();
  }

  /**
   * WAL mode is set elsewhere (with retry on construction, explicitly on the
   * reopen in vacuum), so this only sets busy_timeout
   */
  private openConnection(path: string): DatabaseSync {
    ensureDirSync(dirname(path));
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    // the statement journals the dirty triggers force stay off disk; they only
    // undo a failed statement, so durability is still the WAL's
    db.exec("PRAGMA temp_store=MEMORY");
    return db;
  }

  // only for statements run with run() or get(): reusing one resets it, which
  // would cut short a live iterate()
  #prepareCached(sql: string): StatementSync {
    let stmt = this.#statements.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql);
      this.#statements.set(sql, stmt);
    }
    return stmt;
  }

  /**
   * switching to WAL needs an exclusive lock and WAL persists on disk, so skip
   * the switch when already in WAL to avoid serializing concurrent process
   * startups
   */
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

        // Ensure catalog_meta exists so migrateIfNeeded() can read schema_version.
        // Must run before createSchema() because v2-only indexes fail on a v1 table.
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS catalog_meta (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
        `);
        this.migrateIfNeeded();
        this.createSchema();
        this.#createModelIdIndex();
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

  // the index only speeds identity reads: a read-only or busy catalog opens
  // without it rather than waiting on the write lock, and a later open builds it
  #createModelIdIndex(): void {
    try {
      this.db.exec("PRAGMA busy_timeout=0");
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS ${MODEL_ID_INDEX} ON catalog(model_id)`,
      );
    } catch (error: unknown) {
      const skippable = error instanceof Error &&
        /readonly|database is (locked|busy)/i.test(error.message);
      if (!skippable) throw error;
      logger.debug`Catalog index ${MODEL_ID_INDEX} not built: ${error}`;
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    }
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS catalog (
        namespace       TEXT NOT NULL DEFAULT '',
        type_normalized TEXT NOT NULL,
        model_id        TEXT NOT NULL,
        data_name       TEXT NOT NULL,
        id              TEXT NOT NULL,
        version         INTEGER NOT NULL,
        is_latest       INTEGER NOT NULL DEFAULT 1,
        is_step_latest  INTEGER NOT NULL DEFAULT 1,
        model_name      TEXT NOT NULL,
        spec_name       TEXT NOT NULL DEFAULT '',
        data_type       TEXT NOT NULL DEFAULT '',
        content_type    TEXT NOT NULL DEFAULT '',
        lifetime        TEXT NOT NULL DEFAULT '',
        garbage_collection TEXT NOT NULL DEFAULT '',
        lifecycle       TEXT NOT NULL DEFAULT '',
        owner_type      TEXT NOT NULL DEFAULT '',
        streaming       INTEGER NOT NULL DEFAULT 0,
        size            INTEGER NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL,
        tags            TEXT NOT NULL DEFAULT '{}',
        owner_ref       TEXT NOT NULL DEFAULT '',
        workflow_run_id TEXT NOT NULL DEFAULT '',
        workflow_name   TEXT NOT NULL DEFAULT '',
        job_name        TEXT NOT NULL DEFAULT '',
        step_name       TEXT NOT NULL DEFAULT '',
        source          TEXT NOT NULL DEFAULT '',
        is_pending      INTEGER NOT NULL DEFAULT 0,
        pending_pid     INTEGER NOT NULL DEFAULT 0,
        pending_host    TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (namespace, type_normalized, model_id, data_name, version)
      );

      CREATE INDEX IF NOT EXISTS idx_catalog_model_name      ON catalog(model_name);
      CREATE INDEX IF NOT EXISTS idx_catalog_spec_name       ON catalog(spec_name);
      CREATE INDEX IF NOT EXISTS idx_catalog_data_type       ON catalog(data_type);
      CREATE INDEX IF NOT EXISTS idx_catalog_created_at      ON catalog(created_at);
      CREATE INDEX IF NOT EXISTS idx_catalog_workflow_run_id ON catalog(workflow_run_id);
      CREATE INDEX IF NOT EXISTS idx_catalog_step_name       ON catalog(step_name);
      CREATE INDEX IF NOT EXISTS idx_namespace               ON catalog(namespace);
      CREATE INDEX IF NOT EXISTS idx_catalog_is_latest       ON catalog(namespace, type_normalized, model_id, data_name, is_latest);
      CREATE INDEX IF NOT EXISTS ${GROUP_STEP_INDEX} ON catalog(namespace, type_normalized, model_id, data_name, step_name, version);
      CREATE INDEX IF NOT EXISTS ${STEP_LATEST_FLAG_INDEX} ON catalog(namespace, type_normalized, model_id, data_name, is_step_latest, version);
      CREATE INDEX IF NOT EXISTS idx_catalog_latest_lookup ON catalog(model_name, data_name, is_latest, namespace);
      CREATE INDEX IF NOT EXISTS idx_catalog_pending ON catalog(namespace, type_normalized, model_id, data_name, version) WHERE is_pending = 1;

      CREATE TABLE IF NOT EXISTS catalog_renames (
        namespace       TEXT NOT NULL DEFAULT '',
        type_normalized TEXT NOT NULL,
        model_id        TEXT NOT NULL,
        data_name       TEXT NOT NULL,
        renamed_to      TEXT NOT NULL,
        PRIMARY KEY (namespace, type_normalized, model_id, data_name)
      );

      CREATE INDEX IF NOT EXISTS idx_catalog_renames_name ON catalog_renames(data_name);
      CREATE INDEX IF NOT EXISTS idx_catalog_step_latest   ON catalog(model_name, is_step_latest);

      CREATE TABLE IF NOT EXISTS catalog_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  /**
   * a stale catalog is dropped and generation advanced so an older backfill
   * can't mark the rebuild populated; rechecked in an IMMEDIATE transaction so
   * concurrent openers rebuild once
   */
  private migrateIfNeeded(): void {
    if (this.catalogStaleness() === undefined) return;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // re-check under the lock: another opener may have rebuilt already, and
      // rebuilding again would advance the generation twice; only SQLite
      // locking covers this branch in tests
      const staleness = this.catalogStaleness();
      if (staleness !== undefined) {
        if (staleness.kind === "missing-table") {
          logger
            .warn`Rebuilding the data catalog: schema version ${CATALOG_SCHEMA_VERSION} is recorded but the table is missing`;
        } else if (staleness.kind === "missing-columns") {
          logger
            .warn`Rebuilding the data catalog: schema version ${CATALOG_SCHEMA_VERSION} is recorded but the table lacks columns ${staleness.columns}`;
        }
        this.db.exec("DROP TABLE IF EXISTS catalog");
        this.db.exec("DROP TABLE IF EXISTS catalog_renames");
        this.createSchema();
        this.writeMeta("schema_version", CATALOG_SCHEMA_VERSION);
        this.db.prepare(
          "DELETE FROM catalog_meta WHERE key IN ('populated', ?)",
        ).run(POPULATED_ONCE_KEY);
        this.writeMeta("generation", String(this.generation() + 1));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Why the catalog must be rebuilt, or `undefined` when it is current. A
   * missing table under the current version is stale too: the populated flag
   * may still claim rows that are gone.
   */
  private catalogStaleness():
    | { kind: "version" }
    | { kind: "missing-table" }
    | { kind: "missing-columns"; columns: string[] }
    | undefined {
    if (this.readMeta("schema_version") !== CATALOG_SCHEMA_VERSION) {
      return { kind: "version" };
    }
    const present = new Set(
      (this.db.prepare("PRAGMA table_info(catalog)").all() as {
        name: string;
      }[]).map((c) => c.name),
    );
    if (present.size === 0) return { kind: "missing-table" };
    const columns = CATALOG_COLUMNS.filter((c) => !present.has(c));
    return columns.length > 0
      ? { kind: "missing-columns", columns }
      : undefined;
  }

  /**
   * writes is_latest as supplied, for backfill, which knows it up front;
   * runtime writes should use upsertNewVersion, which maintains the
   * one-latest-per-name invariant atomically
   */
  upsert(row: CatalogRow): void {
    const stmt = this.#prepareCached(`
      INSERT OR REPLACE INTO catalog (
        namespace, type_normalized, model_id, data_name, id, version, is_latest, is_step_latest, model_name,
        spec_name, data_type, content_type, lifetime, garbage_collection, lifecycle, owner_type,
        streaming, size, created_at, tags,
        owner_ref, workflow_run_id, workflow_name, job_name, step_name, source,
        is_pending, pending_pid, pending_host
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      row.namespace,
      row.type_normalized,
      row.model_id,
      row.data_name,
      row.id,
      row.version,
      row.is_latest,
      row.is_step_latest,
      row.model_name,
      row.spec_name,
      row.data_type,
      row.content_type,
      row.lifetime,
      row.garbage_collection,
      row.lifecycle,
      row.owner_type,
      row.streaming,
      row.size,
      row.created_at,
      row.tags,
      row.owner_ref,
      row.workflow_run_id,
      row.workflow_name,
      row.job_name,
      row.step_name,
      row.source,
      row.is_pending ?? 0,
      row.pending_pid ?? 0,
      row.pending_host ?? "",
    );
  }

  /**
   * version order, not arrival order, decides the flags, so out-of-order
   * promotes converge with computeLatestFlags; runs in an IMMEDIATE transaction
   * so concurrent writers serialize
   */
  upsertNewVersion(row: CatalogRow): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#upsertNewVersionRows(row);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  #upsertNewVersionRows(row: CatalogRow): void {
    const group = [
      row.namespace,
      row.type_normalized,
      row.model_id,
      row.data_name,
    ];
    const groupWhere =
      "namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?";
    const stepScope = "(step_name = ? OR ? = '' OR step_name = '')";
    const scope = [row.step_name, row.step_name];
    const higherFlagged = this.#prepareCached(
      `SELECT 1 FROM catalog
       WHERE ${groupWhere} AND version > ?
         AND (is_latest = 1 OR is_step_latest = 1)
       LIMIT 1`,
    ).get(...group, row.version);
    // not filtered on flags: a superseded model-method row holds neither flag
    // yet outranks lower step rows, as in computeLatestFlags; a pending row
    // counts too, and flags agree once it is promoted or rolled back
    const higherInScope = this.#prepareCached(
      `SELECT 1 FROM catalog
       WHERE ${groupWhere} AND version > ? AND ${stepScope}
       LIMIT 1`,
    ).get(...group, row.version, ...scope);
    const isLatest = higherFlagged ? 0 : 1;
    const isStepLatest = isLatest || !higherInScope ? 1 : 0;
    // the planner would range over every earlier version by primary key
    this.#prepareCached(
      `UPDATE catalog INDEXED BY idx_catalog_is_latest SET is_latest = 0
       WHERE ${groupWhere} AND version < ? AND is_latest = 1`,
    ).run(...group, row.version);
    this.#prepareCached(
      `UPDATE catalog SET is_step_latest = 0
       WHERE ${groupWhere} AND version < ? AND ${stepScope}
         AND is_step_latest = 1`,
    ).run(...group, row.version, ...scope);
    // A new latest version makes the name active again, so any rename
    // forward from it ends here.
    if (isLatest) {
      this.removeRename(
        row.namespace,
        row.type_normalized,
        row.model_id,
        row.data_name,
      );
    }
    this.upsert({
      ...row,
      is_latest: isLatest,
      is_step_latest: isStepLatest,
      is_pending: 0,
      pending_pid: 0,
      pending_host: "",
    });
  }

  #insertNameRows(
    rows: readonly CatalogRow[],
    computeFlags: (rows: CatalogRow[]) => void,
  ): void {
    if (rows.length === 0) return;
    const group = dataNameArgs(rows[0]);
    const key = groupKeyOf(rows[0]);
    if (rows.some((row) => groupKeyOf(row) !== key)) {
      throw new Error("insertNameRows takes the rows of one name");
    }
    // a version written twice leaves flags that depend on the order of writes
    const repeated = new Set(rows.map((row) => row.version)).size < rows.length;
    const oneByOne = repeated || this.#prepareCached(
          `SELECT 1 FROM catalog WHERE ${DIRTY_NAME_WHERE} LIMIT 1`,
        ).get(...group) !== undefined;
    if (oneByOne) {
      for (const row of rows) this.#upsertNewVersionRows(row);
      return;
    }
    const fresh = rows.map((row) => ({
      ...row,
      is_pending: 0,
      pending_pid: 0,
      pending_host: "",
    }));
    computeFlags(fresh);
    // the first row upsertNewVersion writes is latest, which ends any forward
    this.removeRename(group[0], group[1], group[2], group[3]);
    for (const row of fresh) this.upsert(row);
  }

  /**
   * updates present rows and leaves absent ones, so data the walk can't see
   * (lazy hydration) survives; a pending row is never overwritten, so backfill
   * can't promote it; flags are derived in the same transaction
   */
  bulkUpsert(
    rows: readonly CatalogRow[],
    computeFlags?: (rows: CatalogRow[]) => void,
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#writeUnlessPending(rows, computeFlags);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * bulkUpsert for a populated catalog: each written name's flags are
   * recomputed over its stored rows in the same transaction, so no reader sees
   * two latest rows for one name
   */
  upsertNamesRecomputingFlags(rows: readonly CatalogRow[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const written = this.#writeUnlessPending(rows);
      const groups = new Map(written.map((row) => [groupKeyOf(row), row]));
      for (const row of groups.values()) {
        this.recomputeGroupFlags(
          row.namespace,
          row.type_normalized,
          row.model_id,
          row.data_name,
          () => {},
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * one behavior's rows and forwards become these in one transaction; pending
   * rows stay, as their writes publish them, and the generation is untouched;
   * false, writing nothing, when the catalog is not populated
   */
  replaceModelRows(
    model: { namespace: string; typeNormalized: string; modelId: string },
    rows: readonly CatalogRow[],
    renames: readonly RenameForwardRow[],
  ): boolean {
    const key = [model.namespace, model.typeNormalized, model.modelId];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.readMeta("populated") !== "true") {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db.prepare(
        `DELETE FROM catalog WHERE namespace = ? AND type_normalized = ?
           AND model_id = ? AND is_pending = 0`,
      ).run(...key);
      this.db.prepare(
        `DELETE FROM catalog_renames WHERE namespace = ? AND type_normalized = ?
           AND model_id = ?`,
      ).run(...key);
      this.#writeUnlessPending(rows);
      const names = this.db.prepare(
        `SELECT DISTINCT data_name FROM catalog WHERE namespace = ?
           AND type_normalized = ? AND model_id = ?`,
      ).all(...key) as { data_name: string }[];
      for (const { data_name } of names) {
        this.recomputeGroupFlags(
          model.namespace,
          model.typeNormalized,
          model.modelId,
          data_name,
          () => {},
        );
      }
      const insertRename = this.db.prepare(
        `INSERT OR REPLACE INTO catalog_renames (
           namespace, type_normalized, model_id, data_name, renamed_to
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const rename of renames) {
        insertRename.run(
          rename.namespace,
          rename.type_normalized,
          rename.model_id,
          rename.data_name,
          rename.renamed_to,
        );
      }
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * drops the published rows and rename forwards of every namespace that is
   * neither own nor pulled; callers must skip a v3 catalog, which holds other
   * namespaces without a pull entry
   */
  dropFormerNamespaces(own: string): string[] {
    // left in place, it would pass own's rows off as pulled once own changes
    if (this.foreignSyncedAt(own) !== null) {
      this.db.prepare("DELETE FROM catalog_meta WHERE key = ?")
        .run(`foreign_synced:${own}`);
    }
    if (this.#formerNamespaces(own).length === 0) return [];
    let former: string[];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      former = this.#formerNamespaces(own);
      if (former.length > 0) {
        // before any row goes, so no reader trusts a half-dropped catalog
        this.invalidate({ rowsMoved: true });
        const dropRenames = this.db.prepare(
          "DELETE FROM catalog_renames WHERE namespace = ?",
        );
        for (const namespace of former) dropRenames.run(namespace);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    // the pull entry is read again per batch: a pull may land between two
    const dropRows = this.db.prepare(
      `DELETE FROM catalog WHERE rowid IN (
         SELECT rowid FROM catalog WHERE namespace = ? AND is_pending = 0
         LIMIT ${DROP_BATCH_ROWS}
       ) AND NOT EXISTS (SELECT 1 FROM catalog_meta WHERE key = ?)`,
    );
    for (const namespace of former) {
      const pullEntry = `foreign_synced:${namespace}`;
      while (Number(dropRows.run(namespace, pullEntry).changes) > 0);
    }
    return former;
  }

  #formerNamespaces(own: string): string[] {
    const published = this.db.prepare(
      "SELECT 1 FROM catalog WHERE namespace = ? AND is_pending = 0 LIMIT 1",
    );
    const former = new Set<string>();
    for (const table of ["catalog", "catalog_renames"]) {
      // one index seek per namespace, where DISTINCT would scan every row
      const next = this.db.prepare(
        `SELECT MIN(namespace) AS namespace FROM ${table} WHERE namespace > ?`,
      );
      let found = this.db.prepare(
        `SELECT MIN(namespace) AS namespace FROM ${table}`,
      ).get() as { namespace: string | null };
      while (found.namespace !== null) {
        const { namespace } = found;
        if (
          namespace !== own && this.foreignSyncedAt(namespace) === null &&
          (table === "catalog_renames" ||
            published.get(namespace) !== undefined)
        ) {
          former.add(namespace);
        }
        found = next.get(namespace) as { namespace: string | null };
      }
    }
    return [...former];
  }

  listPublishedRows(
    namespace: string,
    typesNormalized?: readonly string[],
  ): PublishedRowRef[] {
    const select =
      `SELECT namespace, type_normalized, model_id, data_name, version, id
         FROM catalog WHERE namespace = ? AND is_pending = 0`;
    if (typesNormalized === undefined) {
      return this.db.prepare(select).all(
        namespace,
      ) as unknown as PublishedRowRef[];
    }
    if (typesNormalized.length === 0) return [];
    const placeholders = typesNormalized.map(() => "?").join(", ");
    return this.db.prepare(
      `${select} AND type_normalized IN (${placeholders})`,
    ).all(namespace, ...typesNormalized) as unknown as PublishedRowRef[];
  }

  /**
   * re-checks each row in its transaction (published, same id, still gone);
   * leaves the generation, populated flag and rename forwards alone
   */
  removeVanishedRows(
    candidates: readonly PublishedRowRef[],
    stillGone: (row: PublishedRowRef) => boolean,
  ): number {
    if (candidates.length === 0) return 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.#removeVanished(candidates, stillGone);
      this.db.exec("COMMIT");
      return removed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * removeVanishedRows and upsertNamesRecomputingFlags in one transaction, for
   * a populated catalog that readers keep using
   */
  removeVanishedAndUpsert(
    candidates: readonly PublishedRowRef[],
    stillGone: (row: PublishedRowRef) => boolean,
    rows: readonly CatalogRow[],
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#removeVanished(candidates, stillGone);
      const written = this.#writeUnlessPending(rows);
      const groups = new Map(written.map((row) => [groupKeyOf(row), row]));
      for (const row of groups.values()) {
        this.recomputeGroupFlags(
          row.namespace,
          row.type_normalized,
          row.model_id,
          row.data_name,
          () => {},
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  #removeVanished(
    candidates: readonly PublishedRowRef[],
    stillGone: (row: PublishedRowRef) => boolean,
  ): number {
    const current = this.#prepareCached(
      `SELECT id FROM catalog WHERE ${NAME_COLUMNS} AND version = ?
         AND is_pending = 0`,
    );
    const remove = this.#prepareCached(
      `DELETE FROM catalog WHERE ${NAME_COLUMNS} AND version = ?
         AND is_pending = 0`,
    );
    const touched = new Map<string, PublishedRowRef>();
    let removed = 0;
    for (const row of candidates) {
      const key = [
        row.namespace,
        row.type_normalized,
        row.model_id,
        row.data_name,
        row.version,
      ] as const;
      const now = current.get(...key) as { id: string } | undefined;
      // a row written again since selection is someone else's to keep
      if (now === undefined || now.id !== row.id || !stillGone(row)) continue;
      remove.run(...key);
      removed++;
      touched.set(groupKeyOf(row), row);
    }
    for (const row of touched.values()) {
      this.recomputeGroupFlags(
        row.namespace,
        row.type_normalized,
        row.model_id,
        row.data_name,
        () => {},
      );
    }
    return removed;
  }

  #writeUnlessPending(
    rows: readonly CatalogRow[],
    computeFlags?: (rows: CatalogRow[]) => void,
  ): CatalogRow[] {
    const pending = new Set(
      (this.db.prepare(
        `SELECT namespace, type_normalized, model_id, data_name, version
           FROM catalog WHERE is_pending = 1`,
      ).all() as {
        namespace: string;
        type_normalized: string;
        model_id: string;
        data_name: string;
        version: number;
      }[]).map(rowKey),
    );
    const toWrite = rows.filter((row) => !pending.has(rowKey(row)));
    computeFlags?.(toWrite);
    const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO catalog (
          namespace, type_normalized, model_id, data_name, id, version, is_latest, is_step_latest, model_name,
          spec_name, data_type, content_type, lifetime, garbage_collection, lifecycle, owner_type,
          streaming, size, created_at, tags,
          owner_ref, workflow_run_id, workflow_name, job_name, step_name, source,
          is_pending, pending_pid, pending_host
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    for (const row of toWrite) {
      stmt.run(
        row.namespace,
        row.type_normalized,
        row.model_id,
        row.data_name,
        row.id,
        row.version,
        row.is_latest,
        row.is_step_latest,
        row.model_name,
        row.spec_name,
        row.data_type,
        row.content_type,
        row.lifetime,
        row.garbage_collection,
        row.lifecycle,
        row.owner_type,
        row.streaming,
        row.size,
        row.created_at,
        row.tags,
        row.owner_ref,
        row.workflow_run_id,
        row.workflow_name,
        row.job_name,
        row.step_name,
        row.source,
        row.is_pending ?? 0,
        row.pending_pid ?? 0,
        row.pending_host ?? "",
      );
    }
    return toWrite;
  }

  /**
   * namespace must be non-empty and every row must belong to it, since an
   * export speaks only for its own namespace and another's rows would replace
   * the reader's own; throws before writing
   */
  bulkUpsertForeign(
    namespace: string,
    rows: readonly CatalogRow[],
  ): void {
    if (namespace.length === 0) {
      throw new Error(
        "Foreign catalog rows need a namespace to be stored under",
      );
    }
    const stray = rows.find((row) => row.namespace !== namespace);
    if (stray) {
      throw new Error(
        `Foreign catalog rows pulled from namespace ${
          JSON.stringify(namespace)
        } include one for namespace ${JSON.stringify(stray.namespace)}`,
      );
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO catalog (
          namespace, type_normalized, model_id, data_name, id, version, is_latest, is_step_latest, model_name,
          spec_name, data_type, content_type, lifetime, garbage_collection, lifecycle, owner_type,
          streaming, size, created_at, tags,
          owner_ref, workflow_run_id, workflow_name, job_name, step_name, source,
          is_pending, pending_pid, pending_host
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        stmt.run(
          row.namespace,
          row.type_normalized,
          row.model_id,
          row.data_name,
          row.id,
          row.version,
          row.is_latest,
          row.is_step_latest,
          row.model_name,
          row.spec_name,
          row.data_type,
          row.content_type,
          row.lifetime,
          row.garbage_collection,
          row.lifecycle,
          row.owner_type,
          row.streaming,
          row.size,
          row.created_at,
          row.tags,
          row.owner_ref,
          row.workflow_run_id,
          row.workflow_name,
          row.job_name,
          row.step_name,
          row.source,
          row.is_pending ?? 0,
          row.pending_pid ?? 0,
          row.pending_host ?? "",
        );
      }
      const meta = this.db.prepare(
        "INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)",
      );
      meta.run(
        `foreign_synced:${namespace}`,
        new Date().toISOString(),
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  foreignSyncedAt(namespace: string): string | null {
    const stmt = this.db.prepare(
      "SELECT value FROM catalog_meta WHERE key = ?",
    );
    const row = stmt.get(`foreign_synced:${namespace}`) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  remove(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): void {
    const stmt = this.#prepareCached(
      "DELETE FROM catalog WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?",
    );
    stmt.run(namespace, typeNormalized, modelId, dataName);
  }

  recordRename(row: RenameForwardRow): void {
    this.#prepareCached(
      `INSERT OR REPLACE INTO catalog_renames (
         namespace, type_normalized, model_id, data_name, renamed_to
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      row.namespace,
      row.type_normalized,
      row.model_id,
      row.data_name,
      row.renamed_to,
    );
  }

  removeRename(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): void {
    this.#prepareCached(
      "DELETE FROM catalog_renames WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?",
    ).run(namespace, typeNormalized, modelId, dataName);
  }

  /**
   * backfill merges forwards like catalog rows, since a walk with gaps (lazy
   * hydration) must not drop one it couldn't see; data query confirms each hop
   * against the on-disk marker, so ended forwards are not followed
   */
  mergeRenames(rows: readonly RenameForwardRow[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO catalog_renames (
           namespace, type_normalized, model_id, data_name, renamed_to
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        stmt.run(
          row.namespace,
          row.type_normalized,
          row.model_id,
          row.data_name,
          row.renamed_to,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  findRenamesFrom(dataName: string): RenameForwardRow[] {
    return this.db.prepare(
      "SELECT * FROM catalog_renames WHERE data_name = ?",
    ).all(dataName) as unknown as RenameForwardRow[];
  }

  findRenameTarget(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): string | null {
    const row = this.db.prepare(
      "SELECT renamed_to FROM catalog_renames WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?",
    ).get(namespace, typeNormalized, modelId, dataName) as
      | { renamed_to: string }
      | undefined;
    return row?.renamed_to ?? null;
  }

  removeVersion(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
    version: number,
    computeFlags: (rows: CatalogRow[]) => void,
  ): void {
    this.bulkRemoveVersions(
      namespace,
      typeNormalized,
      modelId,
      dataName,
      [version],
      computeFlags,
    );
  }

  pendingVersions(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): Set<number> {
    const rows = this.db.prepare(
      `SELECT version FROM catalog
       WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?
         AND is_pending = 1`,
    ).all(namespace, typeNormalized, modelId, dataName) as {
      version: number;
    }[];
    return new Set(rows.map((r) => r.version));
  }

  hasSettledVersion(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
    version: number,
  ): boolean {
    return this.db.prepare(
      `SELECT 1 FROM catalog
       WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?
         AND version = ? AND is_pending = 0`,
    ).get(namespace, typeNormalized, modelId, dataName, version) !== undefined;
  }

  latestVersion(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): number | undefined {
    const row = this.#prepareCached(
      `SELECT MAX(version) AS version FROM catalog INDEXED BY idx_catalog_is_latest
       WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?
         AND is_latest = 1 AND is_pending = 0`,
    ).get(namespace, typeNormalized, modelId, dataName) as
      | { version: number | null }
      | undefined;
    return row?.version ?? undefined;
  }

  /**
   * published (not pending) versions with latest flag, size and model name;
   * rows of other namespaces are never read; used by doctor datastores and the
   * read warning's published check
   */
  versionKeys(
    namespace: string,
    group?: { typeNormalized: string; modelId: string; dataName: string },
  ): CatalogVersionKey[] {
    const clauses = ["namespace = ?", "is_pending = 0"];
    const params: string[] = [namespace];
    if (group !== undefined) {
      clauses.push("type_normalized = ?", "model_id = ?", "data_name = ?");
      params.push(group.typeNormalized, group.modelId, group.dataName);
    }
    return this.db.prepare(
      `SELECT type_normalized, model_id, data_name, version, is_latest, size,
              model_name
       FROM catalog WHERE ${clauses.join(" AND ")}
       ORDER BY type_normalized, model_id, data_name, version`,
    ).all(...params) as unknown as CatalogVersionKey[];
  }

  /** every data name one namespace indexes, through rows or a rename forward, for doctor datastores */
  dataNameCounts(namespace: string): CatalogDataNameCount[] {
    return (this.db.prepare(
      `SELECT type_normalized, model_id, data_name,
              SUM(rows) AS rows, MAX(pending) AS pending
       FROM (
         SELECT type_normalized, model_id, data_name,
                COUNT(*) AS rows, MAX(is_pending) AS pending
         FROM catalog WHERE namespace = ?
         GROUP BY type_normalized, model_id, data_name
         UNION ALL
         SELECT type_normalized, model_id, data_name, 0 AS rows, 0 AS pending
         FROM catalog_renames WHERE namespace = ?
       )
       GROUP BY type_normalized, model_id, data_name
       ORDER BY type_normalized, model_id, data_name`,
    ).all(namespace, namespace) as unknown as Array<{
      type_normalized: string;
      model_id: string;
      data_name: string;
      rows: number;
      pending: number;
    }>).map((row) => ({
      namespace,
      type_normalized: row.type_normalized,
      model_id: row.model_id,
      data_name: row.data_name,
      rows: row.rows,
      pending: row.pending === 1,
    }));
  }

  /** published versions with the tags that name their kind, for doctor datastores */
  versionKinds(namespace: string): CatalogVersionKind[] {
    return this.db.prepare(
      `SELECT type_normalized, model_id, data_name, version, model_name,
              data_type, spec_name, lifecycle,
              COALESCE(json_extract(tags, ?), '') AS record_kind
       FROM catalog WHERE namespace = ? AND is_pending = 0
       ORDER BY type_normalized, model_id, data_name, version`,
    ).all(
      `$."${RECORD_KIND_TAG}"`,
      namespace,
    ) as unknown as CatalogVersionKind[];
  }

  rowsCreatedBefore(
    namespace: string,
    cutoffIso: string,
    limit: number,
    after?: { createdAt: string; rowId: number },
    excludeTypes: readonly string[] = [],
  ): CatalogAgedRow[] {
    const clauses = ["created_at < ?", "namespace = ?", "is_pending = 0"];
    const params: (string | number)[] = [cutoffIso, namespace];
    if (after) {
      clauses.push("(created_at > ? OR (created_at = ? AND rowid > ?))");
      params.push(after.createdAt, after.createdAt, after.rowId);
    }
    if (excludeTypes.length > 0) {
      clauses.push(
        `type_normalized NOT IN (${excludeTypes.map(() => "?").join(", ")})`,
      );
      for (const type of excludeTypes) params.push(type);
    }
    params.push(limit);
    return this.db.prepare(
      `SELECT rowid AS row_id, type_normalized, model_id, data_name, version,
              created_at, size
       FROM catalog INDEXED BY idx_catalog_created_at
       WHERE ${clauses.join(" AND ")}
       ORDER BY created_at, rowid
       LIMIT ?`,
    ).all(...params) as unknown as CatalogAgedRow[];
  }

  /**
   * names that may hold more published versions than their latest declares: a
   * count above an integer limit, or more than one version under a duration.
   * Paged in key order after `after`; an empty column (unknown) is never listed.
   */
  namesOverDeclaredLimit(
    namespace: string,
    limit: number,
    after?: { typeNormalized: string; modelId: string; dataName: string },
  ): CatalogDeclaredLimitCandidate[] {
    const clauses = ["c.namespace = ?", "c.is_pending = 0"];
    const params: (string | number)[] = [namespace];
    if (after) {
      clauses.push("(c.type_normalized, c.model_id, c.data_name) > (?, ?, ?)");
      params.push(after.typeNormalized, after.modelId, after.dataName);
    }
    params.push(limit);
    return (this.db.prepare(
      `SELECT c.type_normalized, c.model_id, c.data_name,
              COUNT(*) AS versions,
              (SELECT l.garbage_collection FROM catalog l
                WHERE l.namespace = c.namespace
                  AND l.type_normalized = c.type_normalized
                  AND l.model_id = c.model_id
                  AND l.data_name = c.data_name
                  AND l.is_pending = 0
                ORDER BY l.version DESC LIMIT 1) AS declared
       FROM catalog c
       WHERE ${clauses.join(" AND ")}
       GROUP BY c.type_normalized, c.model_id, c.data_name
       HAVING versions > 1 AND declared != ''
         AND (declared GLOB '*[^0-9]*'
              OR versions > CAST(declared AS INTEGER))
       ORDER BY c.type_normalized, c.model_id, c.data_name
       LIMIT ?`,
    ).all(...params) as unknown as Array<
      Omit<CatalogDeclaredLimitCandidate, "garbage_collection"> & {
        declared: string;
      }
    >).map(({ declared, ...row }) => ({
      ...row,
      garbage_collection: declared,
    }));
  }

  versionTimes(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
  ): CatalogVersionTime[] {
    return this.db.prepare(
      `SELECT version, created_at, size FROM catalog
       WHERE namespace = ? AND type_normalized = ? AND model_id = ?
         AND data_name = ? AND is_pending = 0
       ORDER BY version`,
    ).all(
      namespace,
      typeNormalized,
      modelId,
      dataName,
    ) as unknown as CatalogVersionTime[];
  }

  /**
   * clears the pending mark and writer identity (flags stay 0 until the caller
   * promotes the row), or removes the row when keep is false
   */
  settlePending(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
    version: number,
    keep: boolean,
  ): void {
    const where =
      "namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND version = ? AND is_pending = 1";
    this.db.prepare(
      keep
        ? `UPDATE catalog SET is_pending = 0, pending_pid = 0, pending_host = '' WHERE ${where}`
        : `DELETE FROM catalog WHERE ${where}`,
    ).run(namespace, typeNormalized, modelId, dataName, version);
  }

  pendingRows(
    namespace: string,
    typeNormalized: string,
    modelId: string,
  ): CatalogRow[] {
    return this.db.prepare(PENDING_ROWS_SQL).all(
      namespace,
      typeNormalized,
      modelId,
    ) as unknown as CatalogRow[];
  }

  iterate(): IterableIterator<CatalogRow> {
    return this.#visible(iterateRowsOf(this.db));
  }

  #visible(rows: Iterable<CatalogRow>): IterableIterator<CatalogRow> {
    return visibleRows(rows, this.#hidden, (row) => row);
  }

  /** for rows of one namespace that do not carry its column */
  #visibleIn<T extends { readonly model_id: string }>(
    namespace: string,
    rows: Iterable<T>,
  ): IterableIterator<T> {
    return visibleRows(
      rows,
      this.#hidden,
      ({ model_id }) => ({ namespace, model_id }),
    );
  }

  /** added to a WHERE that cannot be filtered after it, as with a LIMIT */
  #visibleSql(): { readonly clause: string; readonly params: string[] } {
    const owners = [...this.#hidden() ?? []].flatMap((
      [namespace, { withoutData }],
    ) => [...withoutData].map((id) => `${namespace}/${id}`));
    return owners.length === 0 ? { clause: "", params: [] } : {
      clause:
        " AND namespace || '/' || model_id NOT IN (SELECT value FROM json_each(?))",
      params: [JSON.stringify(owners)],
    };
  }

  iterateFiltered(
    whereClause: string,
    params: readonly (string | number)[],
  ): IterableIterator<CatalogRow> {
    return this.#visible(iterateFilteredRowsOf(this.db, whereClause, params));
  }

  iterateSorted(
    whereClause: string,
    params: readonly (string | number)[],
    order: CatalogSortOrder,
  ): IterableIterator<SortedCatalogRow> {
    return visibleRows(
      iterateSortedRowsOf(this.db, whereClause, params, order),
      this.#hidden,
      ({ row }) => row,
    );
  }

  iterateNamespace(namespace: string): IterableIterator<CatalogRow> {
    return iterateKeysetRowsOf(this.db, "namespace = ?", [namespace]);
  }

  findLatestRow(
    modelName: string,
    dataName: string,
    namespace?: string,
    excludeModelTypes: readonly string[] = [],
  ): CatalogRow | null {
    const clauses = ["model_name = ?", "data_name = ?", "is_latest = 1"];
    const params: string[] = [modelName, dataName];
    if (namespace !== undefined) {
      clauses.push("namespace = ?");
      params.push(namespace);
    }
    if (excludeModelTypes.length > 0) {
      clauses.push(
        `type_normalized NOT IN (${
          excludeModelTypes.map(() => "?").join(", ")
        })`,
      );
      for (const type of excludeModelTypes) params.push(type);
    }
    const visible = this.#visibleSql();
    const stmt = this.db.prepare(
      `SELECT * FROM catalog WHERE ${
        clauses.join(" AND ")
      }${visible.clause} ORDER BY rowid DESC LIMIT 1`,
    );
    return (stmt.get(...params, ...visible.params) as unknown as CatalogRow) ??
      null;
  }

  /**
   * owners whose latest, non-deleted rows name `idOrName` as their behavior
   * name or id, one per type and id, named as its newest matching row; a
   * behavior renamed before deletion is still one owner
   */
  recordedOwners(
    idOrName: string,
    namespace: string,
    dataName?: string,
  ): CatalogRecordedOwner[] {
    const clauses = [
      "(model_name = ? OR model_id = ?)",
      "namespace = ?",
      "is_latest = 1",
      "lifecycle != 'deleted'",
      "type_normalized != 'workflow'",
    ];
    const params: string[] = [idOrName, idOrName, namespace];
    if (dataName !== undefined) {
      clauses.push("data_name = ?");
      params.push(dataName);
    }
    // SQLite takes model_name from the row holding MAX(created_at)
    const stmt = this.db.prepare(
      `SELECT type_normalized, model_id, model_name, MAX(created_at)
       FROM catalog
       WHERE ${clauses.join(" AND ")}
       GROUP BY type_normalized, model_id
       ORDER BY type_normalized, model_id`,
    );
    return [
      ...this.#visibleIn(
        namespace,
        stmt.all(...params) as unknown as CatalogRecordedOwner[],
      ),
    ].map((row) => ({
      type_normalized: row.type_normalized,
      model_id: row.model_id,
      model_name: row.model_name,
    }));
  }

  /** the owners with any version of a data name written under a behavior name */
  ownersByModelName(
    modelName: string,
    dataName: string,
    namespace: string,
  ): Array<{ type_normalized: string; model_id: string }> {
    const stmt = this.db.prepare(OWNERS_BY_MODEL_NAME_SQL);
    return [
      ...this.#visibleIn(
        namespace,
        stmt.all(modelName, dataName, namespace) as Array<
          { type_normalized: string; model_id: string }
        >,
      ),
    ];
  }

  latestOwnerVersions(
    typeNormalized: string,
    modelId: string,
    namespace: string,
  ): Array<{ data_name: string; version: number }> {
    const stmt = this.db.prepare(
      `SELECT data_name, version FROM catalog
       WHERE type_normalized = ? AND model_id = ? AND namespace = ?
         AND is_latest = 1 AND lifecycle != 'deleted'`,
    );
    return stmt.all(typeNormalized, modelId, namespace) as Array<
      { data_name: string; version: number }
    >;
  }

  /**
   * the spec-latest versions of one owner that are not their name's latest,
   * each with the newest published version the catalog knows for the name
   */
  olderSpecLatestVersions(
    typeNormalized: string,
    modelId: string,
    namespace: string,
  ): Array<
    {
      data_name: string;
      version: number;
      spec_name: string;
      known_latest: number;
    }
  > {
    const stmt = this.db.prepare(
      `SELECT data_name, version, spec_name,
         (SELECT MAX(newest.version) FROM catalog newest
          WHERE newest.namespace = catalog.namespace
            AND newest.type_normalized = catalog.type_normalized
            AND newest.model_id = catalog.model_id
            AND newest.data_name = catalog.data_name
            AND newest.is_pending = 0) AS known_latest
       FROM catalog
       WHERE type_normalized = ? AND model_id = ? AND namespace = ?
         AND is_latest = 0 AND lifecycle != 'deleted' AND spec_name != ''
         AND ${SPEC_LATEST_ROWS}`,
    );
    return stmt.all(typeNormalized, modelId, namespace) as Array<
      {
        data_name: string;
        version: number;
        spec_name: string;
        known_latest: number;
      }
    >;
  }

  /** every behavior name any non-deleted version of the owner's data was written under */
  recordedNames(
    typeNormalized: string,
    modelId: string,
    namespace: string,
  ): string[] {
    const stmt = this.db.prepare(
      `SELECT DISTINCT model_name FROM catalog
       WHERE type_normalized = ? AND model_id = ? AND namespace = ?
         AND lifecycle != 'deleted'
       ORDER BY model_name`,
    );
    return (stmt.all(typeNormalized, modelId, namespace) as Array<
      { model_name: string }
    >).map((row) => row.model_name);
  }

  findLatestRowsBySpecName(
    modelName: string,
    specName: string,
    namespace?: string,
  ): CatalogRow[] {
    if (namespace !== undefined) {
      const stmt = this.db.prepare(
        `SELECT * FROM catalog
         WHERE model_name = ? AND spec_name = ? AND is_latest = 1 AND namespace = ?`,
      );
      return [
        ...this.#visible(
          stmt.all(modelName, specName, namespace) as unknown as CatalogRow[],
        ),
      ];
    }
    const stmt = this.db.prepare(
      `SELECT * FROM catalog
       WHERE model_name = ? AND spec_name = ? AND is_latest = 1`,
    );
    return [
      ...this.#visible(
        stmt.all(modelName, specName) as unknown as CatalogRow[],
      ),
    ];
  }

  count(): number {
    const stmt = this.db.prepare("SELECT COUNT(*) as cnt FROM catalog");
    const row = stmt.get() as { cnt: number };
    return row.cnt;
  }

  /**
   * exists so doctor datastores can compare the index with the on-disk walk
   * without DataQueryService, whose query would trigger the very backfill being
   * diagnosed and repair or damage the state first
   */
  latestRowCountsByType(namespace?: string): Map<string, number> {
    const stmt = namespace !== undefined
      ? this.db.prepare(
        `SELECT type_normalized, COUNT(*) as cnt FROM catalog
           WHERE is_latest = 1 AND namespace = ?
           GROUP BY type_normalized`,
      )
      : this.db.prepare(
        `SELECT type_normalized, COUNT(*) as cnt FROM catalog
           WHERE is_latest = 1
           GROUP BY type_normalized`,
      );
    const rows =
      (namespace !== undefined
        ? stmt.all(namespace)
        : stmt.all()) as unknown as Array<
          { type_normalized: string; cnt: number }
        >;
    return new Map(rows.map((r) => [r.type_normalized, r.cnt]));
  }

  isPopulated(): boolean {
    this.invalidateOnForeignWrites();
    return this.readMeta("populated") === "true";
  }

  /** invalidate and clearRows carry the key forward; a bump that skips the carry makes this false */
  wasPopulated(): boolean {
    return this.readMeta(POPULATED_ONCE_KEY) === String(this.generation());
  }

  /**
   * with ifGeneration, does nothing when the catalog was invalidated since: a
   * backfill that walked the disk before the invalidation must not mark it
   * fresh
   */
  markPopulated(ifGeneration?: number): void {
    if (ifGeneration === undefined) {
      this.writeMeta("populated", "true");
      this.writeMeta(POPULATED_ONCE_KEY, String(this.generation()));
      return;
    }
    // One statement for both keys, so an invalidation or rebuild committed by
    // another connection cannot land between the generation check and a write.
    this.db.prepare(
      `INSERT OR REPLACE INTO catalog_meta (key, value)
       SELECT key, value FROM (
         SELECT 'populated' AS key, 'true' AS value UNION ALL SELECT ?, ?
       )
       WHERE CAST(COALESCE(
         (SELECT value FROM catalog_meta WHERE key = 'generation'), '0'
       ) AS INTEGER) = ?`,
    ).run(POPULATED_ONCE_KEY, String(ifGeneration), ifGeneration);
  }

  // a no-op unless the key names the generation just left, so a bump that
  // skipped the carry (an older binary's) leaves it behind until a population
  private carryPopulatedOnce(previous: number): void {
    this.db.prepare(
      "UPDATE catalog_meta SET value = ? WHERE key = ? AND value = ?",
    ).run(String(previous + 1), POPULATED_ONCE_KEY, String(previous));
  }

  /**
   * rowsMoved, when rows name paths that no longer hold them (a namespace
   * migration, a new datastore), also forgets the catalog was ever complete
   */
  invalidate(options?: { rowsMoved?: boolean }): void {
    // advanced first, in one statement so no bump is lost: a markPopulated of
    // the old generation is then rejected, and one landing before is undone
    // by the delete below
    const { value } = this.db.prepare(
      `INSERT INTO catalog_meta (key, value) VALUES ('generation', '1')
       ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
       RETURNING value`,
    ).get() as { value: string | number };
    if (options?.rowsMoved !== true) {
      this.carryPopulatedOnce(Number(value) - 1);
    }
    this.db.prepare(
      "DELETE FROM catalog_meta WHERE key IN ('populated', ?)",
    ).run(options?.rowsMoved === true ? POPULATED_ONCE_KEY : "populated");
  }

  /**
   * the catalog is the checkout's while its rows describe one cache, so another
   * directory than the one recorded empties its claim to be complete.
   * `unrecordedMoved` says what a catalog with no record is taken for
   */
  useCacheDirectory(directory: string, unrecordedMoved: boolean): void {
    const recorded = this.readMeta(CACHE_DIRECTORY_KEY);
    if (recorded === directory) return;
    // recorded last, so an interruption repeats the invalidation
    if (recorded !== undefined || unrecordedMoved) {
      this.invalidate({ rowsMoved: true });
    }
    this.writeMeta(CACHE_DIRECTORY_KEY, directory);
  }

  /**
   * keeps the populated mark and advances generation, so a reader never sees an
   * unpopulated catalog and backfills from disk while the caller rebuilds it; a
   * rename row is offered without a version
   */
  clearRows(clears: (row: CatalogRowKey) => boolean): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare(
        "SELECT namespace, type_normalized, model_id, data_name, version FROM catalog",
      ).all() as unknown as Required<CatalogRowKey>[];
      const deleteRow = this.db.prepare(
        "DELETE FROM catalog WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND version = ?",
      );
      for (const row of rows) {
        if (!clears(row)) continue;
        deleteRow.run(
          row.namespace,
          row.type_normalized,
          row.model_id,
          row.data_name,
          row.version,
        );
      }
      const generation = this.#clearRenamesAndAdvance(clears);
      this.db.exec("COMMIT");
      return generation;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * clearRows in several transactions of about sliceMs each, awaiting between
   * after each but the last; generation advances in the last, so a crash part
   * way leaves it as it was and every name a slice cleared dirty
   */
  async clearRowsInSlices(
    clears: (row: CatalogRowKey) => boolean,
    between: () => Promise<void>,
    sliceMs: number,
    pageRows = CLEAR_PAGE_ROWS,
  ): Promise<number> {
    const columns = "namespace, type_normalized, model_id, data_name, version";
    const first = this.db.prepare(
      `SELECT ${columns} FROM catalog ORDER BY ${columns} LIMIT ${pageRows}`,
    );
    const after = this.db.prepare(
      `SELECT ${columns} FROM catalog WHERE (${columns}) > (?, ?, ?, ?, ?) ORDER BY ${columns} LIMIT ${pageRows}`,
    );
    const deleteRow = this.db.prepare(
      "DELETE FROM catalog WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND version = ?",
    );
    let last: Required<CatalogRowKey> | undefined;
    for (;;) {
      let done = false;
      let generation = 0;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const until = performance.now() + sliceMs;
        do {
          const rows = (last === undefined ? first.all() : after.all(
            last.namespace,
            last.type_normalized,
            last.model_id,
            last.data_name,
            last.version,
          )) as unknown as Required<CatalogRowKey>[];
          for (const row of rows) {
            if (!clears(row)) continue;
            deleteRow.run(
              row.namespace,
              row.type_normalized,
              row.model_id,
              row.data_name,
              row.version,
            );
          }
          if (rows.length < pageRows) {
            done = true;
            break;
          }
          last = rows[rows.length - 1];
        } while (performance.now() < until);
        if (done) generation = this.#clearRenamesAndAdvance(clears);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      if (done) return generation;
      await between();
    }
  }

  #clearRenamesAndAdvance(clears: (row: CatalogRowKey) => boolean): number {
    const renames = this.db.prepare(
      "SELECT namespace, type_normalized, model_id, data_name FROM catalog_renames",
    ).all() as unknown as CatalogRowKey[];
    const deleteRename = this.db.prepare(
      "DELETE FROM catalog_renames WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?",
    );
    for (const row of renames) {
      if (!clears(row)) continue;
      deleteRename.run(
        row.namespace,
        row.type_normalized,
        row.model_id,
        row.data_name,
      );
    }
    const generation = this.generation() + 1;
    this.writeMeta("generation", String(generation));
    this.carryPopulatedOnce(generation - 1);
    return generation;
  }

  generation(): number {
    return Number(this.readMeta("generation") ?? "0");
  }

  /**
   * never in createSchema, so a catalog no read model takes over keeps its
   * schema; triggers a migration dropped come back with a new start time
   */
  ensureDirtyTracking(now: number): void {
    if (this.dirtyTrackingSince() !== undefined) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        this.#dirtyTriggers() !== DIRTY_TRIGGER_COUNT ||
        this.readMeta("dirty_tracking_since") === undefined
      ) {
        this.db.exec(DIRTY_TRACKING_SQL);
        this.writeMeta("dirty_tracking_since", String(now));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** like ensureDirtyTracking: the start is set once, with the table */
  ensureTouchedTracking(now: number): void {
    if (this.touchedTrackingSince() !== undefined) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(TOUCHED_TRACKING_SQL);
      ensureTouchedInstanceColumn(this.db);
      if (this.readMeta("touched_tracking_since") === undefined) {
        this.writeMeta("touched_tracking_since", String(now));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** undefined when the table is missing: no touched scope can be trusted */
  touchedTrackingSince(): number | undefined {
    if (!this.#hasTable("catalog_touched")) return undefined;
    const since = this.readMeta("touched_tracking_since");
    return since === undefined ? undefined : Number(since);
  }

  touchedScopes(): CatalogTouchedScope[] {
    if (!this.#hasTable("catalog_touched")) return [];
    // a read: a table an older swamp made, not migrated yet, holds only its rows
    const instance = (this.db.prepare("PRAGMA table_info(catalog_touched)")
        .all() as { name: string }[]).some((c) => c.name === "instance")
      ? "instance"
      : "'' AS instance";
    return (this.db.prepare(
      `SELECT id, unit_id, namespace, scope, type_normalized, model_id, data_name, ${instance} FROM catalog_touched ORDER BY id`,
    ).all() as unknown as CatalogTouchedScope[]).map((row) => ({ ...row }));
  }

  /** what a recovery repaired: the scopes it read, by id */
  forgetTouched(ids: readonly number[]): void {
    if (ids.length === 0 || !this.#hasTable("catalog_touched")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const forget = this.#prepareCached(
        "DELETE FROM catalog_touched WHERE id = ?",
      );
      for (const id of ids) forget.run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * a unit whose commits are confirmed: its scopes go, and each of its names
   * stops being dirty unless a pin or another unit's scope still holds it
   */
  releaseUnit(unitId: string, names: readonly CatalogDataName[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const touched = this.#hasTable("catalog_touched");
      const all = [...names];
      if (touched) {
        for (
          const name of this.db.prepare(
            "SELECT DISTINCT namespace, type_normalized, model_id, data_name FROM catalog_touched WHERE unit_id = ? AND data_name != ''",
          ).all(unitId) as unknown as CatalogDataName[]
        ) {
          all.push(name);
        }
        this.#prepareCached("DELETE FROM catalog_touched WHERE unit_id = ?")
          .run(unitId);
      }
      if (this.#hasTable("catalog_finished_writes")) {
        this.#prepareCached(
          "DELETE FROM catalog_finished_writes WHERE unit_id = ?",
        ).run(unitId);
      }
      if (this.#hasDirtyTable()) {
        const forget = this.#prepareCached(
          `DELETE FROM catalog_dirty WHERE ${DIRTY_NAME_WHERE}
             AND NOT EXISTS (SELECT 1 FROM catalog_dirty_pins AS p WHERE p.namespace = catalog_dirty.namespace AND p.type_normalized = catalog_dirty.type_normalized AND p.model_id = catalog_dirty.model_id AND p.data_name = catalog_dirty.data_name)` +
            (touched
              ? " AND NOT EXISTS (SELECT 1 FROM catalog_touched AS t WHERE t.namespace = catalog_dirty.namespace AND t.type_normalized = catalog_dirty.type_normalized AND t.model_id = catalog_dirty.model_id AND t.data_name = catalog_dirty.data_name)"
              : ""),
        );
        for (const name of all) forget.run(...dataNameArgs(name));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  #hasTable(name: string): boolean {
    return this.#prepareCached(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(name) !== undefined;
  }

  /** undefined when the triggers are missing: no dirty name can be trusted */
  dirtyTrackingSince(): number | undefined {
    if (this.#dirtyTriggers() !== DIRTY_TRIGGER_COUNT) return undefined;
    const since = this.readMeta("dirty_tracking_since");
    return since === undefined ? undefined : Number(since);
  }

  #dirtyTriggers(): number {
    return (this.#prepareCached(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN (${
        DIRTY_TRIGGER_NAMES.map((name) => `'${name}'`).join(", ")
      })`,
    ).get() as { n: number }).n;
  }

  #hasDirtyTable(): boolean {
    return this.#prepareCached(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'catalog_dirty'",
    ).get() !== undefined;
  }

  dirtyNames(): CatalogDataName[] {
    if (!this.#hasDirtyTable()) return [];
    return this.db.prepare(
      "SELECT namespace, type_normalized, model_id, data_name FROM catalog_dirty ORDER BY 1, 2, 3, 4",
    ).all() as unknown as CatalogDataName[];
  }

  dirtyPins(): CatalogDirtyPin[] {
    if (!this.#hasDirtyTable()) return [];
    return this.db.prepare(
      "SELECT namespace, type_normalized, model_id, data_name, partition, txn_id FROM catalog_dirty_pins ORDER BY 1, 2, 3, 4, 5, 6",
    ).all() as unknown as CatalogDirtyPin[];
  }

  forgetDirty(names: readonly CatalogDataName[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#forgetDirtyNames(names);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  #forgetDirtyNames(names: readonly CatalogDataName[]): void {
    if (names.length === 0 || !this.#hasDirtyTable()) return;
    const dirty = this.#prepareCached(
      `DELETE FROM catalog_dirty WHERE ${DIRTY_NAME_WHERE}`,
    );
    const pins = this.#prepareCached(
      `DELETE FROM catalog_dirty_pins WHERE ${DIRTY_NAME_WHERE}`,
    );
    for (const name of names) {
      dirty.run(...dataNameArgs(name));
      pins.run(...dataNameArgs(name));
    }
  }

  /** what a full rebuild leaves: no name dirty, and no full recovery owed */
  forgetAllDirty(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.#hasDirtyTable()) {
        this.db.exec(
          "DELETE FROM catalog_dirty; DELETE FROM catalog_dirty_pins;",
        );
      }
      if (this.#hasTable("catalog_touched")) {
        this.db.exec("DELETE FROM catalog_touched;");
      }
      this.db.prepare(
        "DELETE FROM catalog_meta WHERE key = 'full_recovery_required'",
      ).run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * a clean teardown's: pins the names of commits not landed yet, drops the
   * pins of landed ones, and forgets every dirty name no pin holds
   */
  releaseDirty(
    pins: readonly CatalogDirtyPin[],
    landed: readonly { readonly partition: string; readonly txn_id: string }[],
    keepUnits: readonly string[] = [],
    instance?: string,
  ): void {
    if (!this.#hasDirtyTable()) return;
    const touched = this.#hasTable("catalog_touched");
    if (touched && instance !== undefined) ensureTouchedInstanceColumn(this.db);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (touched) {
        const keep = new Set(keepUnits);
        const forget = this.#prepareCached(
          "DELETE FROM catalog_touched WHERE unit_id = ?",
        );
        // another live writer's rows keep its names dirty until it ends
        const units = instance === undefined
          ? this.db.prepare("SELECT DISTINCT unit_id FROM catalog_touched")
            .all()
          : this.db.prepare(
            "SELECT DISTINCT unit_id FROM catalog_touched WHERE instance = ?",
          ).all(instance);
        for (
          const { unit_id } of units as { unit_id: string }[]
        ) {
          if (!keep.has(unit_id)) forget.run(unit_id);
        }
      }
      if (
        instance !== undefined && this.#hasTable("catalog_finished_writes")
      ) {
        this.#prepareCached(
          "DELETE FROM catalog_finished_writes WHERE instance = ?",
        ).run(instance);
      }
      const pin = this.#prepareCached(
        "INSERT OR IGNORE INTO catalog_dirty_pins (namespace, type_normalized, model_id, data_name, partition, txn_id) VALUES (?, ?, ?, ?, ?, ?)",
      );
      // a pinned name is dirty even when its write changed no catalog row
      const mark = this.#prepareCached(
        "INSERT OR IGNORE INTO catalog_dirty (namespace, type_normalized, model_id, data_name) VALUES (?, ?, ?, ?)",
      );
      for (const p of pins) {
        pin.run(...dataNameArgs(p), p.partition, p.txn_id);
        mark.run(...dataNameArgs(p));
      }
      const unpin = this.#prepareCached(
        "DELETE FROM catalog_dirty_pins WHERE partition = ? AND txn_id = ?",
      );
      for (const l of landed) unpin.run(l.partition, l.txn_id);
      this.db.exec(
        "DELETE FROM catalog_dirty WHERE NOT EXISTS (SELECT 1 FROM catalog_dirty_pins AS p " +
          "WHERE p.namespace = catalog_dirty.namespace AND p.type_normalized = catalog_dirty.type_normalized " +
          "AND p.model_id = catalog_dirty.model_id AND p.data_name = catalog_dirty.data_name)" +
          (touched
            ? " AND NOT EXISTS (SELECT 1 FROM catalog_touched AS t WHERE t.namespace = catalog_dirty.namespace " +
              "AND t.type_normalized = catalog_dirty.type_normalized AND t.model_id = catalog_dirty.model_id " +
              "AND t.data_name = catalog_dirty.data_name)"
            : ""),
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** files were copied in keeping their times: only a full recovery sees them */
  markFullRecoveryRequired(): void {
    this.writeMeta("full_recovery_required", "1");
  }

  fullRecoveryRequired(): boolean {
    return this.readMeta("full_recovery_required") === "1";
  }

  #clearNames(
    names: readonly CatalogDataName[],
    clears: (row: CatalogRowKey) => boolean,
  ): void {
    const rows = this.#prepareCached(
      `SELECT version FROM catalog WHERE ${DIRTY_NAME_WHERE}`,
    );
    const deleteRow = this.#prepareCached(
      `DELETE FROM catalog WHERE ${DIRTY_NAME_WHERE} AND version = ?`,
    );
    const deleteRename = this.#prepareCached(
      `DELETE FROM catalog_renames WHERE ${DIRTY_NAME_WHERE}`,
    );
    for (const name of names) {
      const args = dataNameArgs(name);
      for (const { version } of rows.all(...args) as { version: number }[]) {
        if (clears({ ...name, version })) deleteRow.run(...args, version);
      }
      if (clears(name)) deleteRename.run(...args);
    }
  }

  #reconcileNames(
    names: readonly CatalogDataName[],
    clears: (row: CatalogRowKey) => boolean,
    apply: (writer: CatalogWriter) => void,
  ): void {
    // A scratch catalog runs the same writer code, so flags and forwards come
    // out exactly as a clear and replay here would leave them.
    const scratch = new CatalogStore(":memory:");
    try {
      const before = names.map((name) => this.#nameContents(name));
      scratch.db.exec("BEGIN");
      for (const [index, name] of names.entries()) {
        for (const row of before[index].rows) {
          if (!clears({ ...name, version: row.version })) scratch.upsert(row);
        }
        const rename = before[index].rename;
        if (rename !== undefined && !clears(name)) scratch.recordRename(rename);
      }
      scratch.db.exec("COMMIT");
      scratch.applyInTransaction(apply);
      const deleteRow = this.#prepareCached(
        `DELETE FROM catalog WHERE ${DIRTY_NAME_WHERE} AND version = ?`,
      );
      for (const [index, name] of names.entries()) {
        const after = scratch.#nameContents(name);
        const kept = new Map(
          after.rows.map((row) => [row.version, JSON.stringify(row)]),
        );
        for (const row of before[index].rows) {
          if (!kept.has(row.version)) {
            deleteRow.run(...dataNameArgs(name), row.version);
          }
        }
        const held = new Map(
          before[index].rows.map((row) => [row.version, JSON.stringify(row)]),
        );
        for (const row of after.rows) {
          if (held.get(row.version) !== kept.get(row.version)) this.upsert(row);
        }
        const was = before[index].rename;
        const is = after.rename;
        if (is === undefined) {
          if (was !== undefined) {
            this.removeRename(
              name.namespace,
              name.type_normalized,
              name.model_id,
              name.data_name,
            );
          }
        } else if (was?.renamed_to !== is.renamed_to) {
          this.recordRename(is);
        }
      }
    } finally {
      scratch.close();
    }
  }

  /** each name's version rows, by its position in names */
  versionRowCounts(names: readonly CatalogDataName[]): number[] {
    const count = this.#prepareCached(
      `SELECT COUNT(*) AS n FROM catalog WHERE ${DIRTY_NAME_WHERE}`,
    );
    return names.map((name) =>
      (count.get(...dataNameArgs(name)) as { n: number }).n
    );
  }

  #nameContents(
    name: CatalogDataName,
  ): { rows: CatalogRow[]; rename: RenameForwardRow | undefined } {
    const rows = (this.#prepareCached(
      `SELECT * FROM catalog WHERE ${DIRTY_NAME_WHERE} ORDER BY version`,
    ).all(...dataNameArgs(name)) as unknown as CatalogRow[]).map((row) => ({
      ...row,
    }));
    const rename = this.#prepareCached(
      `SELECT namespace, type_normalized, model_id, data_name, renamed_to FROM catalog_renames WHERE ${DIRTY_NAME_WHERE}`,
    ).get(...dataNameArgs(name)) as unknown as RenameForwardRow | undefined;
    return {
      rows,
      rename: rename === undefined ? undefined : { ...rename },
    };
  }

  /**
   * no-op without a tracker; best effort since the data is already committed:
   * an unwritable token only delays other repositories noticing, and must not
   * fail the write
   */
  recordLocalWrite(): void {
    if (!this.writeTracker) return;
    try {
      this.writeTracker.recordWrite(this.writerId());
    } catch (error) {
      logger
        .warn`Could not record a write for catalogs sharing this datastore: ${error}`;
    }
  }

  private invalidateOnForeignWrites(): void {
    if (!this.writeTracker) return;
    let seen: string;
    try {
      seen = this.writeTracker.foreignTokens(this.writerId());
    } catch (error) {
      // Unable to tell whether another repository wrote: treat the catalog
      // as stale rather than failing the read.
      logger
        .warn`Could not read writes by catalogs sharing this datastore: ${error}`;
      this.invalidate();
      return;
    }
    if (seen === (this.readMeta("foreign_writers") ?? "{}")) return;
    this.invalidate();
    this.writeMeta("foreign_writers", seen);
  }

  /**
   * A random id for this catalog's token. Not derived from the path, so two
   * machines with the same repository path never share one.
   */
  private writerId(): string {
    let id = this.readMeta("writer_id");
    if (!id) {
      id = crypto.randomUUID();
      this.writeMeta("writer_id", id);
    }
    return id;
  }

  private readMeta(key: string): string | undefined {
    const row = this.db.prepare(
      "SELECT value FROM catalog_meta WHERE key = ?",
    ).get(key) as { value: string } | undefined;
    return row?.value;
  }

  private writeMeta(key: string, value: string): void {
    this.db.prepare(
      "INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)",
    ).run(key, value);
  }

  distinctValues(
    column:
      | "id"
      | "data_name"
      | "version"
      | "created_at"
      | "model_name"
      | "type_normalized"
      | "spec_name"
      | "data_type"
      | "content_type"
      | "lifetime"
      | "owner_type"
      | "size"
      | "owner_ref"
      | "workflow_run_id"
      | "workflow_name"
      | "job_name"
      | "step_name"
      | "source",
  ): string[] {
    const ALLOWED = new Set([
      "id",
      "data_name",
      "version",
      "created_at",
      "model_name",
      "type_normalized",
      "spec_name",
      "data_type",
      "content_type",
      "lifetime",
      "owner_type",
      "size",
      "owner_ref",
      "workflow_run_id",
      "workflow_name",
      "job_name",
      "step_name",
      "source",
    ]);
    if (!ALLOWED.has(column)) return [];
    const visible = this.#visibleSql();
    const stmt = this.db.prepare(
      `SELECT DISTINCT ${column} FROM catalog WHERE ${column} != ''${visible.clause} ORDER BY ${column}`,
    );
    return (stmt.all(...visible.params) as Record<string, unknown>[]).map((
      row,
    ) => String(row[column]));
  }

  distinctTagKeys(): string[] {
    const keys = new Set<string>();
    for (const row of this.iterate()) {
      try {
        const tags = JSON.parse(row.tags) as Record<string, string>;
        for (const key of Object.keys(tags)) {
          keys.add(key);
        }
      } catch {
        // Skip invalid JSON
      }
    }
    return [...keys].sort();
  }

  distinctTagValues(tagKey: string): string[] {
    const values = new Set<string>();
    for (const row of this.iterate()) {
      try {
        const tags = JSON.parse(row.tags) as Record<string, string>;
        if (tagKey in tags) {
          values.add(tags[tagKey]);
        }
      } catch {
        // Skip invalid JSON
      }
    }
    return [...values].sort();
  }

  checkpoint(): CatalogCheckpointStats {
    // TRUNCATE waits, holding off writers, for every reader to reach the WAL's
    // end; a query's snapshot reader may be parked in serve's thread, where the
    // wait would block the turn it needs to finish, so copy what it can instead
    this.db.exec("PRAGMA busy_timeout=0");
    let row: { busy: number; log: number; checkpointed: number };
    try {
      row = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
        busy: number;
        log: number;
        checkpointed: number;
      };
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    }
    return {
      walPagesTotal: row.log,
      walPagesCheckpointed: row.checkpointed,
    };
  }

  /**
   * recomputes latest flags in SQL by computeLatestFlags rules, so computeFlags
   * is unused; restores is_step_latest for a step whose latest was removed;
   * pending rows are left out; rolled back on failure
   */
  bulkRemoveVersions(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
    versions: readonly number[],
    computeFlags: (rows: CatalogRow[]) => void,
  ): void {
    if (versions.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#removeVersionRows(
        namespace,
        typeNormalized,
        modelId,
        dataName,
        versions,
        computeFlags,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * writer methods make the same changes as the store's without their own
   * transaction; commits once apply returns, rolls back and rethrows on a
   * throw, instead of one transaction per action
   */
  applyInTransaction(
    apply: (writer: CatalogWriter) => void,
    options: {
      /** committed work, which marks no name dirty and clears none */
      readonly committed?: boolean;
    } = {},
  ): void {
    const writer: CatalogWriter = {
      upsertNewVersion: (row) => this.#upsertNewVersionRows(row),
      insertNameRows: (rows, computeFlags) =>
        this.#insertNameRows(rows, computeFlags),
      removeVersion: (
        namespace,
        typeNormalized,
        modelId,
        dataName,
        version,
        computeFlags,
      ) =>
        this.#removeVersionRows(
          namespace,
          typeNormalized,
          modelId,
          dataName,
          [version],
          computeFlags,
        ),
      remove: (namespace, typeNormalized, modelId, dataName) =>
        this.remove(namespace, typeNormalized, modelId, dataName),
      recordRename: (row) => this.recordRename(row),
      removeRename: (namespace, typeNormalized, modelId, dataName) =>
        this.removeRename(namespace, typeNormalized, modelId, dataName),
      clearNames: (names, clears) => this.#clearNames(names, clears),
      forgetDirty: (names) => this.#forgetDirtyNames(names),
      reconcileNames: (names, clears, apply) =>
        this.#reconcileNames(names, clears, apply),
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const suppress = options.committed === true;
      if (suppress) {
        this.#prepareCached(
          "INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, '1')",
        ).run(DIRTY_SUPPRESSED_KEY);
      }
      apply(writer);
      if (suppress) {
        this.#prepareCached("DELETE FROM catalog_meta WHERE key = ?").run(
          DIRTY_SUPPRESSED_KEY,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  #removeVersionRows(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
    versions: readonly number[],
    computeFlags: (rows: CatalogRow[]) => void,
  ): void {
    const stmt = this.#prepareCached(
      `DELETE FROM catalog
       WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND version = ?`,
    );
    for (const version of versions) {
      stmt.run(namespace, typeNormalized, modelId, dataName, version);
    }
    this.recomputeGroupFlags(
      namespace,
      typeNormalized,
      modelId,
      dataName,
      computeFlags,
    );
  }

  /**
   * native VACUUM needs ATTACH, which the node:sqlite binding rejects, so
   * rebuild via a second connection and swap; no other writer allowed; false on
   * failure, throws only if no catalog can be restored
   */
  vacuum(): boolean {
    const tmpPath = `${this.dbPath}.compact`;
    try {
      this.rebuildInto(tmpPath);
    } catch (error) {
      logger.warn`VACUUM skipped: ${error}`;
      this.removeDbFiles(tmpPath);
      return false;
    }

    // Swap the rebuilt file into place. Close first so Windows releases the
    // handle, then drop the stale WAL/SHM sidecars of the old file before the
    // rename so they cannot shadow the new database.
    this.#closeSnapshots();
    this.db.close();
    this.#statements.clear();
    this.removeDbFiles(this.dbPath, { keepMain: true });
    let swapError: unknown;
    try {
      this.replaceWith(tmpPath);
    } catch (error) {
      swapError = error;
    }
    if (swapError !== undefined && !this.fileExists(this.dbPath)) {
      // The old file is gone but the rebuilt one never moved in: it is the
      // only copy, so retry the rename rather than reopen an empty catalog.
      try {
        Deno.renameSync(tmpPath, this.dbPath);
        swapError = undefined;
      } catch {
        // Surface the real failure: with the connection already closed, a
        // later close() would otherwise throw "database is not open" instead.
        this.closed = true;
        throw swapError;
      }
    }

    // Reopen so the store stays valid for the caller, restoring WAL mode. No
    // other process can be opening concurrently (compact holds the global
    // lock), so WAL can be set eagerly without the constructor's retry.
    try {
      this.db = this.openConnection(this.dbPath);
      this.db.exec("PRAGMA journal_mode=WAL");
      this.#walBaseline = 0;
    } catch (error) {
      this.closed = true;
      throw error;
    }
    if (swapError !== undefined) {
      // the original catalog is intact and open again; only the space the
      // rebuild would have reclaimed is lost
      logger.warn`VACUUM skipped: rebuilt catalog not swapped in: ${swapError}`;
      this.removeDbFiles(tmpPath);
      return false;
    }
    return true;
  }

  /**
   * POSIX replaces the destination atomically; Windows rejects a rename onto an
   * existing file, so the old file is removed first; throws if the rename
   * fails, such as another connection holding it open
   */
  private replaceWith(tmpPath: string): void {
    try {
      Deno.renameSync(tmpPath, this.dbPath);
    } catch {
      try {
        Deno.removeSync(this.dbPath);
      } catch {
        // Already gone, or held open — the rename below reports it.
      }
      Deno.renameSync(tmpPath, this.dbPath);
    }
  }

  private fileExists(path: string): boolean {
    try {
      Deno.statSync(path);
      return true;
    } catch {
      return false;
    }
  }

  private rebuildInto(targetPath: string): void {
    this.removeDbFiles(targetPath);

    // Default rollback-journal mode keeps the rebuilt DB to a single file (no
    // -wal/-shm to orphan), which the swap then moves atomically.
    const dst = new DatabaseSync(targetPath);
    try {
      const ddl = this.db.prepare(
        `SELECT sql FROM sqlite_master
         WHERE sql IS NOT NULL AND type IN ('table', 'index', 'view')
         ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END`,
      ).all() as { sql: string }[];
      for (const { sql } of ddl) dst.exec(sql);
      // after the rows, so copying them marks no name dirty
      const triggers = this.db.prepare(
        "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type = 'trigger'",
      ).all() as { sql: string }[];

      const tables = this.db.prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
      ).all() as { name: string }[];

      dst.exec("BEGIN IMMEDIATE");
      try {
        for (const { name } of tables) {
          this.copyTableRows(dst, name);
        }
        for (const { sql } of triggers) dst.exec(sql);
        dst.exec("COMMIT");
      } catch (error) {
        dst.exec("ROLLBACK");
        throw error;
      }
    } finally {
      dst.close();
    }
  }

  /**
   * assumes a rowid table, as catalog and catalog_meta are; a WITHOUT ROWID
   * table would break the rowid-paging cursor
   */
  private copyTableRows(dst: DatabaseSync, table: string): void {
    const columns = (this.db.prepare(`PRAGMA table_info("${table}")`)
      .all() as { name: string }[]).map((c) => c.name);
    const colList = columns.map((c) => `"${c}"`).join(", ");
    const placeholders = columns.map(() => "?").join(", ");
    const insert = dst.prepare(
      `INSERT INTO "${table}" (${colList}) VALUES (${placeholders})`,
    );
    const page = this.db.prepare(
      `SELECT rowid AS __rowid, ${colList} FROM "${table}"
       WHERE rowid > ? ORDER BY rowid LIMIT ?`,
    );

    let lastRowid = 0;
    for (;;) {
      const rows = page.all(lastRowid, ITERATE_PAGE_SIZE) as Record<
        string,
        SqlValue
      >[];
      if (rows.length === 0) break;
      for (const row of rows) {
        insert.run(...columns.map((c) => row[c]));
        lastRowid = Number(row.__rowid);
      }
      if (rows.length < ITERATE_PAGE_SIZE) break;
    }
  }

  private removeDbFiles(path: string, opts: { keepMain?: boolean } = {}): void {
    const targets = opts.keepMain ? [] : [path];
    targets.push(`${path}-wal`, `${path}-shm`);
    for (const target of targets) {
      try {
        Deno.removeSync(target);
      } catch {
        // Missing file — nothing to remove.
      }
    }
  }

  countDuplicateLatest(): number {
    const stmt = this.db.prepare(
      `SELECT COUNT(*) as cnt FROM (
         SELECT namespace, type_normalized, model_id, data_name
         FROM catalog
         WHERE is_latest = 1
         GROUP BY namespace, type_normalized, model_id, data_name
         HAVING COUNT(*) > 1
         UNION
         SELECT namespace, type_normalized, model_id, data_name
         FROM catalog
         WHERE is_step_latest = 1
         GROUP BY namespace, type_normalized, model_id, data_name, step_name
         HAVING COUNT(*) > 1
       )`,
    );
    const row = stmt.get() as { cnt: number };
    return row.cnt;
  }

  /**
   * only flagged rows take part, so a pending write is never promoted; one
   * IMMEDIATE transaction; closes the race where a save() during the walk
   * demotes a row bulkUpsert re-promotes from stale state
   */
  enforceUniqueLatest(
    computeFlags: (rows: CatalogRow[]) => void,
  ): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.writeRecomputedFlags(
        [
          ...this.iterateFiltered("(is_latest = ? OR is_step_latest = ?)", [
            1,
            1,
          ]),
        ],
        computeFlags,
      );
      this.db.exec("COMMIT");
      return changed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** safe to chunk because each cut falls between data names */
  async enforceUniqueLatestInChunks(
    computeFlags: (rows: CatalogRow[]) => void,
    chunkRows: number = ITERATE_PAGE_SIZE,
    signal?: AbortSignal,
  ): Promise<number> {
    const flagged = "(is_latest = 1 OR is_step_latest = 1)";
    const order =
      "ORDER BY namespace, type_normalized, model_id, data_name, version";
    let after: string[] | undefined;
    let changed = 0;
    while (true) {
      let done = false;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const afterWhere = after === undefined
          ? ""
          : " AND (namespace, type_normalized, model_id, data_name) > (?, ?, ?, ?)";
        const page = this.db.prepare(
          `SELECT * FROM catalog WHERE ${flagged}${afterWhere} ${order} LIMIT ?`,
        ).all(
          ...(after ?? []),
          chunkRows + 1,
        ) as unknown as CatalogRow[];
        let rows = page;
        if (page.length <= chunkRows) {
          done = true;
        } else {
          const cut = groupKeyOf(page[chunkRows]);
          rows = page.slice(0, chunkRows).filter((row) =>
            groupKeyOf(row) !== cut
          );
          if (rows.length === 0) {
            const group = page[chunkRows];
            rows = this.db.prepare(
              `SELECT * FROM catalog WHERE (is_latest = 1 OR is_step_latest = 1)
                 AND namespace = ? AND type_normalized = ? AND model_id = ?
                 AND data_name = ? ${order}`,
            ).all(
              group.namespace,
              group.type_normalized,
              group.model_id,
              group.data_name,
            ) as unknown as CatalogRow[];
          }
        }
        if (rows.length > 0) {
          const last = rows[rows.length - 1];
          after = [
            last.namespace,
            last.type_normalized,
            last.model_id,
            last.data_name,
          ];
          changed += this.writeRecomputedFlags(rows, computeFlags);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      if (done) return changed;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
    }
  }

  /**
   * reads only the name's maxima and its flagged rows, so a removal costs the
   * same however many versions the name holds, unless the name has more step
   * names than seeks pay for; a test holds both paths to computeLatestFlags
   */
  private recomputeGroupFlags(
    namespace: string,
    typeNormalized: string,
    modelId: string,
    dataName: string,
    _computeFlags: (rows: CatalogRow[]) => void,
  ): "seeks" | "whole-name" {
    const group = [namespace, typeNormalized, modelId, dataName];
    const steps: string[] = [];
    const nextStep = this.#prepareCached(NEXT_STEP_NAME);
    for (let after = ""; steps.length <= STEP_SEEK_LIMIT;) {
      const next = nextStep.get(...group, after) as
        | { step_name: string }
        | undefined;
      if (next === undefined) break;
      after = next.step_name;
      steps.push(after);
    }
    if (steps.length > STEP_SEEK_LIMIT) {
      this.#prepareCached(WHOLE_NAME_RECOMPUTE).run(
        ...group,
        ...group,
        ...group,
      );
      return "whole-name";
    }
    // a row whose flags must change either carries a flag now or must gain
    // one, and only a maximum gains one
    for (const sql of FLAGGED_ROWS) {
      this.#prepareCached(sql).run(...group, ...group, ...group);
    }
    this.#prepareCached(OVERALL_MAX_ROW).run(...group, ...group, ...group);
    for (const step of steps) {
      this.#prepareCached(STEP_MAX_ROW).run(
        ...group,
        ...group,
        ...group,
        step,
        ...group,
        step,
      );
    }
    return "seeks";
  }

  private writeRecomputedFlags(
    rows: CatalogRow[],
    computeFlags: (rows: CatalogRow[]) => void,
  ): number {
    const before = new Map(
      rows.map((r) => [r, `${r.is_latest}:${r.is_step_latest}`]),
    );
    computeFlags(rows);
    const changed = rows.filter((r) =>
      before.get(r) !== `${r.is_latest}:${r.is_step_latest}`
    );
    if (changed.length > 0) {
      const stmt = this.db.prepare(
        `UPDATE catalog SET is_latest = ?, is_step_latest = ?
         WHERE namespace = ? AND type_normalized = ? AND model_id = ?
           AND data_name = ? AND version = ?`,
      );
      for (const row of changed) {
        stmt.run(
          row.is_latest,
          row.is_step_latest,
          row.namespace,
          row.type_normalized,
          row.model_id,
          row.data_name,
          row.version,
        );
      }
    }
    return changed.length;
  }

  /**
   * idempotent, so a finally close() cannot mask an earlier reopen failure,
   * since node:sqlite throws on double-close
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.#closeSnapshots();
    this.#statements.clear();
    this.db.close();
  }
}
