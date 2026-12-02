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
import { DatabaseSync } from "node:sqlite";
import { copyTableInBatches, withCopyCache } from "./sqlite_table_copy.ts";

const STRICT_TABLE =
  `CREATE TABLE t (ns TEXT NOT NULL, part TEXT NOT NULL, key TEXT NOT NULL,
     mark INTEGER NOT NULL, note TEXT, PRIMARY KEY (ns, part, key))
   STRICT, WITHOUT ROWID`;
const LOOSE_TABLE =
  `CREATE TABLE c (id INTEGER PRIMARY KEY, version INTEGER, label TEXT,
     payload)`;

/** every row with each column's storage type, in key order */
function dump(db: DatabaseSync, table: string, order: string): unknown[] {
  const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[]).map((column) => column.name);
  const statement = db.prepare(
    `SELECT ${
      columns.map((c) => `typeof(${c}) AS "t_${c}", quote(${c}) AS "v_${c}"`)
        .join(", ")
    } FROM ${table} ORDER BY ${order}`,
  );
  return statement.all();
}

function pair(schema: string): { source: DatabaseSync; target: DatabaseSync } {
  const source = new DatabaseSync(":memory:");
  const target = new DatabaseSync(":memory:");
  source.exec(schema);
  target.exec(schema);
  return { source, target };
}

Deno.test("copyTableInBatches: a keyed table copies exactly across batch boundaries, a shared key prefix and integers past 2^53", () => {
  for (const rows of [0, 1, 5, 6, 7, 23]) {
    const { source, target } = pair(STRICT_TABLE);
    const insert = source.prepare("INSERT INTO t VALUES (?, ?, ?, ?, ?)");
    for (let i = 0; i < rows; i++) {
      // one namespace and partition, so the batch bound falls inside a prefix
      insert.run(
        "ns",
        i % 2 === 0 ? "p" : "q",
        `k-${String(i).padStart(3, "0")}`,
        9007199254740993n + BigInt(i),
        i % 3 === 0 ? null : `note ${i}`,
      );
    }
    copyTableInBatches(source, target, "t", "primary key", 5);
    assertEquals(
      dump(target, "t", "ns, part, key"),
      dump(source, "t", "ns, part, key"),
      `${rows} rows`,
    );
  }
});

Deno.test("copyTableInBatches: a rowid table keeps its ids and each value's storage type, a REAL in an INTEGER column included", () => {
  const { source, target } = pair(LOOSE_TABLE);
  const insert = source.prepare("INSERT INTO c VALUES (?, ?, ?, ?)");
  insert.run(3, 1, "00123", "text");
  insert.run(7, 2.5, "a", 42);
  insert.run(8, null, null, 1.25);
  insert.run(20, 9007199254740993n, "z", null);
  copyTableInBatches(source, target, "c", "rowid", 2);
  assertEquals(dump(target, "c", "id"), dump(source, "c", "id"));
});

Deno.test("copyTableInBatches: a table holding a BLOB is copied row by row, the blob intact", () => {
  const { source, target } = pair(LOOSE_TABLE);
  const insert = source.prepare("INSERT INTO c VALUES (?, ?, ?, ?)");
  insert.run(1, 1, "a", new Uint8Array([0, 1, 255]));
  insert.run(2, 2, "b", "plain");
  copyTableInBatches(source, target, "c", "rowid", 1);
  assertEquals(dump(target, "c", "id"), dump(source, "c", "id"));
});

Deno.test("withCopyCache: the page cache is restored, after a copy that throws as well", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA cache_size = -2000");
  const size = () =>
    (db.prepare("PRAGMA cache_size").get() as { cache_size: number })
      .cache_size;
  assertEquals(withCopyCache(db, () => size() < -2000), true);
  assertEquals(size(), -2000);
  assertThrows(() =>
    withCopyCache(db, () => {
      throw new Error("refused");
    })
  );
  assertEquals(size(), -2000);
});
