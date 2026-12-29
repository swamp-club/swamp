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

import type { DatastoreSyncService } from "../../domain/datastore/datastore_sync_service.ts";
import { UserError } from "../../domain/errors.ts";

/**
 * pulls every record with its content, or throws; resolves to the number of
 * files pulled
 */
export async function pullWholeDatastore(
  service: Pick<DatastoreSyncService, "pullChanged" | "localSyncState">,
  namespace: string | undefined,
  signal: AbortSignal,
): Promise<number> {
  const lazy = async () =>
    (await service.localSyncState?.({ namespace, signal }))?.lazy;
  // a service may learn that its cache is lazy only during its first pull, and
  // take an up-to-date index for a complete cache; the second pull then knows
  if (await lazy() !== false) {
    await service.pullChanged({ namespace, signal, metadataOnly: true });
  }
  const pulled = await service.pullChanged({ namespace, signal });
  if (await lazy()) {
    throw new UserError(
      "the local cache is still missing content stored only on the remote",
    );
  }
  return typeof pulled === "number" ? pulled : 0;
}
