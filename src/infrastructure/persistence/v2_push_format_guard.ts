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
  DATASTORE_FORMAT_MARKER_KEY,
  DATASTORE_FORMAT_UNSUPPORTED_CODE,
  describeMovedOrMigrating,
  SUPPORTED_CUSTOM_DATASTORE_FORMATS,
} from "../../domain/datastore/datastore_format.ts";
import type { DatastoreProvider } from "../../domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../../domain/datastore/datastore_sync_service.ts";
import type { DatastoreControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import { UserError } from "../../domain/errors.ts";
import { getSwampLogger } from "../logging/logger.ts";

const logger = getSwampLogger(["datastore", "format-guard"]);

/** as the format guard's own read: a remote that can't answer in time passes */
const PUSH_MARKER_READ_TIMEOUT_MS = 3_000;

export class DatastoreMovedOrMigratingError extends UserError {
  constructor(message: string) {
    super(message, DATASTORE_FORMAT_UNSUPPORTED_CODE);
    this.name = "DatastoreMovedOrMigratingError";
  }
}

/**
 * Every push first reads the datastore's format marker afresh: a run that
 * passed the per-process format guard before a migration began, then waited
 * for the lock, must not write into a datastore being migrated or moved.
 */
export function guardV2Pushes(provider: DatastoreProvider): DatastoreProvider {
  if (typeof provider.createSyncService !== "function") return provider;
  // the same service wraps to the same proxy, so identity checks still hold
  const wrapped = new WeakMap<object, DatastoreSyncService>();
  const createSyncService = (repoDir: string, cachePath: string) => {
    const service = provider.createSyncService!(repoDir, cachePath);
    if (typeof service !== "object" || service === null) return service;
    let guarded = wrapped.get(service);
    if (guarded === undefined) {
      // one store per service: each new store may open its own connections
      let store: DatastoreControlPlaneStore | undefined;
      guarded = guardService(
        service,
        () =>
          readMarkerFresh(() =>
            store ??= provider.datastoreControlPlaneStore?.() ??
              provider.createSyncService?.(repoDir, cachePath)
                .controlPlaneStore?.()
          ),
      );
      wrapped.set(service, guarded);
    }
    return guarded;
  };
  return new Proxy(provider, {
    get(target, property) {
      if (property === "createSyncService") return createSyncService;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** every other sync-service method reads the remote or touches only the local cache */
const REMOTE_WRITES: ReadonlySet<string> = new Set([
  "pushChanged",
  "preparePush",
  "commitPush",
  "exportCatalog",
  "repairNamespaceContamination",
  "repairUnpushedFiles",
  "migrateMonolithToShards",
]);

const CONTROL_PLANE_WRITES: ReadonlySet<string> = new Set([
  "put",
  "putIfAbsent",
  "delete",
]);

function guardService(
  service: DatastoreSyncService,
  readMarker: () => Promise<Uint8Array | null | "unreadable">,
): DatastoreSyncService {
  return guardMethods(service, REMOTE_WRITES, readMarker, (property, value) => {
    if (property === "controlPlaneStore") {
      return (...args: unknown[]) =>
        guardMethods(
          value(...args) as object,
          CONTROL_PLANE_WRITES,
          readMarker,
        );
    }
    if (property === "pushChanged") {
      return async (...args: unknown[]) => {
        // a clean cache pushes nothing: no read is added to every teardown
        if (!(await reportsClean(service, args[0]))) {
          refuseMovedOrMigrating(await readMarker());
        }
        return await value(...args);
      };
    }
    return undefined;
  });
}

/** only an extension that can say so, and says it has nothing to push */
async function reportsClean(
  service: DatastoreSyncService,
  options: unknown,
): Promise<boolean> {
  if (typeof service.localSyncState !== "function") return false;
  const namespace = (options as { namespace?: string } | undefined)?.namespace;
  try {
    const state = await service.localSyncState(
      namespace === undefined ? undefined : { namespace },
    );
    return !state.dirty && state.dirtyPaths.length === 0 &&
      !state.dirtyPathsOverflowed && state.peerDeleted.length === 0 &&
      state.dataKeyMigrated !== true;
  } catch {
    return false;
  }
}

/** `writes` re-read the marker before they run; every other member reaches `target` */
function guardMethods<T extends object>(
  target: T,
  writes: ReadonlySet<string>,
  readMarker: () => Promise<Uint8Array | null | "unreadable">,
  override?: (
    property: string,
    value: (...args: unknown[]) => unknown,
  ) => ((...args: unknown[]) => unknown) | undefined,
): T {
  if (typeof target !== "object" || target === null) return target;
  return new Proxy(target, {
    get(inner, property) {
      const value = Reflect.get(inner, property, inner);
      if (typeof value !== "function") return value;
      const bound = value.bind(inner) as (...args: unknown[]) => unknown;
      if (typeof property !== "string") return bound;
      const replaced = override?.(property, bound);
      if (replaced !== undefined) return replaced;
      if (!writes.has(property)) return bound;
      return async (...args: unknown[]) => {
        refuseMovedOrMigrating(await readMarker());
        return await bound(...args);
      };
    },
  });
}

async function readMarkerFresh(
  storeOf: () => DatastoreControlPlaneStore | undefined,
): Promise<Uint8Array | null | "unreadable"> {
  try {
    const store = storeOf();
    if (store === undefined) return "unreadable";
    const signal = AbortSignal.timeout(PUSH_MARKER_READ_TIMEOUT_MS);
    return await store.get(DATASTORE_FORMAT_MARKER_KEY, { signal });
  } catch (error) {
    logger
      .debug`The datastore format marker could not be read before a push; pushing as the format guard would: ${error}`;
    return "unreadable";
  }
}

/** a migrating or moved marker, or one naming a format this swamp can't read, refuses */
export function refuseMovedOrMigrating(
  bytes: Uint8Array | null | "unreadable",
): void {
  if (bytes === null || bytes === "unreadable") return;
  let record;
  try {
    record = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new DatastoreMovedOrMigratingError(
      `The datastore format marker _control/${DATASTORE_FORMAT_MARKER_KEY} is ` +
        "not valid JSON, so nothing was pushed.",
    );
  }
  const moved = typeof record === "object" && record !== null
    ? describeMovedOrMigrating({
      ...(typeof record.movedTo === "string"
        ? { movedTo: record.movedTo }
        : {}),
      ...(record.migrating !== undefined
        ? {
          migrating: {
            ...(typeof record.migrating?.startedAt === "string"
              ? { startedAt: record.migrating.startedAt }
              : {}),
            ...(typeof record.migrating?.host === "string"
              ? { host: record.migrating.host }
              : {}),
          },
        }
        : {}),
    })
    : undefined;
  if (moved !== undefined) throw new DatastoreMovedOrMigratingError(moved);
  const required = record?.minReaderFormat ?? record?.format;
  if (
    typeof required === "number" &&
    !SUPPORTED_CUSTOM_DATASTORE_FORMATS.includes(required)
  ) {
    throw new DatastoreMovedOrMigratingError(
      `This datastore now needs format ${required} support, which this swamp ` +
        "lacks. Nothing was pushed: upgrade swamp.",
    );
  }
}
