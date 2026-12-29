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

import { DatabaseSync, StatementSync } from "node:sqlite";
import { basename, dirname } from "@std/path";

export interface SyncWriteTally {
  count: number;
  totalMs: number;
  maxMs: number;
}

const tallies = new Map<string, SyncWriteTally>();

function note(key: string, ms: number): void {
  const tally = tallies.get(key) ?? { count: 0, totalMs: 0, maxMs: 0 };
  tally.count++;
  tally.totalMs += ms;
  tally.maxMs = Math.max(tally.maxMs, ms);
  tallies.set(key, tally);
}

interface Introspectable {
  location?: () => string | null;
  readonly isTransaction?: boolean;
}

function databaseName(db: DatabaseSync): string {
  const path = (db as unknown as Introspectable).location?.() ?? "";
  return path === ""
    ? "memory"
    : `${basename(dirname(path))}/${basename(path)}`;
}

const SKIPPED_FRAMES =
  /^(exec|run|with|#write|#writeSync|#preparedSync|#read|#remove|withSyncSpan|withSpan|startActiveSpan|Promise|new Promise)$/;

function callerOf(): string {
  const frames = (new Error().stack ?? "").split("\n").slice(3);
  const names: string[] = [];
  for (const frame of frames) {
    const name = /at (?:async )?(?:[\w$]+\.)?([#\w$]+) \(/.exec(frame)?.[1];
    if (name === undefined || SKIPPED_FRAMES.test(name)) continue;
    names.push(name);
    if (names.length === 2) break;
  }
  return names.length === 0 ? "unattributed" : names.join("<");
}

const synchronousOf = new WeakMap<DatabaseSync, string>();

const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
  const level = /PRAGMA\s+synchronous\s*=\s*(\w+)/i.exec(sql)?.[1];
  if (level !== undefined) synchronousOf.set(this, level.toUpperCase());
  const start = performance.now();
  const result = exec.call(this, sql);
  if (/^\s*COMMIT\b/i.test(sql)) {
    note(
      `COMMIT ${databaseName(this)} synchronous=${
        synchronousOf.get(this) ?? "FULL"
      } ${callerOf()}`,
      performance.now() - start,
    );
  }
  return result;
};

const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
  const statement: StatementSync = prepare.call(this, sql);
  if (!/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) return statement;
  const db = this;
  type Run = (this: StatementSync, ...args: unknown[]) => unknown;
  const run = statement.run as unknown as Run;
  const counted: Run = function (this: StatementSync, ...args) {
    const start = performance.now();
    const result = run.apply(this, args);
    if ((db as unknown as Introspectable).isTransaction === false) {
      note(
        `autocommit ${databaseName(db)} synchronous=${
          synchronousOf.get(db) ?? "FULL"
        } ${callerOf()}`,
        performance.now() - start,
      );
    }
    return result;
  };
  statement.run = counted as unknown as StatementSync["run"];
  return statement;
};

// the bench signals before and after the delete and diffs the two snapshots
Deno.addSignalListener("SIGUSR2", () => {
  const out = Deno.env.get("SWAMP_BENCH_SYNC_OUT");
  if (out === undefined) return;
  Deno.writeTextFileSync(
    `${out}.tmp`,
    JSON.stringify(Object.fromEntries(tallies)),
  );
  Deno.renameSync(`${out}.tmp`, out);
  // so the next snapshot's slowest call is one made since this one
  for (const tally of tallies.values()) tally.maxMs = 0;
});
