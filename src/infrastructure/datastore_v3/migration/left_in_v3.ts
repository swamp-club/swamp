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

import { join, SEPARATOR } from "@std/path";
import {
  type CommitLogEntry,
  commitLogEntryOf,
} from "../../../domain/datastore_v3/commit_log_entry.ts";
import type { WritableDatastoreControlPlaneStore } from "../../../domain/datastore/control_plane_store.ts";
import { isCarriedControlKey } from "../../../domain/datastore/control_plane_carry.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import { syncDirectoryStrict } from "../../persistence/sync_directory.ts";
import { V3_BUCKET_NAMESPACED_PREFIX } from "../v3_datastore_binding.ts";
import type { SqliteCommitStore } from "../sqlite_commit_store.ts";

const logger = getSwampLogger(["datastore", "v3", "migrate"]);

/** written into the run before a revert moves anything */
export const LEFT_IN_V3_FILE = "left-in-v3.json";

const LEFT_IN_V3_SHOWN = 20;
const LEFT_IN_V3_PAGE = 1000;
const LEFT_IN_V3_FLUSH_BYTES = 1 << 16;
const CONTROL_PLANE_READ_CONCURRENCY = 16;

export interface LeftInV3 {
  readonly runId: string;
  readonly targetPath: string;
  readonly switchCursor: number;
  readonly headCursor: number;
  /** commits after the switch already compacted into the base, so not listed */
  readonly folded: number;
  /** carried control plane keys v3 changed after the cut-over; what counts as changed depends on the backend */
  readonly controlPlaneKeys: readonly string[];
  /** set when nothing was available to judge the keys by */
  readonly controlPlaneUnchecked?: true;
  readonly commits: readonly CommitLogEntry[];
}

export interface LeftInV3Summary {
  readonly file: string;
  readonly commits: number;
  readonly folded: number;
  readonly controlPlaneKeys: number;
  readonly controlPlaneUnchecked?: true;
  readonly firstCommits: readonly CommitLogEntry[];
  readonly firstControlPlaneKeys: readonly string[];
}

/** streamed: a busy v3 can hold many commits after the switch */
export async function writeLeftInV3(input: {
  readonly runDir: string;
  readonly runId: string;
  readonly targetPath: string;
  readonly store: SqliteCommitStore;
  readonly switchCursor: number;
  /** undefined when there is nothing to judge them by */
  readonly controlPlaneKeys: readonly string[] | undefined;
}): Promise<LeftInV3Summary> {
  const { runDir, store, switchCursor } = input;
  const history = await store.history();
  const folded = Math.max(0, history.compactedThrough - switchCursor);
  const keys = input.controlPlaneKeys;
  const head: Omit<LeftInV3, "commits"> = {
    runId: input.runId,
    targetPath: input.targetPath,
    switchCursor,
    headCursor: history.headCursor,
    folded,
    controlPlaneKeys: keys ?? [],
    ...(keys === undefined ? { controlPlaneUnchecked: true as const } : {}),
  };
  await Deno.mkdir(runDir, { recursive: true });
  const tmp = join(runDir, `${LEFT_IN_V3_FILE}.${crypto.randomUUID()}.tmp`);
  const target = join(runDir, LEFT_IN_V3_FILE);
  const file = await Deno.open(tmp, { write: true, createNew: true });
  const encoder = new TextEncoder();
  let pending = "";
  const flush = async () => {
    const bytes = encoder.encode(pending);
    pending = "";
    for (let at = 0; at < bytes.length;) {
      at += await file.write(bytes.subarray(at));
    }
  };
  const firstCommits: CommitLogEntry[] = [];
  let commits = 0;
  let closed = false;
  try {
    pending = `${JSON.stringify(head).slice(0, -1)},"commits":[`;
    for (let after = Math.max(switchCursor, history.compactedThrough);;) {
      const page = await store.changesSince(after, LEFT_IN_V3_PAGE);
      for (const change of page) {
        const entry = commitLogEntryOf(change);
        pending += `${commits === 0 ? "" : ","}${JSON.stringify(entry)}`;
        if (firstCommits.length < LEFT_IN_V3_SHOWN) firstCommits.push(entry);
        commits++;
        if (pending.length >= LEFT_IN_V3_FLUSH_BYTES) await flush();
      }
      if (page.length < LEFT_IN_V3_PAGE) break;
      after = page[page.length - 1].cursor;
    }
    pending += "]}";
    await flush();
    await file.sync();
    file.close();
    closed = true;
    await Deno.rename(tmp, target);
  } catch (error) {
    if (!closed) file.close();
    await Deno.remove(tmp).catch(() => {});
    throw error;
  }
  // the list is in place; a directory that will not sync only weakens its durability
  await syncDirectoryStrict(runDir).catch((error) => {
    logger
      .warn`Syncing ${runDir} after writing ${LEFT_IN_V3_FILE} failed: ${error}`;
  });
  return {
    file: target,
    commits,
    folded,
    controlPlaneKeys: head.controlPlaneKeys.length,
    ...(keys === undefined ? { controlPlaneUnchecked: true as const } : {}),
    firstCommits,
    firstControlPlaneKeys: head.controlPlaneKeys.slice(0, LEFT_IN_V3_SHOWN),
  };
}

