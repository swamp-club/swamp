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

import { join } from "@std/path";
import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../domain/datastore/datastore_config.ts";
import {
  type DatastoreSyncService,
  type HydrateFileHook,
  SyncTimeoutError,
} from "../domain/datastore/datastore_sync_service.ts";
import { isFilenameSafeDefinitionName } from "../domain/definitions/definition.ts";
import type { AutoDefinitionRecovery } from "../domain/models/model_lookup.ts";
import { runBoundedSync } from "../infrastructure/persistence/datastore_sync_coordinator.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const AUTO_DEFINITIONS_SUBDIR = "auto-definitions";

/**
 * only a v2 datastore that syncs a local cache needs this: a v3 copy catches
 * up, and a filesystem datastore's files are already shared
 */
export function autoDefinitionRecovery(
  syncService: DatastoreSyncService | undefined,
  config: DatastoreConfig,
  autoDefinitionsDir: string,
  hydrate: HydrateFileHook | undefined,
): AutoDefinitionRecovery | undefined {
  if (!syncService || !isCustomDatastoreConfig(config) || !config.cachePath) {
    return undefined;
  }
  const timeoutMs = resolveSyncTimeoutMs(config);
  const pull = async (): Promise<"changed" | "unchanged"> => {
    const pulled = await runBoundedSync(
      config.type,
      "pull",
      timeoutMs,
      (signal) =>
        syncService.pullChanged({
          signal,
          subdirs: [AUTO_DEFINITIONS_SUBDIR],
          ...(config.namespace ? { namespace: config.namespace } : {}),
        }),
    );
    return pulled !== 0 ? "changed" : "unchanged";
  };
  return async ({ type, name }) => {
    const logger = getSwampLogger(["datastore", "sync"]);
    try {
      // a name outside the filename-safe rule is stored under its id, so only
      // a pull can bring it
      if (hydrate && type && name && isFilenameSafeDefinitionName(name)) {
        const path = join(
          autoDefinitionsDir,
          type.toDirectoryPath(),
          `${name}.yaml`,
        );
        logger.debug`Fetching ${name} (${type.normalized}) from ${config.type}`;
        // an older swamp may have stored it under its id, and an extension
        // whose fetch fails may still pull
        try {
          if (
            await runBoundedSync(
              config.type,
              "pull",
              timeoutMs,
              (signal) => hydrate(path, { signal }),
            )
          ) {
            return "changed";
          }
        } catch (error) {
          // a timeout would only cost the pull a second full budget
          if (error instanceof SyncTimeoutError) throw error;
          logger.debug`Fetching ${name} failed, pulling instead: ${error}`;
        }
      }
      logger.debug`Pulling ${AUTO_DEFINITIONS_SUBDIR} from ${config.type}`;
      return await pull();
    } catch (error) {
      // best effort: a datastore that cannot be reached leaves the local
      // answer standing, and the caller is told what that risks
      logger.warn(
        "Could not check {datastore} for {target}, so the answer comes from this checkout's copy alone; a definition created now may duplicate one another checkout holds: {error}",
        {
          datastore: config.type,
          target: name ?? "the definition",
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return "unreachable";
    }
  };
}
