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

import type { CommitChange } from "../../domain/datastore_v3/commit_store.ts";
import { CommitsCompactedError } from "../../domain/datastore_v3/commit_store.ts";
import {
  type CommitLogEntry,
  commitLogEntryOf,
  type CommitLogHistory,
} from "../../domain/datastore_v3/commit_log_entry.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";

export const DATASTORE_LOG_DEFAULT_LIMIT = 100;
export const DATASTORE_LOG_MAX_LIMIT = 1000;

export interface DatastoreLogData {
  /** the commit store read, so a lagging replica copy can be told apart */
  readonly source: string;
  readonly since?: number;
  readonly headCursor: number;
  readonly compactedThrough: number;
  readonly entries: readonly CommitLogEntry[];
  /** pass as --since for the next page; absent on the last page and without --since */
  readonly nextCursor?: number;
  /** on a newest page with older commits stored: pass as --since to list them */
  readonly olderCursor?: number;
}

export type DatastoreLogEvent =
  | { kind: "completed"; data: DatastoreLogData }
  | { kind: "error"; error: SwampError };

export interface DatastoreLogDeps {
  readonly source: string;
  readonly history: () => Promise<CommitLogHistory>;
  readonly changesSince: (
    cursor: number,
    limit: number,
  ) => Promise<readonly CommitChange[]>;
  readonly newestChanges: (limit: number) => Promise<readonly CommitChange[]>;
  /** read together, so olderCursor never names a point a compaction moved past */
  readonly storedCursorRange: () => Promise<
    {
      readonly oldest?: number;
      readonly newest?: number;
      readonly compactedThrough: number;
    }
  >;
}

export interface DatastoreLogInput {
  readonly since?: number;
  readonly limit?: number;
}

/** the one check of a listing's bounds, for the CLI's local and serve paths alike */
export function datastoreLogInputRefusal(
  input: DatastoreLogInput,
): SwampError | undefined {
  const limit = input.limit ?? DATASTORE_LOG_DEFAULT_LIMIT;
  if (
    !Number.isSafeInteger(limit) || limit < 1 ||
    limit > DATASTORE_LOG_MAX_LIMIT
  ) {
    return {
      code: "validation_failed",
      message:
        `--limit must be a whole number from 1 to ${DATASTORE_LOG_MAX_LIMIT}: ${limit}`,
    };
  }
  const since = input.since;
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) {
    return {
      code: "validation_failed",
      message: `--since must be a cursor, a whole number from 0: ${since}`,
    };
  }
  return undefined;
}

export async function* datastoreLog(
  ctx: LibSwampContext,
  deps: DatastoreLogDeps,
  input: DatastoreLogInput,
): AsyncIterable<DatastoreLogEvent> {
  yield* withGeneratorSpan(
    "swamp.datastore.log",
    {},
    (async function* () {
      const refusal = datastoreLogInputRefusal(input);
      if (refusal !== undefined) {
        yield { kind: "error", error: refusal };
        return;
      }
      const limit = input.limit ?? DATASTORE_LOG_DEFAULT_LIMIT;
      const since = input.since;
      let changes: readonly CommitChange[];
      try {
        changes = since === undefined
          ? await deps.newestChanges(limit)
          : await deps.changesSince(since, limit);
      } catch (error) {
        if (!(error instanceof CommitsCompactedError)) throw error;
        yield {
          kind: "error",
          error: {
            code: "commits_compacted",
            message:
              `The commits after cursor ${since} up to ${error.point} were compacted into the base and cannot be listed one by one. Run again with --since ${error.point} to list every commit still stored.`,
          },
        };
        return;
      }
      // read after the page, so a commit landing meanwhile never hides the next
      const history = await deps.history();
      // the stored rows, not the head: a truncation leaves the head past them
      const stored = await deps.storedCursorRange();
      const entries = changes.map(commitLogEntryOf);
      const first = entries.at(0)?.cursor;
      const last = entries.at(-1)?.cursor;
      ctx.logger.debug`Listed ${entries.length} commits of ${deps.source}`;
      yield {
        kind: "completed",
        data: {
          source: deps.source,
          ...(since !== undefined ? { since } : {}),
          headCursor: history.headCursor,
          compactedThrough: history.compactedThrough,
          entries,
          ...(since !== undefined && last !== undefined &&
              stored.newest !== undefined && last < stored.newest
            ? { nextCursor: last }
            : {}),
          ...(since === undefined && first !== undefined &&
              stored.oldest !== undefined && stored.oldest < first
            ? { olderCursor: stored.compactedThrough }
            : {}),
        },
      };
    })(),
  );
}
