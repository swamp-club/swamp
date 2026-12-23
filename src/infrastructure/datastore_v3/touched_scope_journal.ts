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
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  SEPARATOR,
} from "@std/path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { dataNameOfKey } from "../../domain/datastore_v3/recovery_scope.ts";
import {
  DROPPED_WRITES_SQL,
  ensureTouchedInstanceColumn,
  FINISHED_WRITES_SQL,
  TOUCHED_TRACKING_SQL,
} from "../persistence/catalog_store.ts";
import {
  isCheckoutLocalKey,
  MATERIALISED_SUBDIRS,
} from "./record_path_guard.ts";
import { writerInstance } from "./writer_instance.ts";

/** a scope standing for every materialised path: recovery walks them all */
export const WHOLE_CHECKOUT_SCOPE = "*";

/**
 * marks a scope walked through every file, as a removal of a whole data name
 * can be cut short in any of its versions
 */
export const DEEP_SCOPE_SUFFIX = "/**";

/** the record key a scope covers, without its deep marker */
export function scopeKey(scope: string): string {
  return scope.endsWith(DEEP_SCOPE_SUFFIX)
    ? scope.slice(0, -DEEP_SCOPE_SUFFIX.length)
    : scope;
}

/**
 * the record key a write signal's path names under the checkout's cache root;
 * undefined for a path outside it, outside the materialised directories, or
 * the checkout's own
 */
export function touchedScopeOf(
  cacheRoot: string,
  path: string,
  canonicalRoot: () => string = () => canonicalPath(cacheRoot),
): string | undefined {
  return scopeUnder(cacheRoot, path) ??
    scopeUnder(canonicalRoot(), canonicalPath(path));
}

/**
 * the real spelling of a path that may not exist yet, through its nearest
 * existing ancestor: a repository and the cache root can name one directory
 * through different links
 */
export function canonicalPath(path: string): string {
  const rest: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(Deno.realPathSync(current), ...rest.reverse());
    } catch (error) {
      if (
        !(error instanceof Deno.errors.NotFound) &&
        !(error instanceof Deno.errors.NotADirectory)
      ) {
        throw error;
      }
    }
    const parent = dirname(current);
    if (parent === current) return path;
    rest.push(basename(current));
    current = parent;
  }
}

function scopeUnder(cacheRoot: string, path: string): string | undefined {
  const rel = relative(cacheRoot, path);
  if (rel === "" || isAbsolute(rel)) return undefined;
  const segments = rel.split(SEPARATOR);
  if (segments[0] === "..") return undefined;
  if (!MATERIALISED_SUBDIRS.has(segments[0])) return undefined;
  if (isCheckoutLocalKey(segments)) return undefined;
  return segments.join("/");
}

export function scopeCovers(scope: string, key: string): boolean {
  const covered = scopeKey(scope);
  return scope === WHOLE_CHECKOUT_SCOPE || key === covered ||
    key.startsWith(`${covered}/`);
}

export interface DroppedWrites {
  readonly id: number;
  readonly unitId: string;
  readonly paths: readonly string[];
}

/**
 * the write-ahead side of the catalog's touched scopes: its own connection
 * syncs each record fully, so no file a signal names is on disk without it
 */
export class TouchedScopeJournal {
  readonly #path: string;
  readonly #instance: string;
  #db: DatabaseSync | undefined;
  #insert: StatementSync | undefined;
  #dropped: StatementSync | undefined;
  /** unsynced: a killed process loses no row, and a power cut only removes more */
  #unsynced: DatabaseSync | undefined;
  #finish: StatementSync | undefined;
  readonly #recorded = new Map<string, Set<string>>();

  constructor(catalogPath: string, instance: string = writerInstance()) {
    this.#path = catalogPath;
    this.#instance = instance;
  }

