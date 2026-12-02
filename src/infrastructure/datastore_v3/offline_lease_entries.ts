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

import { explicitLeaseOn } from "./explicit_model_leases.ts";
import { SqliteCommitOutbox } from "./sqlite_commit_outbox.ts";
import { v3CommitsDbPath, v3OutboxPath } from "./v3_datastore.ts";

/**
 * the checkout's offline entries still queued under its explicit lease on
 * `lockKey`; none when it holds no such lease or has no outbox
 */
export async function offlineEntriesUnderCheckoutLease(
  root: string,
  repoDir: string,
  lockKey: string,
): Promise<number> {
  const lease = await explicitLeaseOn(root, lockKey);
  if (lease === undefined) return 0;
  const path = v3OutboxPath(v3CommitsDbPath(root, repoDir));
  try {
    await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return 0;
    throw error;
  }
  const outbox = new SqliteCommitOutbox(path);
  try {
    const { entries } = await outbox.entries();
    return entries.filter((entry) =>
      entry.state === "offline" && entry.abandonedAt === undefined &&
      entry.lease?.leaseId === lease.leaseId
    ).length;
  } finally {
    await outbox.close();
  }
}
