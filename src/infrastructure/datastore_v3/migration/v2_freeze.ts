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

import { UserError } from "../../../domain/errors.ts";
import type { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { join } from "@std/path";
import { FileLock, readLockFileState } from "../../persistence/file_lock.ts";

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly args: string;
}

export class FreezeRefusedError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = "FreezeRefusedError";
  }
}

const NOT_A_WRITER = /telemetry_sender/;

/**
 * by the executable, not the text of its arguments: a shell whose script
 * mentions swamp is not a writer, and the swamp it starts is its own row
 */
function isSwampProcess(args: string): boolean {
  const argv0 = args.split(/\s+/)[0] ?? "";
  const name = argv0.slice(argv0.lastIndexOf("/") + 1);
  if (name.startsWith("swamp")) return true;
  return name === "deno" && /\s\S*main\.ts(\s|$)/.test(args);
}

export function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    // ps prints a uid past 2^31 (OS Login, LDAP) as a negative number
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      args: match[4].trim(),
    });
  }
  return rows;
}

/** every swamp process but this one, its ancestors and its descendants */
export function otherSwampProcesses(
  rows: readonly ProcessRow[],
  selfPid: number,
): ProcessRow[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const mine = new Set<number>([selfPid]);
  for (
    let at = byPid.get(selfPid);
    at !== undefined && at.ppid > 0 && !mine.has(at.ppid);
    at = byPid.get(at.ppid)
  ) {
    mine.add(at.ppid);
  }
  const children = new Map<number, number[]>();
  for (const row of rows) {
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid]);
  }
  const queue = [selfPid];
  while (queue.length > 0) {
    for (const child of children.get(queue.pop()!) ?? []) {
      if (!mine.has(child)) {
        mine.add(child);
        queue.push(child);
      }
    }
  }
  return rows.filter((row) =>
    !mine.has(row.pid) && isSwampProcess(row.args) &&
    !NOT_A_WRITER.test(row.args)
  );
}

/**
 * advisory, and closed when it cannot see: an error, an empty table or one with
 * no row for this process refuses rather than reporting nothing running
 */
export async function scanForOtherSwampProcesses(
  run: (
    cmd: string,
    args: string[],
  ) => Promise<{ code: number; stdout: string }> = defaultRun,
): Promise<ProcessRow[]> {
  let result: { code: number; stdout: string };
  try {
    result = await run("ps", ["-A", "-o", "pid=,ppid=,uid=,args="]);
  } catch (error) {
    throw new FreezeRefusedError(
      `Could not list processes to check no other swamp is running: ${
        error instanceof Error ? error.message : String(error)
      }. Nothing was changed.`,
    );
  }
  const rows = result.code === 0 ? parseProcessTable(result.stdout) : [];
  if (rows.length === 0 || !rows.some((row) => row.pid === Deno.pid)) {
    throw new FreezeRefusedError(
      "Could not list processes to check no other swamp is running (ps gave no usable table). Nothing was changed.",
    );
  }
  return otherSwampProcesses(rows, Deno.pid);
}

async function defaultRun(cmd: string, args: string[]) {
  const output = await new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "null",
  }).output();
  return { code: output.code, stdout: new TextDecoder().decode(output.stdout) };
}

/** what a v2 lock's ttl is when its file does not say */
const V2_LOCK_TTL_MS = 30_000;

/**
 * a lock is held by v2's own rule: its holder renews acquiredAt within its
 * ttl, so one older than that is stale and v2 itself would take it over
 */
const MODEL_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** the per-model locks, held by v2's own rule, of the data paths given */
export async function heldModelLocks(
  root: string,
  dataPaths: readonly string[],
  now: () => number = Date.now,
): Promise<string[]> {
  const models = new Set<string>();
  for (const path of dataPaths) {
    const segments = path.split("/");
    const at = segments.findIndex((s) => MODEL_ID.test(s));
    if (segments[0] === "data" && at > 0) {
      models.add(segments.slice(0, at + 1).join("/"));
    }
  }
  const held: string[] = [];
  for (const model of [...models].sort()) {
    const path = `${model}/.lock`;
    if (await lockHeld(join(root, path), now)) held.push(path);
  }
  return held;
}

async function lockHeld(path: string, now: () => number): Promise<boolean> {
  const state = await readLockFileState(path, V2_LOCK_TTL_MS);
  if (state.kind === "absent") return false;
  if (state.kind === "unreadable") {
    return now() - state.mtimeMs <= V2_LOCK_TTL_MS;
  }
  const acquired = new Date(state.info.acquiredAt).getTime();
  const ttl = typeof state.info.ttlMs === "number"
    ? state.info.ttlMs
    : V2_LOCK_TTL_MS;
  // a file that does not say when it was taken is held, never assumed stale
  return !Number.isFinite(acquired) || now() - acquired <= ttl;
}

export async function heldV2Locks(
  manifest: V2Manifest,
  root: string,
  now: () => number = Date.now,
): Promise<string[]> {
  const held: string[] = [];
  for (const entry of manifest.excluded()) {
    if (entry.excluded!.reason !== "lock") continue;
    if (await lockHeld(join(root, entry.path), now)) held.push(entry.path);
  }
  return held;
}

export function describeProcesses(rows: readonly ProcessRow[]): string {
  return rows.map((row) => `pid ${row.pid} (uid ${row.uid}): ${row.args}`)
    .join("; ");
}

/** the v2 global lock, held with its heartbeat until released */
export async function holdV2GlobalLock(
  v2Root: string,
  namespace: string | undefined,
): Promise<FileLock> {
  const lock = new FileLock(v2Root, {
    lockKey: ".datastore.lock",
    ...(namespace ? { namespace } : {}),
    maxWaitMs: 5_000,
  });
  try {
    await lock.acquire();
  } catch (error) {
    throw new FreezeRefusedError(
      `Another swamp holds the v2 datastore's global lock: ${
        error instanceof Error ? error.message : String(error)
      }. Stop it and run cutover again. Nothing was changed.`,
    );
  }
  return lock;
}