  /**
   * synchronous so it lands before the write the signal precedes; false when
   * there is no catalog yet, whose tracking then starts after this writer
   */
  record(unitId: string, namespace: string, scope: string): boolean {
    let scopes = this.#recorded.get(unitId);
    if (scopes === undefined) {
      scopes = new Set();
      this.#recorded.set(unitId, scopes);
    }
    const key = `${namespace}\0${scope}`;
    if (scopes.has(key)) return true;
    const db = this.#open();
    if (db === undefined) return false;
    const name = scope === WHOLE_CHECKOUT_SCOPE
      ? undefined
      : dataNameOfKey(scope);
    this.#insert ??= db.prepare(
      "INSERT OR IGNORE INTO catalog_touched (unit_id, namespace, scope, type_normalized, model_id, data_name, instance) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    this.#insert.run(
      unitId,
      namespace,
      scope,
      name?.type ?? "",
      name?.modelId ?? "",
      name?.name ?? "",
      this.#instance,
    );
    scopes.add(key);
    return true;
  }

  /** the scopes this process recorded for the unit, as record keys */
  recordedFor(unitId: string, namespace: string): string[] {
    const prefix = `${namespace}\0`;
    return [...this.#recorded.get(unitId) ?? []]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  }

  /** the unit's records were released or recovered, so it starts afresh */
  forget(unitId: string): void {
    this.#recorded.delete(unitId);
  }

  /** the metadata keys of versions whose files are whole, before their commit */
  recordFinished(
    unitId: string,
    namespace: string,
    keys: readonly string[],
  ): void {
    if (this.#open() === undefined) return;
    this.#finish ??= this.#openUnsynced().prepare(
      "INSERT OR IGNORE INTO catalog_finished_writes (unit_id, namespace, key, instance) VALUES (?, ?, ?, ?)",
    );
    for (const key of keys) {
      this.#finish.run(unitId, namespace, key, this.#instance);
    }
  }

  /** dropped work is never a recovery's to commit */
  dropFinished(
    unitId: string,
    namespace: string,
    keys: Iterable<string>,
  ): void {
    const drop = this.#open()?.prepare(
      "DELETE FROM catalog_finished_writes WHERE unit_id = ? AND namespace = ? AND key = ?",
    );
    for (const key of keys) drop?.run(unitId, namespace, key);
  }

  finishedBy(instance: string, namespace: string): string[] {
    return (this.#open()?.prepare(
      "SELECT key FROM catalog_finished_writes WHERE instance = ? AND namespace = ? GROUP BY key ORDER BY MIN(id)",
    ).all(instance, namespace) as { key: string }[] | undefined ?? [])
      .map((row) => row.key);
  }

  forgetFinishedBy(
    instance: string,
    namespace: string,
    keys?: readonly string[],
  ): void {
    const db = this.#open();
    if (keys === undefined) {
      db?.prepare(
        "DELETE FROM catalog_finished_writes WHERE instance = ? AND namespace = ?",
      ).run(instance, namespace);
      return;
    }
    const forget = db?.prepare(
      "DELETE FROM catalog_finished_writes WHERE instance = ? AND namespace = ? AND key = ?",
    );
    for (const key of keys) forget?.run(instance, namespace, key);
  }

  /** synced before the drop is reported, so whoever locks next sees it */
  recordDropped(
    unitId: string,
    namespace: string,
    partition: string,
    paths: readonly string[],
  ): void {
    const db = this.#open();
    if (db === undefined) throw new Error("this checkout has no catalog yet");
    db.prepare(
      "INSERT INTO catalog_dropped_writes (unit_id, namespace, partition, paths) VALUES (?, ?, ?, ?)",
    ).run(unitId, namespace, partition, JSON.stringify(paths));
  }

  /** what this checkout's writers dropped of the partition, not put back yet */
  droppedOf(namespace: string, partition: string): DroppedWrites[] {
    const db = this.#open();
    if (db === undefined) return [];
    this.#dropped ??= db.prepare(
      "SELECT id, unit_id, paths FROM catalog_dropped_writes WHERE namespace = ? AND partition = ? ORDER BY id",
    );
    return (this.#dropped.all(namespace, partition) as {
      id: number;
      unit_id: string;
      paths: string;
    }[]).map((row) => ({
      id: row.id,
      unitId: row.unit_id,
      paths: JSON.parse(row.paths) as string[],
    }));
  }

  forgetDropped(rows: readonly DroppedWrites[]): void {
    const forget = this.#open()?.prepare(
      "DELETE FROM catalog_dropped_writes WHERE id = ?",
    );
    for (const { id } of rows) forget?.run(id);
  }

  close(): void {
    this.#insert = undefined;
    this.#dropped = undefined;
    this.#finish = undefined;
    this.#unsynced?.close();
    this.#unsynced = undefined;
    this.#db?.close();
    this.#db = undefined;
    this.#recorded.clear();
  }

  #openUnsynced(): DatabaseSync {
    if (this.#unsynced === undefined) {
      this.#unsynced = new DatabaseSync(this.#path);
      this.#unsynced.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=OFF");
    }
    return this.#unsynced;
  }

  #open(): DatabaseSync | undefined {
    if (this.#db !== undefined) return this.#db;
    try {
      Deno.statSync(this.#path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
    const db = new DatabaseSync(this.#path);
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.exec("PRAGMA synchronous=FULL");
      db.exec(TOUCHED_TRACKING_SQL);
      ensureTouchedInstanceColumn(db);
      db.exec(DROPPED_WRITES_SQL);
      db.exec(FINISHED_WRITES_SQL);
    } catch (error) {
      db.close();
      throw error;
    }
    this.#db = db;
    return db;
  }
}
