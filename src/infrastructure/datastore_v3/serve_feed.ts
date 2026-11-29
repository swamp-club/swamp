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

/**
 * a replicating datastore gives each node its own copy, appended at the
 * leader's cursor; otherwise nodes share one commits.db and the feed only
 * prompts a read model catch-up. Out of order throws FeedDivergedError
 */

import { Commit } from "../../domain/datastore_v3/commit.ts";
import { FeedDivergedError } from "./sqlite_commit_store.ts";
import { v3CommitsDbPath } from "./v3_datastore.ts";
import { holdsCurrentV3WriterLease } from "./v3_writer_lock.ts";
import { v3ReplicatesAt } from "./v3_datastore_binding.ts";
import {
  type V3DatastoreConfig,
  v3DatastoreFor,
  v3FollowerCopyUnrestored,
} from "./v3_repo_context.ts";

export { FeedDivergedError };

export interface LeaderChange {
  readonly cursor: number;
  readonly commit: unknown;
}

/** @throws while the copy waits for a restore it needed */
export function v3FollowerCopyCursor(
  repoDir: string,
  config: V3DatastoreConfig,
): number {
  if (v3FollowerCopyUnrestored(repoDir, config)) {
    throw new Error(
      "this node's copy must be restored from the lineage before it follows the leader: no leader's feed is followed from it until a restore runs",
    );
  }
  return v3DatastoreFor(repoDir, config).commitStore.highWaterMark().cursor;
}

/** undefined when unreadable: an unknown size never takes the node out of rotation */
export async function v3FollowerWalBytes(
  repoDir: string,
  config: V3DatastoreConfig,
): Promise<number | undefined> {
  try {
    const commitsDb = v3CommitsDbPath(config.path, repoDir);
    return (await Deno.stat(`${commitsDb}-wal`)).size;
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? 0 : undefined;
  }
}

/**
 * Applies `changes` from the leader's feed, in order, then catches the read
 * model up. Does nothing on a node that holds the writer lease: its own
 * commits are the log.
 *
 * @throws FeedDivergedError when the copy cannot take a commit in order
 */
export async function applyV3LeaderChanges(
  repoDir: string,
  config: V3DatastoreConfig,
  changes: readonly LeaderChange[],
): Promise<void> {
  if (holdsCurrentV3WriterLease(config.path)) return;
  const handle = v3DatastoreFor(repoDir, config);
  if (v3ReplicatesAt(config.path)) {
    for (const change of changes) {
      let commit: Commit;
      try {
        commit = await Commit.fromJSON(change.commit);
      } catch (error) {
        throw new FeedDivergedError(
          `the leader's commit at cursor ${change.cursor} could not be read: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (commit.namespace !== config.namespace && config.namespace) {
        throw new FeedDivergedError(
          `the leader sent a commit of namespace ${commit.namespace}`,
        );
      }
      // per change, just before it is queued: a lease taken while this batch
      // applies makes the rest a fenced writer's commits
      if (holdsCurrentV3WriterLease(config.path)) return;
      await handle.commitStore.appendFromLeader({
        cursor: change.cursor,
        commit,
      });
    }
  }
  await handle.catchUp();
}
