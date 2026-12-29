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
  DEFAULT_DATASTORE_SUBDIRS,
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../../domain/datastore/datastore_config.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import {
  type DatastorePathResolver,
  resolverEngine,
} from "../../domain/datastore/datastore_path_resolver.ts";
import type { PushPreviewSummary } from "../../domain/datastore/datastore_sync_service.ts";
import { runBoundedSync } from "../../infrastructure/persistence/datastore_sync_coordinator.ts";
import { dirHasFiles } from "../../infrastructure/persistence/directory_merge.ts";
import { clearUnrecordedLockfilePublishPending } from "../../infrastructure/persistence/pending_lockfile_publish.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";

import { join } from "@std/path";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

/** hydrate writes the files a lazy v3 checkout is owed; it moves no data */
export type DatastoreSyncMode = "push" | "pull" | "sync" | "hydrate";

export interface DatastoreSyncData {
  mode: DatastoreSyncMode;
  filesPushed?: number;
  filesPulled?: number;
  filesHydrated?: number;
  /** recorded data versions published under their behavior locks */
  recordedVersionsPublished?: number;
  /** recorded data versions dropped: another run wrote the same number */
  recordedVersionsDropped?: number;
  /** behaviors an interrupted run left, published under their locks */
  interruptedRunsPublished?: number;
  errors?: string[];
}

/** a script's preview still publishes what earlier runs left, and says so */
export interface DatastoreSyncPreviewData extends
  Pick<
    DatastoreSyncData,
    | "recordedVersionsPublished"
    | "recordedVersionsDropped"
    | "interruptedRunsPublished"
  > {
  mode: "push";
  summary: PushPreviewSummary;
}

export type DatastoreSyncEvent =
  | { kind: "syncing"; mode: DatastoreSyncMode }
  | { kind: "preview"; data: DatastoreSyncPreviewData }
  | { kind: "completed"; data: DatastoreSyncData }
  | { kind: "error"; error: SwampError };

export interface DatastoreSyncInput {
  mode: DatastoreSyncMode;
  confirm?: boolean;
  /**
   * what publishing the versions earlier runs recorded did, before this sync
   * took the global lock those behavior locks wait on
   */
  recordedVersions?: {
    published: number;
    dropped: number;
    runsSettled?: number;
  };
}

function recordedVersionFields(
  input: DatastoreSyncInput,
): Pick<
  DatastoreSyncData,
  | "recordedVersionsPublished"
  | "recordedVersionsDropped"
  | "interruptedRunsPublished"
> {
  const recorded = input.recordedVersions;
  if (recorded === undefined) return {};
  const runs = recorded.runsSettled ?? 0;
  return {
    ...(recorded.published + recorded.dropped > 0
      ? {
        recordedVersionsPublished: recorded.published,
        recordedVersionsDropped: recorded.dropped,
      }
      : {}),
    ...(runs > 0 ? { interruptedRunsPublished: runs } : {}),
  };
}

export interface DatastoreSyncDeps {
  validateSyncSupport: () => Promise<{
    supported: boolean;
    type: string;
    errorMessage?: string;
  }>;
  pushSync: () => Promise<{ filesPushed: number }>;
  pullSync: () => Promise<{ filesPulled: number }>;
  fullSync: () => Promise<{
    filesPulled: number;
    filesPushed: number;
    errors: string[];
  }>;
  previewPush?: () => Promise<PushPreviewSummary>;
  checkUnmigratedData?: () => Promise<{
    unmigrated: boolean;
    directories: string[];
    namespace: string;
  }>;
  /** absent unless the datastore is v3, whose checkout may owe files */
  hydrateOwed?: () => Promise<{ hydrated: number }>;
}

export interface CreateDatastoreSyncDepsOptions {
  /**
   * wins over CustomDatastoreConfig.syncTimeoutMs, the env var and the default;
   * validated at the CLI boundary, must be > 0
   */
  readonly syncTimeoutMsOverride?: number;
}

