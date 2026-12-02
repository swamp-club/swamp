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

import type { DatabaseSync, SQLInputValue } from "node:sqlite";

/** rows per statement: few enough to bound memory, enough to amortise each */
const BATCH_ROWS = 20_000;

/** a copy's page cache, so a large transaction does not spill as it goes */
const COPY_CACHE_KIB = 256 * 1024;

/**
 * copies `table`'s rows into the same table of `target`, a batch of rows per
 * statement as JSON built by SQLite, keyed on the primary key (or rowid) so
 * each batch costs the same; a table holding a BLOB is copied row by row, as
 * JSON carries none
 */
export function copyTableInBatches(
  source: DatabaseSync,
  target: DatabaseSync,
  table: string,
  keyedBy: "primary key" | "rowid",
  batchRows: number = BATCH_ROWS,
): void {
  const name = `"${table}"`;
  const info = target.prepare(`PRAGMA table_info(${name})`).all() as {
    name: string;
    pk: number;
  }[];
  const columns = info.map((column) => `"${column.name}"`);
  const list = columns.join(", ");
  const keys = keyedBy === "rowid" ? ["rowid"] : info
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => `"${column.name}"`);
  const holdsBlob = source.prepare(
    `SELECT 1 FROM ${name} WHERE ${
      columns.map((column) => `typeof(${column}) = 'blob'`).join(" OR ")
    } LIMIT 1`,
  ).get() !== undefined;
  if (keys.length === 0 || holdsBlob) {
    copyRowByRow(source, target, table, list, columns.length);
    return;
  }
  const keyList = keys.join(", ");
  // a primary key's columns are listed already; a rowid is carried by name
  const outerKeys = keyedBy === "rowid" ? `"copy_rowid"` : keyList;
  const carried = keyedBy === "rowid" ? `${list}, rowid AS "copy_rowid"` : list;
  const batch = (after: boolean) =>
    `SELECT ${carried} FROM ${name}${
      after ? ` WHERE (${keyList}) > (${keys.map(() => "?").join(", ")})` : ""
    } ORDER BY ${keyList} LIMIT ${batchRows}`;
  const rows = (after: boolean) =>
    source.prepare(
      `SELECT json_group_array(json_array(${list})) AS rows, COUNT(*) AS n FROM (${
        batch(after)
      })`,
    );
  const last = (after: boolean) => {
    const statement = source.prepare(
      `SELECT ${outerKeys} FROM (${batch(after)}) ORDER BY ${
        outerKeys.split(", ").map((key) => `${key} DESC`).join(", ")
      } LIMIT 1`,
    );
    statement.setReadBigInts(true);
    return statement;
  };
  const insert = target.prepare(
    `INSERT INTO ${name} (${list}) SELECT ${
      columns.map((_, i) => `value ->> ${i}`).join(", ")
    } FROM json_each(?)`,
  );
  const first = { rows: rows(false), last: last(false) };
  const next = { rows: rows(true), last: last(true) };
  let bound: SQLInputValue[] | undefined;
  for (;;) {
    const page = bound === undefined ? first : next;
    const got = page.rows.get(...(bound ?? [])) as { rows: string; n: number };
    if (Number(got.n) === 0) return;
    insert.run(got.rows);
    bound = Object.values(
      page.last.get(...(bound ?? [])) as Record<string, SQLInputValue>,
    );
  }
}

/** runs `copy` with a large page cache on `target`, restored whatever happens */
export function withCopyCache<T>(target: DatabaseSync, copy: () => T): T {
  const before = (target.prepare("PRAGMA cache_size").get() as {
    cache_size: number;
  }).cache_size;
  target.exec(`PRAGMA cache_size = -${COPY_CACHE_KIB}`);
  try {
    return copy();
  } finally {
    target.exec(`PRAGMA cache_size = ${before}`);
  }
}

function copyRowByRow(
  source: DatabaseSync,
  target: DatabaseSync,
  table: string,
  list: string,
  count: number,
): void {
  const insert = target.prepare(
    `INSERT INTO "${table}" (${list}) VALUES (${
      Array.from({ length: count }, () => "?").join(", ")
    })`,
  );
  const select = source.prepare(`SELECT ${list} FROM "${table}"`);
  select.setReadBigInts(true);
  for (const row of select.iterate()) {
    insert.run(...Object.values(row as Record<string, SQLInputValue>));
  }
}
