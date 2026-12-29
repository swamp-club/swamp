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
export const FAILED_BUILD_BACKOFF_MS = 60 * 60 * 1000;

/** beside commits.db, as its gate file is: never a database file Litestream ships */
export function failedBuildMarkerPath(commitsDb: string): string {
  return join(dirname(commitsDb), `.${basename(commitsDb)}.owner-index-failed`);
}

/** slow on a large store, so the caller's event loop keeps renewing its leases meanwhile */
export async function buildBaseFilesOwnerIndexOffThread(
  path: string,
  sql: string = BASE_FILES_OWNER_INDEX,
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
          sql,
          busyTimeoutMs: BUILD_BUSY_TIMEOUT_MS,
        });
      },
    );
    if (!reply.ok) {
      throw new Error(
        `Building an index of the base files failed: ${reply.error}`,
      );
    }
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
    gate?.release();
  }
}

/**
 * a failure is logged and retried after FAILED_BUILD_BACKOFF_MS; every query
 * is correct without the indexes
 */
export function ensureV3BaseFilesOwnerIndex(
  store: Pick<
    SqliteCommitStore,
    "ensureBaseFilesOwnerIndex" | "ensureBaseFilesRemovedIndex" | "closed"
  >,
  commitsDb: string,
  options: EnsureIndexOptions = {},
): Promise<boolean> {
  return ensureIndexes(store, commitsDb, options, async (build) => {
    const owner = await store.ensureBaseFilesOwnerIndex(build);
    return await store.ensureBaseFilesRemovedIndex(build) || owner;
  });
}

/** what a compaction needs to forget deleted files, and no more than that */
export function ensureV3BaseFilesRemovedIndex(
  store: Pick<SqliteCommitStore, "ensureBaseFilesRemovedIndex" | "closed">,
  commitsDb: string,
  options: EnsureIndexOptions = {},
): Promise<boolean> {
  return ensureIndexes(
    store,
    commitsDb,
    options,
    (build) => store.ensureBaseFilesRemovedIndex(build),
  );
}

interface EnsureIndexOptions {
  readonly build?: IndexBuild;
  readonly now?: () => number;
}

type IndexBuild = (path: string, sql: string) => Promise<void>;

async function ensureIndexes(
  store: Pick<SqliteCommitStore, "closed">,
  commitsDb: string,
  options: EnsureIndexOptions,
  ensure: (build: IndexBuild) => Promise<boolean>,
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
        const built = await ensure(build);
        span.setAttribute("swamp.datastore.v3.index.built", built);
        return built;
      },
    );
    if (built) logger.info`Built the datastore's base files indexes`;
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
      .warn`Building the datastore's base files indexes failed; until it is tried again in an hour, base reads may walk every file and deleted files' rows are kept: ${error}`;
    return false;
  }
}
