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

import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
} from "../domain/datastore/datastore_config.ts";
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";

/**
 * the datastore root's control plane, through a sync service of its own: the
 * repository's service binds its namespace irrevocably, so it must never read
 * the root. Undefined without a namespace or a remote control plane
 */
export function openRootControlPlaneStore(
  repoDir: string,
  datastoreConfig: DatastoreConfig,
): ControlPlaneStore | undefined {
  if (!isCustomDatastoreConfig(datastoreConfig)) return undefined;
  if (!datastoreConfig.namespace || !datastoreConfig.cachePath) {
    return undefined;
  }
  const provider = datastoreTypeRegistry.get(datastoreConfig.type)
    ?.createProvider?.(datastoreConfig.config);
  const syncService = provider?.createSyncService?.(
    repoDir,
    datastoreConfig.cachePath,
  );
  return syncService?.controlPlaneStore?.();
}