export async function createDatastoreSyncDeps(
  repoDir: string,
  datastoreResolver: DatastorePathResolver,
  options: CreateDatastoreSyncDepsOptions = {},
): Promise<DatastoreSyncDeps> {
  await datastoreTypeRegistry.ensureLoaded();
  const config = datastoreResolver.config();

  // a v3 datastore on a bucket replicates as it commits, so there is nothing to
  // sync; a filesystem v3 datastore keeps its own refusal below
  if (
    isCustomDatastoreConfig(config) &&
    resolverEngine(datastoreResolver) === "v3"
  ) {
    return makeUnsupportedDeps(
      config.type,
      "Datastore sync is only for format 2 datastores. This is a format 3 " +
        "(v3) datastore, which replicates to its bucket as it commits, so " +
        "there is nothing to sync.",
    );
  }
  if (
    isCustomDatastoreConfig(config) &&
    resolverEngine(datastoreResolver) !== "v3"
  ) {
    await datastoreTypeRegistry.ensureTypeLoaded(config.type);
    const typeInfo = datastoreTypeRegistry.get(config.type);
    if (!typeInfo?.createProvider) {
      return makeUnsupportedDeps(
        config.type,
        `Datastore type "${config.type}" has no provider.`,
      );
    }
    const provider = typeInfo.createProvider(config.config);
    if (!provider.createSyncService) {
      return makeUnsupportedDeps(
        config.type,
        `Datastore type "${config.type}" does not support sync operations. ` +
          `Only lock-based operations are available.`,
      );
    }
    if (!config.cachePath) {
      return makeUnsupportedDeps(
        config.type,
        `Datastore type "${config.type}" has no cache path configured for sync.`,
      );
    }
    const syncService = provider.createSyncService(repoDir, config.cachePath);
    const timeoutMs = resolveSyncTimeoutMs(
      config,
      options.syncTimeoutMsOverride,
    );
    const label = config.type;
    const ns = config.namespace;
    return {
      validateSyncSupport: () =>
        Promise.resolve({ supported: true, type: config.type }),
      previewPush: syncService.previewPush
        ? async () => {
          return await runBoundedSync(
            label,
            "push",
            timeoutMs,
            (signal) =>
              syncService.previewPush!({
                signal,
                namespace: ns,
              }),
          );
        }
        : undefined,
      pushSync: async () => {
        const count = await runBoundedSync(
          label,
          "push",
          timeoutMs,
          (signal) =>
            syncService.pushChanged({
              signal,
              ...(ns ? { namespace: ns } : {}),
            }),
        );
        // A full push publishes the lockfile too, so a failed publish never
        // recorded needs no retry; a recorded change is kept for the next write
        // to replay.
        await clearUnrecordedLockfilePublishPending(repoDir).catch(() => {});
        return { filesPushed: typeof count === "number" ? count : 0 };
      },
      pullSync: async () => {
        const count = await runBoundedSync(
          label,
          "pull",
          timeoutMs,
          (signal) =>
            syncService.pullChanged({
              signal,
              ...(ns ? { namespace: ns } : {}),
            }),
        );
        return { filesPulled: typeof count === "number" ? count : 0 };
      },
      fullSync: async () => {
        const pulled = await runBoundedSync(
          label,
          "pull",
          timeoutMs,
          (signal) =>
            syncService.pullChanged({
              signal,
              ...(ns ? { namespace: ns } : {}),
            }),
        );
        const pushed = await runBoundedSync(
          label,
          "push",
          timeoutMs,
          (signal) =>
            syncService.pushChanged({
              signal,
              ...(ns ? { namespace: ns } : {}),
            }),
        );
        await clearUnrecordedLockfilePublishPending(repoDir).catch(() => {});
        return {
          filesPulled: typeof pulled === "number" ? pulled : 0,
          filesPushed: typeof pushed === "number" ? pushed : 0,
          errors: [],
        };
      },
      checkUnmigratedData: ns
        ? async () => {
          const found: string[] = [];
          for (const subdir of DEFAULT_DATASTORE_SUBDIRS) {
            try {
              const stat = await Deno.stat(join(config.cachePath!, subdir));
              if (
                stat.isDirectory &&
                await dirHasFiles(join(config.cachePath!, subdir))
              ) {
                found.push(subdir);
              }
            } catch {
              // Not found — expected when migrated
            }
          }
          return {
            unmigrated: found.length > 0,
            directories: found,
            namespace: ns,
          };
        }
        : undefined,
    };
  }

  return makeUnsupportedDeps(
    config.type,
    "Datastore sync is only available for sync-capable custom datastores. " +
      `Current datastore type: ${config.type}`,
  );
}

