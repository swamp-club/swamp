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

import { getSwampLogger } from "../logging/logger.ts";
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

// another process's write in flight is waited out, never failed on
const BUILD_BUSY_TIMEOUT_MS = 60_000;

/**
 * Builds base_files' owner index on a connection of its own in a Worker: a
 * large store takes seconds, and the caller's event loop keeps renewing its
 * leases meanwhile.
 */
export async function buildBaseFilesOwnerIndexOffThread(
  path: string,
): Promise<void> {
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
  }
}

/**
 * Builds the index once, off the caller's thread; a failure is logged and
 * left for the next start, since every query is correct without it.
 */
export async function ensureV3BaseFilesOwnerIndex(
  store: Pick<SqliteCommitStore, "ensureBaseFilesOwnerIndex">,
  build: (path: string) => Promise<void> = buildBaseFilesOwnerIndexOffThread,
): Promise<boolean> {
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
    return built;
  } catch (error) {
    logger
      .warn`Building the datastore's base files owner index failed; base reads walk every file until a later start builds it: ${error}`;
    return false;
  }
}
