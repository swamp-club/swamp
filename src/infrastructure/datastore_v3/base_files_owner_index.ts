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

import { basename, dirname, join } from "@std/path";
import { getSwampLogger } from "../logging/logger.ts";
import { CommitsDbGate } from "./commits_db_gate.ts";
import { withSpan } from "../tracing/tracer.ts";
import {
  BASE_FILES_OWNER_INDEX,
  type SqliteCommitStore,
} from "./sqlite_commit_store.ts";

const logger = getSwampLogger(["datastore", "v3", "index"]);

// a module of its own would need the bundle and the binary to carry it
const WORKER_SOURCE = `
import { DatabaseSync } from "node:sqlite";
self.onmessage = (event) => {
  try {
    const db = new DatabaseSync(event.data.path);
    try {
      db.exec("PRAGMA busy_timeout=" + event.data.busyTimeoutMs);
      // a replicated copy is checkpointed by Litestream alone
      db.exec("PRAGMA wal_autocheckpoint=0");
      db.exec("PRAGMA synchronous=FULL");
      db.exec(event.data.sql);
    } finally {
      db.close();
    }
    self.postMessage({ ok: true });
  } catch (error) {
    self.postMessage({ ok: false, error: String(error?.message ?? error) });
  }
};
`;

// as every commits.db connection waits on another process's write
const BUILD_BUSY_TIMEOUT_MS = 5_000;
/** after a failed build, later commands leave the index alone this long */
export const FAILED_BUILD_BACKOFF_MS = 60 * 60 * 1000;

/** beside commits.db, as its gate file is: never a database file Litestream ships */
export function failedBuildMarkerPath(commitsDb: string): string {
  return join(dirname(commitsDb), `.${basename(commitsDb)}.owner-index-failed`);
}

/**
 * Builds base_files' owner index on a connection of its own in a Worker: a
 * large store takes seconds, and the caller's event loop keeps renewing its
 * leases meanwhile.
 */
export async function buildBaseFilesOwnerIndexOffThread(
  path: string,
): Promise<void> {
  // the Worker's connection opens under it, as every commits.db connection does
  const gate = CommitsDbGate.holdShared(path, false);
  const url = URL.createObjectURL(
    new Blob([WORKER_SOURCE], { type: "application/javascript" }),
  );
  const worker = new Worker(url, { type: "module" });
  try {
    const reply = await new Promise<{ ok: boolean; error?: string }>(
      (resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => {
          event.preventDefault();
          reject(new Error(event.message));
        };
        worker.postMessage({
          path,
          sql: BASE_FILES_OWNER_INDEX,
          busyTimeoutMs: BUILD_BUSY_TIMEOUT_MS,
        });
      },
    );
    if (!reply.ok) {
      throw new Error(
        `Building the base files' owner index failed: ${reply.error}`,
      );
    }
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
    gate?.release();
  }
}

/**
 * Builds the index once, off the caller's thread; a failure is logged and
 * left for the next start, since every query is correct without it.
 */
export async function ensureV3BaseFilesOwnerIndex(
  store: Pick<SqliteCommitStore, "ensureBaseFilesOwnerIndex" | "closed">,
  commitsDb: string,
  options: {
    readonly build?: (path: string) => Promise<void>;
    readonly now?: () => number;
  } = {},
): Promise<boolean> {
  const build = options.build ?? buildBaseFilesOwnerIndexOffThread;
  const now = options.now ?? Date.now;
  const marker = failedBuildMarkerPath(commitsDb);
  const failedAt = await Deno.stat(marker).then(
    (info) => info.mtime?.getTime(),
    () => undefined,
  );
  if (failedAt !== undefined && now() - failedAt < FAILED_BUILD_BACKOFF_MS) {
    return false;
  }
  try {
    const built = await withSpan(
      "swamp.datastore.v3.base_files_owner_index",
      {},
      async (span) => {
        const built = await store.ensureBaseFilesOwnerIndex(build);
        span.setAttribute("swamp.datastore.v3.index.built", built);
        return built;
      },
    );
    if (built) logger.info`Built the datastore's base files owner index`;
    if (failedAt !== undefined) await Deno.remove(marker).catch(() => {});
    return built;
  } catch (error) {
    // a build that fails late would cost every command its seconds again; a
    // store closed under it says nothing about the build
    if (!store.closed) {
      await Deno.writeTextFile(marker, "").catch(() => {});
      const at = new Date(now());
      await Deno.utime(marker, at, at).catch(() => {});
    }
    logger
      .warn`Building the datastore's base files owner index failed; base reads walk every file, and the build is tried again in an hour: ${error}`;
    return false;
  }
}