/** a v3 checkout drains what it is owed; any other datastore refuses */
export function createDatastoreHydrateDeps(
  hydrateOwed: (() => Promise<{ hydrated: number }>) | undefined,
): DatastoreSyncDeps {
  const deps = makeUnsupportedDeps(
    "hydrate",
    "--hydrate cannot be combined with a sync of data.",
  );
  return hydrateOwed !== undefined ? { ...deps, hydrateOwed } : deps;
}

function makeUnsupportedDeps(
  type: string,
  errorMessage: string,
): DatastoreSyncDeps {
  const reject = () =>
    Promise.resolve({
      supported: false,
      type,
      errorMessage,
    });
  const fail = (): never => {
    throw new Error(errorMessage);
  };
  return {
    validateSyncSupport: reject,
    pushSync: fail,
    pullSync: fail,
    fullSync: fail,
  };
}

export async function* datastoreSync(
  ctx: LibSwampContext,
  deps: DatastoreSyncDeps,
  input: DatastoreSyncInput,
): AsyncIterable<DatastoreSyncEvent> {
  yield* withGeneratorSpan(
    "swamp.datastore.sync.command",
    {},
    (async function* () {
      ctx.logger.debug`Executing datastore sync in ${input.mode} mode`;

      if (input.mode === "hydrate") {
        if (!deps.hydrateOwed) {
          yield {
            kind: "error",
            error: {
              code: "hydrate_not_supported",
              message: "--hydrate is only for format 3 (v3) datastores, " +
                "whose checkouts may owe files; this datastore is format 2. " +
                "Use `swamp datastore sync --pull` to fetch its data.",
            },
          };
          return;
        }
        yield { kind: "syncing", mode: "hydrate" };
        const result = await deps.hydrateOwed();
        yield {
          kind: "completed",
          data: { mode: "hydrate", filesHydrated: result.hydrated },
        };
        return;
      }

      const validation = await deps.validateSyncSupport();
      if (!validation.supported) {
        yield {
          kind: "error",
          error: {
            code: "sync_not_supported",
            message: validation.errorMessage ??
              `Datastore type "${validation.type}" does not support sync.`,
          },
        };
        return;
      }

      if (
        (input.mode === "push" || input.mode === "sync") &&
        deps.checkUnmigratedData
      ) {
        const unmigratedResult = await deps.checkUnmigratedData();
        if (unmigratedResult.unmigrated) {
          yield {
            kind: "error",
            error: {
              code: "unmigrated_data",
              message: `Cannot push: un-migrated data found at root level ` +
                `(${unmigratedResult.directories.join(", ")}). ` +
                `Run 'swamp datastore namespace migrate' to preview, ` +
                `then --confirm to move data under the ` +
                `"${unmigratedResult.namespace}" namespace before pushing.`,
            },
          };
          return;
        }
      }

      if (input.mode === "push") {
        if (!input.confirm && deps.previewPush) {
          const summary = await deps.previewPush();
          if (summary.total > 0) {
            yield {
              kind: "preview",
              data: { mode: "push", summary, ...recordedVersionFields(input) },
            };
            return;
          }
        }
        yield { kind: "syncing", mode: input.mode };
        const result = await deps.pushSync();
        yield {
          kind: "completed",
          data: {
            mode: "push",
            filesPushed: result.filesPushed,
            ...recordedVersionFields(input),
          },
        };
      } else if (input.mode === "pull") {
        yield { kind: "syncing", mode: input.mode };
        const result = await deps.pullSync();
        yield {
          kind: "completed",
          data: { mode: "pull", filesPulled: result.filesPulled },
        };
      } else {
        yield { kind: "syncing", mode: input.mode };
        const result = await deps.fullSync();
        yield {
          kind: "completed",
          data: {
            mode: "sync",
            filesPulled: result.filesPulled,
            filesPushed: result.filesPushed,
            ...recordedVersionFields(input),
            errors: result.errors,
          },
        };
      }
    })(),
  );
}