/**
 * a bucket keeps no reliable modification time, so v3's carried keys are
 * judged against the bytes the seed carried; a key gone from v3 is a change too
 */
export async function changedBucketControlPlaneKeys(
  v3: Pick<WritableDatastoreControlPlaneStore, "list" | "get">,
  /** the run's build; its _control holds what the seed carried, if anything */
  stagingDir: string,
  segment: string,
  /** the cut-over read no control plane, so a build without _control is no loss */
  carriedNone: boolean,
): Promise<string[] | undefined> {
  try {
    await Deno.stat(stagingDir);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  const stagedRoot = join(
    stagingDir,
    "_control",
    V3_BUCKET_NAMESPACED_PREFIX,
    segment,
  );
  const staged = new Map<string, string>();
  try {
    for await (const key of stagedKeys(stagedRoot, stagedRoot)) {
      staged.set(key, join(stagedRoot, ...key.split("/")));
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    // gone though the cut-over carried keys: there is nothing to judge by
    if (!carriedNone) return undefined;
  }
  const changed = new Set<string>();
  const live = (await v3.list("")).filter(isCarriedControlKey);
  const queue = [...live];
  let failed = false;
  const worker = async () => {
    // a failed read stops the others taking more keys
    for (
      let key = queue.shift();
      key !== undefined && !failed;
      key = queue.shift()
    ) {
      try {
        const bytes = await v3.get(key);
        const path = staged.get(key);
        if (bytes === null) {
          // listed, then removed before it was read: a removal all the same
          if (path !== undefined) changed.add(key);
          continue;
        }
        if (
          path === undefined || !equalBytes(bytes, await Deno.readFile(path))
        ) {
          changed.add(key);
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  // every read settles before an error leaves, so none outlives the copy's release
  const settled = await Promise.allSettled(
    Array.from(
      { length: Math.min(CONTROL_PLANE_READ_CONCURRENCY, queue.length) },
      worker,
    ),
  );
  const rejected = settled.find((r) => r.status === "rejected");
  if (rejected !== undefined) throw rejected.reason;
  const present = new Set(live);
  for (const key of staged.keys()) {
    if (isCarriedControlKey(key) && !present.has(key)) changed.add(key);
  }
  return [...changed].sort().map((key) => `_control/${key}`);
}

async function* stagedKeys(root: string, dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) {
      yield* stagedKeys(root, path);
    } else if (entry.isFile) {
      yield path.slice(root.length + 1).split(SEPARATOR).join("/");
    }
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
