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

import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
} from "../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import { UserError } from "../domain/errors.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  serverTokenChangedUnderLock,
  type ServerTokenTarget,
  serverTokenTargetRefusal,
} from "../libswamp/access/token_holders.ts";

export interface ServerTokenTargetSource {
  readonly resolveToken: (idOrName: string) => Promise<ServerTokenTarget>;
  readonly syncService?: Pick<DatastoreSyncService, "pullChanged">;
  readonly datastoreConfig: DatastoreConfig;
  readonly catalogStore: Pick<RepositoryContext["catalogStore"], "invalidate">;
}

/**
 * Call it holding the name lock. It pulls first: a token another machine
 * minted has no record here, and would be refused as not found.
 */
export async function pullServerTokenTarget(
  source: ServerTokenTargetSource,
  idOrName: string,
  lockedName: string,
): Promise<Extract<ServerTokenTarget, { kind: "found" }>> {
  const { syncService, datastoreConfig, catalogStore } = source;
  if (syncService) {
    await syncService.pullChanged({
      namespace: isCustomDatastoreConfig(datastoreConfig)
        ? datastoreConfig.namespace
        : undefined,
    });
    catalogStore.invalidate();
  }
  const token = await source.resolveToken(idOrName);
  if (token.kind !== "found") {
    throw new UserError(serverTokenTargetRefusal(token, idOrName).message);
  }
  // an id whose definition only the pull brought was locked under the id
  if (token.name !== lockedName) {
    throw new UserError(serverTokenChangedUnderLock(idOrName).message);
  }
  return token;
}
