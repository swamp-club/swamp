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

import { ensureDir } from "@std/fs";
import {
  basename,
  isAbsolute,
  join,
  relative,
  resolve,
  SEPARATOR,
} from "@std/path";
import {
  CATALOG_FILES,
  classifyInRepoConfig,
  type ConfigTierConflict,
  type DatastoreConfig,
  type DatastoreConfigData,
  DEFAULT_SYNC_TIMEOUT_MS,
  type FilesystemDatastoreConfig,
  getDatastoreDirectories,
  inRepoConfigMigrationSkips,
  type InRepoConfigRole,
  isRunLogFile,
  mayHoldRunLogs,
  mergeSetupDatastoreBlock,
  planConfigTierMerge,
  PULLED_EXTENSIONS_SUBDIR,
  SYNC_TIMEOUT_ENV_VAR,
} from "../../domain/datastore/datastore_config.ts";
import {
  migrateDatastore,
  verifyMigration,
} from "../../domain/datastore/datastore_migration_service.ts";
import type { DatastoreProvider } from "../../domain/datastore/datastore_provider.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import {
  getMigrationSentinelPath,
  isConfigTierPopulated,
} from "../../domain/datastore/managed_config_migration.ts";
import { containsExpressions } from "../../domain/expressions/contains_expressions.ts";
import {
  createNamespace,
  isReservedNamespaceName,
  namespaceCollidesWithLayout,
  restoreNamespace,
} from "../../domain/data/namespace.ts";
import { layoutCollisionMessage } from "./namespace_migrate.ts";
import { UserError } from "../../domain/errors.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { collapseEnvVars } from "../../infrastructure/persistence/env_path.ts";
import { FilesystemDatastoreVerifier } from "../../infrastructure/persistence/filesystem_datastore_verifier.ts";
import { removeCatalogDb } from "../../infrastructure/persistence/repository_factory.ts";
import {
  datastoreBlockEngine,
  ensureSupportedDatastoreFormat,
} from "../../infrastructure/persistence/datastore_format_guard.ts";
import {
  type DatastoreEngine,
  InvalidDatastoreFormatMarkerError,
  LostDatastoreFormatMarkerError,
} from "../../domain/datastore/datastore_format.ts";
import {
  isCheckoutLocalKey,
  REPO_LOCAL_STREAM_SUBDIRS,
} from "../../infrastructure/datastore_v3/record_path_guard.ts";
import {
  checkoutRecordSubdirs,
  hasDatastoreRecords,
} from "../../infrastructure/persistence/datastore_records.ts";
import { acquireV3WriterLock } from "../../infrastructure/datastore_v3/v3_writer_lock.ts";
import {
  hasV3Commits,
  initializeV3Datastore,
  isFreshV3Skeleton,
} from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { assertV3BucketHost } from "../../infrastructure/datastore_v3/v3_datastore_binding.ts";
import { assertV3CacheSubdirsContained } from "../../infrastructure/datastore_v3/cache_root_containment.ts";
import { assertV3BucketExtensionVersions } from "../../infrastructure/persistence/datastore_extension_version.ts";
import { resolveModelsDir } from "../../infrastructure/persistence/resolve_models_dir.ts";
import {
  initializeV3BucketDatastore,
  inspectV3BucketTarget,
} from "../../infrastructure/datastore_v3/v3_bucket_setup.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import {
  type RepoMarkerData,
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { summarizeSyncError } from "../../infrastructure/persistence/sync_error_diagnostic.ts";
import {
  CARRY_PROGRESS_STEP,
  clearControlPlaneMoved,
  controlPlaneCarryConcurrency,
  controlPlaneMovedTo,
  copyControlPlaneToStore,
  gatherControlPlane,
  leftBehindGroups,
  markControlPlaneMoved,
  preflightTokenSecrets,
  progressEvery,
  sourceControlKeys,
  writeControlPlaneToFilesystem,
} from "../../infrastructure/persistence/control_plane_copy.ts";
import { isProcessAlive } from "../../infrastructure/process/process_kill.ts";
import {
  type BucketControlPlane,
  readBucketControlPlane,
} from "../../infrastructure/datastore_v3/migration/v2_bucket_reader.ts";
import {
  CLOCK_SKEW_MARGIN_MS,
  SERVE_HEARTBEAT_STALE_MS,
  serveHeartbeatFresh,
} from "../../infrastructure/datastore_v3/migration/bucket_freeze.ts";
import { isCarriedControlKey } from "../../domain/datastore/control_plane_carry.ts";
import { createHash } from "node:crypto";
import { YamlVaultConfigRepository } from "../../infrastructure/persistence/yaml_vault_config_repository.ts";
import { isLocalEncryptionType } from "../../domain/vaults/local_encryption_key_source.ts";
import { SyncTimeoutError } from "../../domain/datastore/datastore_sync_service.ts";
import {
  type DatastoreTarget,
  isSameDatastoreTarget,
} from "../../domain/datastore/datastore_target.ts";
import {
  type CacheDirectory,
  type CacheHandOver,
  cacheLocationOf,
  claimCacheDirectory,
  defaultCacheDirectory,
  handOverCacheDirectory,
  holdsFiles,
  pickCacheDirectory,
} from "../../infrastructure/persistence/cache_directory.ts";
import {
  type CacheSwap,
  stageCache,
  type StagedCache,
} from "../../infrastructure/persistence/staged_cache.ts";
import {
  adoptRootTokenSecrets,
  type BucketRootPlane,
  mayAdoptRootTokens,
  readBucketRootPlane,
} from "../../infrastructure/persistence/root_token_secrets_adoption.ts";
import { pullWholeDatastore } from "../../infrastructure/persistence/whole_pull.ts";
import {
  readNamespaceManifest,
  writeNamespaceManifest,
} from "../../infrastructure/persistence/namespace_manifest.ts";
import { runBoundedSync } from "../../infrastructure/persistence/datastore_sync_coordinator.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface DatastoreSetupData {
  type: string;
  path?: string;
  filesCopied: number;
  /** always 0 for filesystem datastores, which have no separate cache to hydrate */
  filesPulled: number;
  bytesCopied: number;
  directoriesMigrated: string[];
  errors: string[];
  retryHint?: string;
  namespace?: string;
  sourcePath?: string;
  destinationPath?: string;
  /**
   * data copied from an external filesystem datastore is left in place there,
   * which setup never cleans up
   */
  sourceKept?: boolean;
  format?: 3;
}

export type DatastoreSetupWarningData =
  | {
    /** no --format was given and v3 could not be used, so the setup is v2 */
    code: "format_2_default";
    message: string;
  }
  | {
    code: "existing_namespaces";
    message: string;
    existingNamespaces: string[];
  }
  | {
    /** managedConfig is on but the new datastore's config tier holds no config */
    code: "empty_config_tier";
    message: string;
    configTierPath: string;
  }
  | {
    /**
     * the datastore already had a config tier, so differing local config files
     * were not uploaded and stay in the repo
     */
    code: "remote_config_tier_kept";
    message: string;
    keptPaths: string[];
    localConfigPath: string;
  }
  | {
    code: "local_default_vault";
    message: string;
    vaultName: string;
  }
  | {
    /** local_encryption vaults other than the default one */
    code: "other_local_vaults";
    message: string;
    vaultNames: string[];
  }
  | {
    /** --skip-migration from a bucket: an explicit choice, never a silent one */
    code: "control_plane_not_carried";
    message: string;
    datastoreType: string;
  }
  | {
    /** a filesystem target's previous local plane, renamed aside, never merged */
    code: "control_plane_set_aside";
    message: string;
    paths: string[];
  }
  | {
    /** control-plane keys bound to the old host, named by prefix, never shown */
    code: "control_plane_left_behind";
    message: string;
    groups: { prefix: string; count: number }[];
  }
  | {
    /** an interrupted move's old cache, or one that could not be deleted */
    code: "previous_cache_kept";
    message: string;
    path: string;
  }
  | {
    /** a bucket's root can be another project's, so only the user can tell */
    code: "records_outside_namespace";
    message: string;
    namespace: string;
    /** whose records setup moved: the namespace's, the root's, or none */
    moved: "namespace" | "root" | "none";
  };

/** tierPath is undefined when the named datastore cannot be resolved */
export type ManagedConfigTierInspection =
  | { managed: false }
  | { managed: true; tierPath: string | undefined; populated: boolean };

export type DatastoreSetupEvent =
  | { kind: "validating" }
  | { kind: "migrating" }
  | { kind: "hydrating" }
  | { kind: "warning"; data: DatastoreSetupWarningData }
  | { kind: "completed"; data: DatastoreSetupData }
  | { kind: "error"; error: SwampError };

export interface DatastoreSetupFilesystemInput {
  datastorePath: string;
  repoDir: string;
  directories?: string[];
  skipMigration: boolean;
  outgoingCachePath?: string;
  /** resolved; .swamp.yaml's namespace, resolved here, when unset */
  outgoingNamespace?: string;
  /**
   * migration reads from it instead of {repoDir}/.swamp, and setup stops when
   * it is missing
   */
  outgoingDatastorePath?: string;
  /**
   * format 3 needs a new, empty path and a current datastore with no records to
   * migrate
   */
  format?: 2 | 3;
  /** with no format, v3 when it can be used here, else v2 */
  defaultV3?: boolean;
}

export type V3BucketTarget =
  | { readonly kind: "new" }
  | { readonly kind: "resumable" }
  | { readonly kind: "refused"; readonly reason: string };

export type V3TargetState =
  | { readonly kind: "absent" }
  | { readonly kind: "empty" }
  | { readonly kind: "refused"; readonly reason: string };

export interface DatastoreSetupDeps {
  requireUpgradedRepo: (repoDir: string) => Promise<void>;
  /** throws a UserError for an expression that cannot or may not resolve */
  resolveConfigExpressions: ResolveConfigExpressions;
  /**
   * throws a UserError when a subdirectory a v3 checkout would materialise
   * records in links out of its cache root
   */
  assertV3CacheContained: (
    repoDir: string,
    namespace: string,
    directories: readonly string[] | undefined,
  ) => Promise<void>;
  verifyPath: (
    path: string,
  ) => Promise<{ healthy: boolean; message: string }>;
  ensureDir: (path: string) => Promise<void>;
  getDatastoreDirectories: (config: {
    type: string;
    directories?: string[];
  }) => readonly string[];
  migrateData: (
    sourceDir: string,
    destPath: string,
    config: { type: string; path: string },
    skip?: readonly string[],
  ) => Promise<{
    filesCopied: number;
    bytesCopied: number;
    directoriesMigrated: string[];
    errors: string[];
  }>;
  verifyMigration: (
    sourceDir: string,
    destPath: string,
    config: { type: string; path: string },
    skip?: readonly string[],
  ) => Promise<{ valid: boolean; sourceCount: number; destCount: number }>;
  /** leaves any keep path that lies inside one of the removed dirs in place */
  cleanupSourceDirs: (
    sourceDir: string,
    dirs: string[],
    keep?: readonly string[],
  ) => Promise<void>;
  resolveInRepoConfigRole: (repoDir: string) => Promise<InRepoConfigRole>;
  listConfigTierConflicts: (
    localConfigDir: string,
    destConfigDir: string,
  ) => Promise<ConfigTierConflict[]>;
  /** setup calls it after rewriting .swamp.yaml, so it sees the new datastore */
  inspectManagedConfigTier: (
    repoDir: string,
  ) => Promise<ManagedConfigTierInspection>;
  findLocalDefaultVault: (repoDir: string) => Promise<string | undefined>;
  findOtherLocalVaults: (repoDir: string) => Promise<string[]>;
  updateRepoConfig: (
    repoDir: string,
    datastoreConfig: Record<string, unknown>,
  ) => Promise<void>;
  invalidateCatalog: (repoDir: string) => Promise<void>;
  collapseEnvVars: (path: string) => string;
  /**
   * setup calls it before its first write to the target; provider is the
   * target's, already built, for extension datastores
   */
  assertDatastoreFormat: (
    repoDir: string,
    config: DatastoreConfig,
    provider?: DatastoreProvider,
  ) => Promise<DatastoreEngine | void>;
  /**
   * a v3 datastore may be created at an absent path or an empty directory,
   * never a symlink
   */
  inspectV3Target: (path: string) => Promise<V3TargetState>;
  hasDatastoreRecords: (
    sourceDir: string,
    subdirs: readonly string[],
    skip: readonly string[],
    isOwn?: (segments: readonly string[]) => boolean,
  ) => Promise<boolean>;
  /**
   * the format marker comes first, then commits.db and _blobs/, so a crash
   * leaves a marked empty datastore or an unmarked empty directory, never v3
   * files without a marker
   */
  createV3Datastore: (path: string) => Promise<void>;
  assertV3BucketHost: (provider: DatastoreProvider, type: string) => void;
  assertV3ExtensionVersion: (type: string, repoDir: string) => Promise<void>;
  inspectV3BucketTarget: (
    provider: DatastoreProvider,
    type: string,
    repoDir: string,
    namespace: string | undefined,
  ) => Promise<V3BucketTarget>;
  /**
   * writes the format marker through the datastore-wide control plane, only if
   * none is there
   */
  createV3BucketDatastore: (
    provider: DatastoreProvider,
    type: string,
  ) => Promise<void>;
  /**
   * engine, since setup refuses to move a repo off v3; namespace, which a v3
   * setup keeps; repoId registers a namespace kept by a v2 setup
   */
  currentDatastore: (
    repoDir: string,
  ) => Promise<
    {
      engine: DatastoreEngine;
      /** as written in .swamp.yaml, expressions included */
      namespace?: string;
      repoId?: string;
      type?: string;
    }
  >;
  /**
   * a filesystem v3 datastore with no commits in a checkout with no records,
   * as repo init leaves one, held under its writer lock so nothing commits
   * before setup switches off it; undefined when it is not empty
   */
  holdEmptyV3: (repoDir: string) => Promise<(() => Promise<void>) | undefined>;
  /** the current bucket datastore's control plane; writes nothing */
  readOutgoingControlPlane: (
    repoDir: string,
    cachePath: string,
    signal: AbortSignal,
    namespace?: string,
  ) => Promise<BucketControlPlane>;
  /** the current bucket's root control plane, undefined when it offers none */
  readOutgoingRootPlane: (
    repoDir: string,
    cachePath: string,
    signal: AbortSignal,
  ) => Promise<BucketRootPlane | undefined>;
  /** the current extension datastore, its config expressions resolved */
  outgoingDatastoreTarget: (repoDir: string) => Promise<DatastoreTarget>;
  /**
   * pulls all of the current extension datastore into its cache, content a lazy
   * cache lacks included; resolves to the number of files pulled
   */
  hydrateOutgoingCache: (
    repoDir: string,
    cachePath: string,
    namespace: string | undefined,
    signal: AbortSignal,
  ) => Promise<number>;
  /** false when the current extension datastore cannot say */
  outgoingRootHoldsRecords: (
    repoDir: string,
    cachePath: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  stageCache: (cachePath: string) => Promise<StagedCache>;
  pickCacheDirectory: (
    repoId: string | undefined,
    location: string,
  ) => Promise<CacheDirectory>;
  claimCacheDirectory: (
    repoId: string | undefined,
    location: string,
  ) => Promise<CacheDirectory>;
  handOverCacheDirectory: (
    repoId: string | undefined,
    directory: string,
    location: string,
  ) => Promise<CacheHandOver>;
}

const MOVE_OFF_V3_REFUSAL: DatastoreSetupEvent = {
  kind: "error",
  error: {
    code: "validation_failed",
    message: "This repository uses a v3 datastore. Moving it to another " +
      "datastore is not supported yet: its records live in the checkout and " +
      "its commit log, and migrating v3 data is not available. Nothing was " +
      "changed.",
  },
};

function formatRefusal(err: unknown): DatastoreSetupEvent {
  if (err instanceof UserError && err.code) {
    return {
      kind: "error",
      error: { code: err.code, message: err.message, cause: err },
    };
  }
  throw err;
}

export async function* datastoreSetupFilesystem(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  input: DatastoreSetupFilesystemInput,
): AsyncIterable<DatastoreSetupEvent> {
  // the empty v3 datastore setup moves off stays locked until it has switched
  const held: { release?: () => Promise<void> } = {};
  // moving off an empty v3: its .swamp/_control is carried, never dropped
  let carryLocalPlane = false;
  try {
    yield* withGeneratorSpan(
      "swamp.datastore.setup",
      { "datastore.type": "filesystem" },
      (async function* () {
        yield { kind: "validating" };

        try {
          await deps.requireUpgradedRepo(input.repoDir);
        } catch (err) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: err instanceof Error ? err.message : String(err),
            },
          };
          return;
        }

        if ((await deps.currentDatastore(input.repoDir)).engine === "v3") {
          held.release = await deps.holdEmptyV3(input.repoDir);
          if (!held.release) {
            yield MOVE_OFF_V3_REFUSAL;
            return;
          }
          // nothing to migrate, but .swamp/_control still moves with the repo
          input = { ...input, skipMigration: true };
          carryLocalPlane = true;
        }

        let bound: BoundNamespace | undefined;
        try {
          bound = await boundNamespace(deps, input.repoDir);
        } catch (err) {
          // a v2 setup that moves nothing needs no namespace, and is the way off
          // a datastore whose settings no longer resolve
          const mayBeV3 = input.format === 3 ||
            (input.format === undefined && input.defaultV3);
          if (!input.skipMigration || mayBeV3) {
            yield {
              kind: "error",
              error: {
                code: "validation_failed",
                message: err instanceof Error ? err.message : String(err),
              },
            };
            return;
          }
        }
        input = {
          ...input,
          outgoingNamespace: input.outgoingNamespace ?? bound?.name,
        };

        let targetEngine: DatastoreEngine | void = undefined;
        try {
          targetEngine = await deps.assertDatastoreFormat(input.repoDir, {
            type: "filesystem",
            path: input.datastorePath,
          });
        } catch (err) {
          // a v3 setup that stopped before its marker reached disk leaves a
          // skeleton with a lost marker: re-running with --format 3 completes it
          // when it holds nothing else
          const resumable = input.format === 3 &&
            (err instanceof LostDatastoreFormatMarkerError ||
              err instanceof InvalidDatastoreFormatMarkerError) &&
            (await deps.inspectV3Target(input.datastorePath)).kind === "empty";
          if (!resumable) {
            yield formatRefusal(err);
            return;
          }
        }
        const unresolved = await unresolvedBucketRefusal(deps, input);
        if (unresolved) {
          yield unresolved;
          return;
        }
        if (input.outgoingCachePath !== undefined && !input.skipMigration) {
          yield { kind: "hydrating" };
          const hydrated = await hydrateOutgoingBucket(
            deps,
            input,
            input.outgoingCachePath,
            setupSyncTimeoutMs(),
          );
          if ("refusal" in hydrated) {
            yield hydrated.refusal;
            return;
          }
          if (hydrated.warning) yield hydrated.warning;
        }

        if (input.format === undefined && input.defaultV3) {
          const chosen = await defaultFilesystemFormat(
            ctx,
            deps,
            input,
            targetEngine === "v3",
            bound,
          );
          if (chosen.warning) {
            yield {
              kind: "warning",
              data: { code: "format_2_default", message: chosen.warning },
            };
          }
          if (chosen.format === 3) {
            yield* setupV3Filesystem(
              ctx,
              deps,
              { ...input, format: 3 },
              bound,
            );
            return;
          }
        }
        // a v3 target takes no v2 setup: v2's migration would copy the repo's
        // records into it, where a v3 checkout never reads them
        if (targetEngine === "v3" && input.format !== 3) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: `${input.datastorePath} is a v3 datastore. Set it up ` +
                "with `swamp datastore setup filesystem --path <dir> --format 3`" +
                " (a v3 datastore takes a repository with no records). Nothing " +
                "was changed.",
            },
          };
          return;
        }

        if (input.format === 3) {
          yield* setupV3Filesystem(ctx, deps, input, bound);
          return;
        }

        await deps.ensureDir(input.datastorePath);
        const health = await deps.verifyPath(input.datastorePath);
        if (!health.healthy) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: `Datastore path is not accessible: ${health.message}`,
            },
          };
          return;
        }

        // a missing filesystem datastore stops setup: migrating from .swamp/
        // instead would report success and leave the data behind
        const source = await resolveMigrationSource(ctx, deps, input, bound);
        if (!input.skipMigration && "error" in source) {
          yield { kind: "error", error: source.error };
          return;
        }
        // a namespace set before setup with no data yet: nothing moves and the
        // new datastore keeps the namespace
        const freshNamespace = "error" in source
          ? undefined
          : source.freshNamespace;
        const migrate = !input.skipMigration && !freshNamespace;
        // from a bucket, its plane is authoritative and must come down with it;
        // --skip-migration leaves it there, the way off an unreadable bucket
        let outgoingPlane: ReadonlyMap<string, Uint8Array> | undefined;
        let setAsidePlanes: readonly string[] = [];
        if (input.outgoingCachePath !== undefined && input.skipMigration) {
          yield await planeLeftOnBucket(deps, input.repoDir);
        }
        if (input.outgoingCachePath !== undefined && !input.skipMigration) {
          const outgoing = await outgoingControlPlane(
            deps,
            input.repoDir,
            input.outgoingCachePath,
            input.outgoingNamespace,
          );
          if ("refusal" in outgoing) {
            yield outgoing.refusal;
            return;
          }
          if (outgoing.warning) yield outgoing.warning;
          if (outgoing.source.size > 0 && freshNamespace) {
            yield {
              kind: "error",
              error: {
                code: "datastore_control_plane_not_carried",
                message:
                  `${outgoing.source.size} control-plane keys on the current datastore would be left behind: this setup copies nothing into a fresh namespace. Nothing was changed. ${LEAVE_PLANE_HINT}.`,
              },
            };
            return;
          }
          // even an empty plane is authoritative: the stale local one is set aside
          outgoingPlane = outgoing.source;
        }
        // Under --skip-migration an unreadable source is still the current
        // datastore: nothing is read from it, but a switch away from it must
        // still drop the catalog.
        const sourceDir = "error" in source
          ? source.currentPath
          : source.sourceDir;
        const fromOutgoingCache = !("error" in source) &&
          source.fromOutgoingCache;
        const ontoSource = await isSamePath(sourceDir, input.datastorePath);

        if (migrate && !ontoSource) {
          const nested = await migratedSubdirHolding(
            sourceDir,
            input.datastorePath,
            deps.getDatastoreDirectories({ type: "filesystem" }),
          );
          if (nested) {
            yield {
              kind: "error",
              error: {
                code: "validation_failed",
                message:
                  `Datastore path ${input.datastorePath} is inside ${nested}, ` +
                  `which setup moves from the current datastore. Choose a path ` +
                  `outside it.`,
              },
            };
            return;
          }
        }

        const repoId = freshNamespace
          ? (await deps.currentDatastore(input.repoDir)).repoId
          : undefined;
        if (freshNamespace) {
          const claimed = await readNamespaceManifest(
            input.datastorePath,
            freshNamespace,
          );
          if (claimed?.repoId && claimed.repoId !== repoId) {
            yield {
              kind: "error",
              error: {
                code: "validation_failed",
                message:
                  `Namespace "${freshNamespace}" is already registered ` +
                  `in ${input.datastorePath} by repo ${claimed.repoId}. ` +
                  `Nothing was changed.`,
              },
            };
            return;
          }
        }

        const dataRoot = freshNamespace
          ? join(input.datastorePath, freshNamespace)
          : input.datastorePath;
        const directories = deps.getDatastoreDirectories({
          type: "filesystem",
          directories: input.directories,
        });
        for (const subdir of directories) {
          await deps.ensureDir(`${dataRoot}/${subdir}`);
        }

        let filesCopied = 0;
        let bytesCopied = 0;
        let directoriesMigrated: string[] = [];
        const errors: string[] = [];
        let migrationSkips: readonly string[] = [];

        if (migrate) {
          yield { kind: "migrating" };

          // an outgoing cache's config dir is the real config tier; the repo's
          // own .swamp/config may hold instance-local state that must not move
          if (!fromOutgoingCache) {
            migrationSkips = inRepoConfigMigrationSkips(
              await sourceConfigRole(deps, input.repoDir, sourceDir),
            );
          }

          // setup onto the migration source itself has nothing to move: copying
          // would fail on every open file, and with no failures cleanup would
          // delete the datastore
          if (ontoSource) {
            ctx.logger
              .info`Datastore path ${input.datastorePath} is the current datastore; nothing to migrate`;
          } else {
            ctx.logger.debug`Migrating data to ${input.datastorePath}...`;
            const config = {
              type: "filesystem" as const,
              path: input.datastorePath,
            };
            // The catalog is a local index: never copied, rebuilt below.
            const copySkips = [...migrationSkips, ...CATALOG_FILES];
            const result = await deps.migrateData(
              sourceDir,
              input.datastorePath,
              config,
              copySkips,
            );
            filesCopied = result.filesCopied;
            bytesCopied = result.bytesCopied;
            directoriesMigrated = result.directoriesMigrated;
            for (const error of result.errors) errors.push(error);

            const verification = await deps.verifyMigration(
              sourceDir,
              input.datastorePath,
              config,
              copySkips,
            );
            if (!verification.valid) {
              errors.push(
                `Migration verification: ${verification.destCount} of ${verification.sourceCount} source files arrived at the destination`,
              );
            }
          }
        }

        if (carryLocalPlane && !fromOutgoingCache) {
          const local = await gatherControlPlane([swampPath(input.repoDir)]);
          if (local.source.size > 0) outgoingPlane = local.source;
        }

        if (errors.length === 0 && outgoingPlane !== undefined) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          const datastoreDir = freshNamespace
            ? join(input.datastorePath, freshNamespace)
            : input.datastorePath;
          try {
            const written = await writeControlPlaneToFilesystem(
              outgoingPlane,
              swampPath(input.repoDir),
              datastoreDir,
              stamp,
            );
            setAsidePlanes = written.setAside;
          } catch (error) {
            errors.push(
              `The current datastore's control plane was not brought down (${
                error instanceof Error ? error.message : String(error)
              }); the repository stays on it.`,
            );
          }
        }

        // persists before source cleanup, so a crash leaves orphaned source data
        // (harmless) rather than a repo still pointing at the old datastore with
        // its cache cleaned up
        if (errors.length === 0) {
          const collapsedPath = deps.collapseEnvVars(input.datastorePath);
          await deps.updateRepoConfig(input.repoDir, {
            type: "filesystem",
            path: collapsedPath,
            directories: input.directories ?? undefined,
            ...(freshNamespace ? { namespace: bound?.written } : {}),
          });
          // back on a filesystem datastore, serve writes its plane here again
          await clearControlPlaneMoved(swampPath(input.repoDir));
          if (freshNamespace && repoId) {
            await writeNamespaceManifest(
              input.datastorePath,
              freshNamespace,
              repoId,
            );
          }
          if (setAsidePlanes.length > 0) {
            yield {
              kind: "warning",
              data: {
                code: "control_plane_set_aside",
                message: `${
                  carryLocalPlane
                    ? "The local control plane was carried to the new datastore; its old copy"
                    : "The bucket's control plane replaced the local one, which"
                } was set aside at ${
                  setAsidePlanes.join(" and ")
                }; nothing in it was merged or deleted.`,
                paths: [...setAsidePlanes],
              },
            };
          }
        }

        // an external filesystem datastore is copied, never cleaned up: other
        // repositories may share it
        if (
          migrate && errors.length === 0 &&
          directoriesMigrated.length > 0
        ) {
          if (input.outgoingDatastorePath) {
            ctx.logger
              .info`Left the previous datastore's data in place at ${sourceDir}`;
          } else {
            await deps.cleanupSourceDirs(
              sourceDir,
              directoriesMigrated,
              migrationSkips,
            );
          }
        }

        // the catalog indexes the old datastore; drop it so the next command
        // rebuilds from the new one, since a kept catalog misses what the new
        // datastore already held
        if (errors.length === 0 && !ontoSource) {
          await deps.invalidateCatalog(input.repoDir);
        }

        if (errors.length === 0) {
          const warning = await emptyConfigTierWarning(
            ctx,
            deps,
            input.repoDir,
          );
          if (warning) yield warning;
        }

        yield {
          kind: "completed",
          data: {
            type: "filesystem",
            path: input.datastorePath,
            filesCopied,
            filesPulled: 0,
            bytesCopied,
            directoriesMigrated,
            errors,
            ...(errors.length > 0
              ? {
                retryHint:
                  "Re-run the same command to retry. Local data is preserved and the retry is safe.",
              }
              : {}),
            ...(directoriesMigrated.length > 0
              ? {
                sourcePath: sourceDir,
                destinationPath: input.datastorePath,
                ...(input.outgoingDatastorePath ? { sourceKept: true } : {}),
              }
              : {}),
          },
        };
      })(),
    );
  } finally {
    await held.release?.();
  }
}

const HAS_DATA_V2_DEFAULT =
  "This repository has data, so the datastore is set up as format 2 and " +
  "its data is moved there. To move it to v3 later, run `swamp datastore " +
  "migrate-v3`.";

const PLANE_V2_DEFAULT =
  "The current datastore holds control-plane records (server tokens, " +
  "approvals, schedules or waits), so the datastore is set up as format 2 " +
  "and they are carried there. To move it to v3 later, run `swamp datastore " +
  "migrate-v3`.";

/**
 * only format 2 carries an outside datastore's plane; a plane that cannot be
 * read counts as held, and the v2 path then refuses with its reason
 */
async function outgoingPlaneHeld(
  deps: DatastoreSetupDeps,
  input: {
    readonly repoDir: string;
    readonly skipMigration: boolean;
    readonly outgoingCachePath?: string;
    readonly outgoingNamespace?: string;
    readonly outgoingDatastorePath?: string;
    readonly ownHeartbeatId?: string;
  },
): Promise<boolean> {
  if (input.skipMigration) return false;
  if (input.outgoingCachePath !== undefined) {
    const outgoing = await outgoingControlPlane(
      deps,
      input.repoDir,
      input.outgoingCachePath,
      input.outgoingNamespace,
      input.ownHeartbeatId,
    );
    return "refusal" in outgoing || outgoing.source.size > 0;
  }
  if (
    input.outgoingDatastorePath &&
    await controlPlaneMovedTo(swampPath(input.repoDir)) === undefined
  ) {
    return (await sourceControlKeys(input.outgoingDatastorePath)).carried
      .length > 0;
  }
  return false;
}

interface DefaultFormat {
  readonly format: 2 | 3;
  readonly warning?: string;
}

async function anyHoldRecords(
  deps: DatastoreSetupDeps,
  dirs: readonly string[],
): Promise<boolean> {
  const subdirs = deps.getDatastoreDirectories({ type: "filesystem" })
    .filter((subdir) =>
      !(REPO_LOCAL_STREAM_SUBDIRS as readonly string[]).includes(subdir)
    );
  for (const dir of dirs) {
    if (
      await deps.hasDatastoreRecords(
        dir,
        subdirs,
        CATALOG_FILES,
        isCheckoutLocalKey,
      )
    ) return true;
  }
  return false;
}

/**
 * a target that is already v3 stays v3; a target that is not new and empty, a
 * reserved namespace or a repository with records is v2
 */
async function defaultFilesystemFormat(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  input: DatastoreSetupFilesystemInput,
  targetIsV3: boolean,
  bound: BoundNamespace | undefined,
): Promise<DefaultFormat> {
  if (targetIsV3) return { format: 3 };
  if ((await deps.inspectV3Target(input.datastorePath)).kind === "refused") {
    return { format: 2 };
  }
  const namespace = bound?.name;
  // v3 refuses a namespace it would write over a directory swamp keeps
  if (namespace && isReservedNamespaceName(namespace)) return { format: 2 };
  const source = await resolveMigrationSource(ctx, deps, input, bound);
  // a current datastore that cannot be read may hold records
  if (!input.skipMigration && "error" in source) {
    return { format: 2, warning: HAS_DATA_V2_DEFAULT };
  }
  if (await outgoingPlaneHeld(deps, input)) {
    return { format: 2, warning: PLANE_V2_DEFAULT };
  }
  const dirs = [
    swampPath(input.repoDir),
    ...(namespace ? [swampPath(input.repoDir, namespace)] : []),
    ...(!input.skipMigration && !("error" in source) ? [source.sourceDir] : []),
  ];
  return await anyHoldRecords(deps, dirs)
    ? { format: 2, warning: HAS_DATA_V2_DEFAULT }
    : { format: 3 };
}

/**
 * a type that cannot host v3, a prefix in use or a reserved namespace is v2; an
 * extension too old or unpinned for v3, or a repository with records, is v2
 * with a warning saying why
 */
async function defaultExtensionFormat(
  deps: DatastoreSetupDeps,
  input: DatastoreSetupExtensionInput,
  provider: DatastoreProvider,
): Promise<DefaultFormat> {
  // v3 refuses a namespace it would write over a directory swamp keeps
  if (input.namespace && isReservedNamespaceName(input.namespace)) {
    return { format: 2 };
  }
  try {
    deps.assertV3BucketHost(provider, input.type);
  } catch {
    return { format: 2 };
  }
  try {
    await deps.assertV3ExtensionVersion(input.type, input.repoDir);
  } catch (error) {
    return {
      format: 2,
      warning: `${
        error instanceof Error ? error.message : String(error)
      } The datastore is set up as format 2.`,
    };
  }
  const target = await deps.inspectV3BucketTarget(
    provider,
    input.type,
    input.repoDir,
    input.namespace,
  );
  if (target.kind === "refused") return { format: 2 };
  if (await outgoingPlaneHeld(deps, input)) {
    return { format: 2, warning: PLANE_V2_DEFAULT };
  }
  const dirs = [
    swampPath(input.repoDir),
    ...(input.namespace ? [swampPath(input.repoDir, input.namespace)] : []),
    ...(!input.skipMigration && input.outgoingDatastorePath
      ? [input.outgoingDatastorePath]
      : []),
    ...(!input.skipMigration && input.outgoingCachePath
      ? [await outgoingRecordRoot(deps, input, input.outgoingCachePath)]
      : []),
  ];
  return await anyHoldRecords(deps, dirs)
    ? { format: 2, warning: HAS_DATA_V2_DEFAULT }
    : { format: 3 };
}

/**
 * a new, empty v3 datastore with nothing migrated; setup refuses while the
 * current datastore holds records, since their files would sit in the checkout
 * with no commit behind them
 */
async function* setupV3Filesystem(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  input: DatastoreSetupFilesystemInput,
  bound: BoundNamespace | undefined,
): AsyncIterable<DatastoreSetupEvent> {
  const refuse = (message: string): DatastoreSetupEvent => ({
    kind: "error",
    error: { code: "validation_failed", message },
  });

  // a v3 checkout materialises its namespace at .swamp/{namespace}/, so one
  // named after a directory swamp keeps there would be written over it; the
  // repo is not on v3 yet, so the v2 steps to move off the name still apply
  const namespace = bound?.name;
  if (namespace && isReservedNamespaceName(namespace)) {
    yield refuse(layoutCollisionMessage(namespace));
    return;
  }
  // a materialised subdirectory linking out of .swamp would fail every catch-up
  // of the new datastore
  try {
    await deps.assertV3CacheContained(
      input.repoDir,
      namespace ?? "",
      input.directories ?? undefined,
    );
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    yield refuse(error.message);
    return;
  }

  const target = await deps.inspectV3Target(input.datastorePath);
  if (target.kind === "refused") {
    yield refuse(
      `A v3 datastore needs a new, empty directory: ${target.reason}. ` +
        "Migrating an existing datastore to v3 is not supported yet.",
    );
    return;
  }

  // records the repo uses now would be left behind with no commit naming them;
  // .swamp is where v3 materialises records, so it must hold none even under
  // --skip-migration
  const source = await resolveMigrationSource(ctx, deps, input, bound);
  // a current datastore that cannot be read may hold records: refuse, as v2
  // setup does, rather than leave them behind
  if (!input.skipMigration && "error" in source) {
    yield { kind: "error", error: source.error };
    return;
  }
  const sourceDir = "error" in source ? source.currentPath : source.sourceDir;
  const repoSwampDir = swampPath(input.repoDir);
  const subdirs = deps.getDatastoreDirectories({ type: "filesystem" })
    .filter((subdir) =>
      !(REPO_LOCAL_STREAM_SUBDIRS as readonly string[]).includes(subdir)
    );
  // the checkout's own .swamp is always checked, even under --skip-migration,
  // since a record left there would be materialised with no commit behind it;
  // the current datastore is checked unless migration is skipped
  const dirs = [
    repoSwampDir,
    ...(namespace ? [swampPath(input.repoDir, namespace)] : []),
  ];
  if (
    !input.skipMigration && !("error" in source) &&
    !await isSamePath(sourceDir, repoSwampDir)
  ) {
    dirs.push(sourceDir);
  }
  for (const dir of dirs) {
    // the files a v3 checkout keeps as its own are no records, as on its first
    // open
    if (
      await deps.hasDatastoreRecords(
        dir,
        subdirs,
        CATALOG_FILES,
        isCheckoutLocalKey,
      )
    ) {
      yield refuse(
        `${dir} holds records. A v3 datastore starts empty, and migrating ` +
          "existing records to v3 is not supported yet. Set up v3 in a " +
          "repository with no data.",
      );
      return;
    }
  }

  await deps.createV3Datastore(input.datastorePath);
  const collapsedPath = deps.collapseEnvVars(input.datastorePath);
  await deps.updateRepoConfig(input.repoDir, {
    type: "filesystem",
    path: collapsedPath,
    directories: input.directories ?? undefined,
    // a namespace set before setup is the datastore's namespace: setup owns the
    // key, so leaving it out would drop it
    ...(bound ? { namespace: bound.written } : {}),
    format: 3,
  });
  // The v2 catalog indexes the old datastore; the v3 one is the read model's.
  await deps.invalidateCatalog(input.repoDir);

  yield {
    kind: "completed",
    data: {
      type: "filesystem",
      path: input.datastorePath,
      format: 3,
      filesCopied: 0,
      filesPulled: 0,
      bytesCopied: 0,
      directoriesMigrated: [],
      errors: [],
    },
  };
}

/**
 * refuses, writing nothing, a datastore that cannot host v3, a non-empty bucket
 * prefix, or a repository holding records; nothing is migrated, pushed or
 * pulled, and no v2 manifest is registered
 */
async function* setupV3Extension(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  input: DatastoreSetupExtensionInput,
  provider: DatastoreProvider,
  writtenNamespace: string | undefined,
): AsyncIterable<DatastoreSetupEvent> {
  const refuse = (message: string): DatastoreSetupEvent => ({
    kind: "error",
    error: { code: "validation_failed", message },
  });

  try {
    deps.assertV3BucketHost(provider, input.type);
    await deps.assertV3ExtensionVersion(input.type, input.repoDir);
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    yield {
      kind: "error",
      error: {
        code: err.code ?? "validation_failed",
        message: err.message,
        cause: err,
      },
    };
    return;
  }

  // as on a v3 filesystem setup: a materialised subdirectory linking out of
  // .swamp would fail every open of the new datastore
  try {
    await deps.assertV3CacheContained(
      input.repoDir,
      input.namespace ?? "",
      undefined,
    );
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    yield refuse(err.message);
    return;
  }

  const target = await deps.inspectV3BucketTarget(
    provider,
    input.type,
    input.repoDir,
    input.namespace,
  );
  if (target.kind === "refused") {
    yield refuse(
      `A v3 datastore needs a new, empty bucket prefix, but ${target.reason}. ` +
        "Migrating an existing datastore to v3 is not supported yet. " +
        "Nothing was changed.",
    );
    return;
  }

  // as on a v3 filesystem setup: .swamp is where the v3 datastore materialises
  // records, so it is always checked
  const subdirs = deps.getDatastoreDirectories({ type: "filesystem" })
    .filter((subdir) =>
      !(REPO_LOCAL_STREAM_SUBDIRS as readonly string[]).includes(subdir)
    );
  const dirs = [
    swampPath(input.repoDir),
    ...(input.namespace ? [swampPath(input.repoDir, input.namespace)] : []),
    ...(!input.skipMigration && input.outgoingDatastorePath
      ? [input.outgoingDatastorePath]
      : []),
    ...(!input.skipMigration && input.outgoingCachePath
      ? [await outgoingRecordRoot(deps, input, input.outgoingCachePath)]
      : []),
  ];
  for (const dir of dirs) {
    // the files a v3 checkout keeps as its own are no records, as on its first
    // open
    if (
      await deps.hasDatastoreRecords(
        dir,
        subdirs,
        CATALOG_FILES,
        isCheckoutLocalKey,
      )
    ) {
      yield refuse(
        `${dir} holds records. A v3 datastore starts empty, and migrating ` +
          "existing records to v3 is not supported yet. Set up v3 in a " +
          "repository with no data.",
      );
      return;
    }
  }

  // serve's v3 import moves the repo's own .swamp/_control at its first boot;
  // an outside datastore's plane it never reads would be left behind
  for (
    const dir of !input.skipMigration && input.outgoingDatastorePath
      ? [input.outgoingDatastorePath]
      : []
  ) {
    const keys = await controlPlaneMovedTo(swampPath(input.repoDir)) !==
        undefined
      ? []
      : (await sourceControlKeys(dir)).carried;
    if (keys.length > 0) {
      yield refuse(
        `${join(dir, "_control")} holds ${keys.length} control-plane keys (${
          keys.slice(0, 10).join(", ")
        }${keys.length > 10 ? ", …" : ""}), which a new v3 datastore would ` +
          "leave behind. Move them with swamp datastore migrate-v3, or remove " +
          `${
            join(dir, "_control")
          } deliberately and re-create its tokens and ` +
          "approvals after setup.",
      );
      return;
    }
  }

  if (target.kind === "resumable") {
    ctx.logger
      .info`Resuming the v3 setup of this ${input.type} datastore: it holds only its format marker`;
  }
  try {
    await deps.createV3BucketDatastore(provider, input.type);
  } catch (err) {
    yield formatRefusal(err);
    return;
  }
  await deps.updateRepoConfig(input.repoDir, {
    type: input.type,
    config: input.config,
    // a namespace set before setup is the datastore's namespace: setup owns the
    // key, so leaving it out would drop it
    ...(input.namespace ? { namespace: writtenNamespace } : {}),
    format: 3,
  });
  // The v2 catalog indexes the old datastore; the v3 one is the read model's.
  await deps.invalidateCatalog(input.repoDir);

  yield* localVaultWarnings(ctx, deps, input.repoDir);

  yield {
    kind: "completed",
    data: {
      type: input.type,
      format: 3,
      filesCopied: 0,
      filesPulled: 0,
      bytesCopied: 0,
      directoriesMigrated: [],
      errors: [],
      ...(input.namespace ? { namespace: input.namespace } : {}),
    },
  };
}

export interface DatastoreSetupExtensionInput {
  type: string;
  config: Record<string, unknown>;
  repoDir: string;
  repoId?: string;
  skipMigration: boolean;
  hydrationStrategy?: "full" | "lazy";
  /** as written, expressions included; .swamp.yaml keeps this text */
  namespace?: string;
  /**
   * true when namespace is the one the repo's config already holds, not one
   * this setup claims; only changes the error for a reserved name
   */
  namespaceAlreadyBound?: boolean;
  syncTimeoutMsOverride?: number;
  outgoingDatastorePath?: string;
  /** the serve asking, whose own fresh heartbeat does not refuse the move */
  ownHeartbeatId?: string;
  /**
   * the current extension datastore's local cache: a v2 setup moves its records,
   * a v3 setup refuses when it holds any
   */
  outgoingCachePath?: string;
  /** resolved; .swamp.yaml's namespace, resolved here, when unset */
  outgoingNamespace?: string;
  /**
   * format 3 needs a provider that can host it, a new and empty bucket prefix
   * and a repository with no records
   */
  format?: 2 | 3;
  /** with no format, v3 when it can be used here, else v2 */
  defaultV3?: boolean;
}

export async function* datastoreSetupExtension(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  input: DatastoreSetupExtensionInput,
): AsyncIterable<DatastoreSetupEvent> {
  // the empty v3 datastore setup moves off stays locked until it has switched
  const held: { release?: () => Promise<void> } = {};
  const staging: { cache?: StagedCache } = {};
  // moving off an empty v3: its .swamp/_control is carried, never dropped
  let carryLocalPlane = false;
  try {
    yield* withGeneratorSpan(
      "swamp.datastore.setup",
      { "datastore.type": input.type },
      (async function* () {
        yield { kind: "validating" };

        try {
          await deps.requireUpgradedRepo(input.repoDir);
        } catch (err) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: err instanceof Error ? err.message : String(err),
            },
          };
          return;
        }

        const writtenNamespace = input.namespace;
        try {
          if (writtenNamespace) {
            input = {
              ...input,
              namespace: await resolveNamespace(
                deps.resolveConfigExpressions,
                input.repoDir,
                writtenNamespace,
              ),
            };
          }
          if (
            !input.skipMigration && input.outgoingNamespace === undefined &&
            (input.outgoingCachePath !== undefined ||
              input.outgoingDatastorePath !== undefined)
          ) {
            input = {
              ...input,
              outgoingNamespace: (await boundNamespace(deps, input.repoDir))
                ?.name,
            };
          }
        } catch (err) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: err instanceof Error ? err.message : String(err),
            },
          };
          return;
        }

        if ((await deps.currentDatastore(input.repoDir)).engine === "v3") {
          held.release = await deps.holdEmptyV3(input.repoDir);
          if (!held.release) {
            yield MOVE_OFF_V3_REFUSAL;
            return;
          }
          // nothing to migrate, but .swamp/_control still moves with the repo
          input = { ...input, skipMigration: true };
          carryLocalPlane = true;
        }

        await datastoreTypeRegistry.ensureTypeLoaded(input.type);
        const typeInfo = datastoreTypeRegistry.get(input.type);
        if (!typeInfo?.createProvider) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message:
                `Datastore type "${input.type}" is not registered or has no provider. ` +
                `Install it with: swamp extension pull ${input.type}`,
            },
          };
          return;
        }

        let config: Record<string, unknown>;
        try {
          config = await deps.resolveConfigExpressions(
            input.repoDir,
            input.config,
          );
        } catch (err) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: err instanceof Error ? err.message : String(err),
            },
          };
          return;
        }

        let parsedConfig: unknown = config;
        if (typeInfo.configSchema) {
          const result = typeInfo.configSchema.safeParse(config);
          parsedConfig = result.data;
          if (!result.success) {
            yield {
              kind: "error",
              error: {
                code: "validation_failed",
                message:
                  `Invalid config for "${input.type}": ${result.error.message}`,
              },
            };
            return;
          }
        }

        // read after parsing, so a schema that coerces the value is honoured
        const carryConcurrency = controlPlaneCarryConcurrency(
          typeof parsedConfig === "object" && parsedConfig !== null
            ? parsedConfig as Record<string, unknown>
            : config,
        );
        const provider = typeInfo.createProvider(config);
        const providerCachePath = provider.resolveCachePath?.(input.repoDir);
        const location = cacheLocationOf(input.type, config, typeInfo);
        let cachePath = providerCachePath ??
          (await deps.pickCacheDirectory(input.repoId, location)).path;

        let targetEngine: DatastoreEngine | void;
        try {
          targetEngine = await deps.assertDatastoreFormat(input.repoDir, {
            type: input.type,
            config,
            datastorePath: provider.resolveDatastorePath(input.repoDir),
            cachePath,
            ...(input.namespace ? { namespace: input.namespace } : {}),
            // not persisted yet: its marker says what it is
            override: true,
          }, provider);
        } catch (err) {
          yield formatRefusal(err);
          return;
        }
        // a bucket that is already v3 takes no v2 setup: v2's sync would write v2
        // files beside it; with no format it is set up as v3
        const bucketIsV3 = targetEngine === "v3";
        if (bucketIsV3 && input.format === undefined && input.defaultV3) {
          input = { ...input, format: 3 };
        }
        if (bucketIsV3 && input.format !== 3) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: `This ${input.type} datastore is a v3 datastore. Set ` +
                "it up with `swamp datastore setup extension " +
                `${input.type} --config '...' --format 3\` (a v3 datastore ` +
                "takes a repository with no records). Nothing was changed.",
            },
          };
          return;
        }

        const verifier = provider.createVerifier();
        const health = await verifier.verify();
        if (!health.healthy) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: `Datastore is not accessible: ${health.message}`,
            },
          };
          return;
        }

        // warns about existing data at the remote prefix when no namespace is
        // set, so foreign data is not silently absorbed
        if (provider.listNamespaces) {
          const datastorePath = provider.resolveDatastorePath(input.repoDir);
          try {
            const remoteNamespaces = await provider.listNamespaces(
              datastorePath,
            );
            if (remoteNamespaces.length > 0 && !input.namespace) {
              yield {
                kind: "warning",
                data: {
                  code: "existing_namespaces",
                  message:
                    `This datastore contains existing namespaces: ${
                      remoteNamespaces.join(", ")
                    }. ` +
                    `Re-run setup with --namespace <name> to scope this connection ` +
                    `and avoid absorbing foreign data from other projects.`,
                  existingNamespaces: remoteNamespaces,
                },
              };
            }
          } catch (error) {
            ctx.logger
              .debug`Failed to list remote namespaces (non-fatal): ${
              error instanceof Error ? error.message : String(error)
            }`;
          }
        }

        const errors: string[] = [];
        let filesCopied = 0;
        let filesPulled = 0;
        let onlyTimeouts = true;

        const timeoutMs = setupSyncTimeoutMs(input.syncTimeoutMsOverride);
        const ns = input.namespace;

        // a v2 binding to a name reserved later still works unless it is a layout
        // directory; v3 refuses every reserved name
        if (
          ns && input.namespaceAlreadyBound &&
          (namespaceCollidesWithLayout(ns, []) ||
            (input.format === 3 && isReservedNamespaceName(ns)))
        ) {
          yield {
            kind: "error",
            error: {
              code: "validation_failed",
              message: layoutCollisionMessage(ns),
            },
          };
          return;
        }

        if (ns) {
          try {
            if (input.namespaceAlreadyBound) restoreNamespace(ns);
            else createNamespace(ns);
          } catch (error) {
            yield {
              kind: "error",
              error: {
                code: "validation_failed",
                message: `Invalid namespace: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              },
            };
            return;
          }
        }

        const unresolved = await unresolvedBucketRefusal(deps, input);
        if (unresolved) {
          yield unresolved;
          return;
        }
        // records leaving the default directory make way for the new cache there,
        // so a cache kept on another disk stays on it
        const reusesDefault = providerCachePath === undefined &&
          input.outgoingCachePath !== undefined && !input.skipMigration &&
          await isSamePath(
            input.outgoingCachePath,
            defaultCacheDirectory(input.repoId),
          );
        if (reusesDefault) cachePath = defaultCacheDirectory(input.repoId);
        // set only when the records move off a bucket to another datastore
        let outgoingRoot: string | undefined;
        if (input.outgoingCachePath !== undefined && !input.skipMigration) {
          let current: DatastoreTarget;
          try {
            current = await deps.outgoingDatastoreTarget(input.repoDir);
          } catch (error) {
            yield recordsLeftBehind(
              `The current datastore could not be opened (${
                error instanceof Error ? error.message : String(error)
              })`,
            );
            return;
          }
          const sameTarget = isSameDatastoreTarget({
            ...current,
            namespace: input.outgoingNamespace ??
              (await deps.currentDatastore(input.repoDir)).namespace,
          }, {
            type: input.type,
            datastorePath: provider.resolveDatastorePath(input.repoDir),
            config,
            namespace: ns,
          });
          if (!sameTarget) {
            // before the pull, which would refill a cache this restores
            if (
              providerCachePath === undefined ||
              await isSamePath(input.outgoingCachePath, cachePath)
            ) {
              staging.cache = await deps.stageCache(cachePath);
              if (staging.cache.strandedPath) {
                yield previousCacheKept(staging.cache.strandedPath);
              }
            }
            yield { kind: "hydrating" };
            const hydrated = await hydrateOutgoingBucket(
              deps,
              input,
              input.outgoingCachePath,
              timeoutMs,
            );
            if ("refusal" in hydrated) {
              yield hydrated.refusal;
              return;
            }
            if (hydrated.warning) yield hydrated.warning;
            outgoingRoot = hydrated.root;
          }
        }

        if (input.format === undefined && input.defaultV3) {
          const chosen = await defaultExtensionFormat(deps, input, provider);
          if (chosen.warning) {
            yield {
              kind: "warning",
              data: { code: "format_2_default", message: chosen.warning },
            };
          }
          if (chosen.format === 3) {
            yield* setupV3Extension(
              ctx,
              deps,
              { ...input, format: 3 },
              provider,
              writtenNamespace,
            );
            return;
          }
        }
        if (input.format === 3) {
          yield* setupV3Extension(
            ctx,
            deps,
            input,
            provider,
            writtenNamespace,
          );
          return;
        }

        // not before here: a setup that refused or chose format 3 claims nothing
        if (providerCachePath === undefined && !reusesDefault) {
          const claimed = await deps.claimCacheDirectory(
            input.repoId,
            location,
          );
          if (claimed.path !== cachePath) {
            cachePath = claimed.path;
            if (staging.cache) {
              await staging.cache.discard();
              staging.cache = await deps.stageCache(cachePath);
            }
          }
        }
        const syncCachePath = staging.cache?.path ?? cachePath;
        const syncService = provider.createSyncService?.(
          input.repoDir,
          syncCachePath,
        );
        if (outgoingRoot !== undefined && !syncService) {
          yield recordsLeftBehind(
            `${input.type} offers no sync service to upload the current datastore with`,
          );
          return;
        }

        let migrationResult:
          | {
            filesCopied: number;
            bytesCopied: number;
            directoriesMigrated: string[];
          }
          | undefined;
        let migrationSkips: readonly string[] = [];
        let cleanupKeeps: readonly string[] = [];
        let controlCarried = false;
        let keptConfigPaths: string[] = [];
        // Config files left out of the copy because the cache already holds
        // them. A cache left by an earlier failed setup can hold every one,
        // so a copy of nothing still needs its push and cleanup.
        let skippedConfigFiles = 0;
        const sourceDir = input.outgoingDatastorePath ?? outgoingRoot ??
          swampPath(input.repoDir);
        // a namespace set before setup with no data yet has nothing to copy into
        // the cache; pull and namespace registration still run
        let freshNamespace = false;
        if (input.outgoingDatastorePath && !input.skipMigration) {
          const fresh = await freshNamespaceStart(
            deps,
            input.repoDir,
            input.outgoingDatastorePath,
            input.outgoingNamespace,
          );
          if (fresh && "error" in fresh) {
            yield { kind: "error", error: fresh.error };
            return;
          }
          freshNamespace = fresh !== undefined;
          const error = fresh
            ? undefined
            : await inaccessibleSourceError(input.outgoingDatastorePath);
          if (error) {
            yield { kind: "error", error };
            return;
          }
        }

        // a serve's plane: the repo's .swamp, and the datastore path for waits
        // and retention
        const controlTarget = controlPlaneTargetOf(
          input.type,
          input.namespace,
          input.config,
        );
        // from a bucket, its own plane is the source; from a filesystem datastore,
        // the local plane, unless it already moved and is stale
        let control:
          | {
            source: ReadonlyMap<string, Uint8Array>;
            leftBehind: readonly string[];
            conflicts: readonly string[];
          }
          | undefined;
        if (input.outgoingCachePath !== undefined) {
          if (!input.skipMigration) {
            const outgoing = await outgoingControlPlane(
              deps,
              input.repoDir,
              input.outgoingCachePath,
              input.outgoingNamespace,
              input.ownHeartbeatId,
              outgoingRoot !== undefined,
            );
            if ("refusal" in outgoing) {
              yield outgoing.refusal;
              return;
            }
            if (outgoing.warning) yield outgoing.warning;
            control = { ...outgoing, conflicts: [] };
          } else {
            yield await planeLeftOnBucket(deps, input.repoDir);
          }
        } else if (
          await controlPlaneMovedTo(swampPath(input.repoDir)) === undefined
        ) {
          const ownControl = join(swampPath(input.repoDir), "_control");
          if (sourceDir === swampPath(input.repoDir)) {
            ctx.logger.info`Reading the control plane in ${ownControl}`;
          } else {
            ctx.logger.info`Reading the control plane in ${ownControl} and ${
              join(sourceDir, "_control")
            }`;
          }
          control = await gatherControlPlane([
            swampPath(input.repoDir),
            sourceDir,
          ]);
        }
        if (control !== undefined && control.conflicts.length > 0) {
          yield {
            kind: "error",
            error: {
              code: "datastore_control_plane_conflict",
              message: `${
                swampPath(input.repoDir)
              }/_control and ${sourceDir}/_control hold ${control.conflicts.length} control-plane keys with different content (${
                control.conflicts.join(", ")
              }). Keep one copy of each, then run setup again. Nothing was changed.`,
            },
          };
          return;
        }
        if (control !== undefined && control.source.size > 0) {
          if (
            (input.skipMigration && !carryLocalPlane) || freshNamespace ||
            !syncService?.controlPlaneStore
          ) {
            yield {
              kind: "error",
              error: {
                code: "datastore_control_plane_not_carried",
                message:
                  `${control.source.size} control-plane keys (tokens, approvals, waits and the rest) would be left behind: ${
                    input.skipMigration
                      ? "--skip-migration copies nothing"
                      : syncService && !syncService.controlPlaneStore
                      ? `${input.type} offers no control-plane store`
                      : "this setup has nothing to push them with"
                  }. Nothing was changed. ${
                    input.outgoingCachePath !== undefined
                      ? LEAVE_PLANE_HINT
                      : `${
                        input.skipMigration
                          ? "Run setup without --skip-migration to carry them, or remove"
                          : "Remove"
                      } ${
                        join(swampPath(input.repoDir), "_control")
                      } deliberately and re-create its tokens and approvals after setup`
                  }.`,
              },
            };
            return;
          }
          const pid = await liveServePid(input.repoDir);
          if (pid !== undefined) {
            yield {
              kind: "error",
              error: {
                code: "datastore_serve_running",
                message:
                  `swamp serve is running for this repository (pid ${pid}, from ${
                    swampPath(input.repoDir, "serve.pid")
                  }); stop it first, so nothing it writes after the copy is lost. Nothing was changed.`,
              },
            };
            return;
          }
        }

        // off an empty v3 nothing migrates, but its local plane is still carried
        const planeOnly = carryLocalPlane && (control?.source.size ?? 0) > 0;
        if (
          (!input.skipMigration || planeOnly) && !freshNamespace && syncService
        ) {
          yield { kind: "migrating" };

          // under managedConfig, instance-local state in .swamp/config (pulled
          // extension sources, the lockfile) must never reach the cache: the push
          // would upload it over the remote config tier
          const sourceRole = await sourceConfigRole(
            deps,
            input.repoDir,
            sourceDir,
          );
          // a bucket's cached config is the shared one, never instance-local
          const role = outgoingRoot !== undefined &&
              sourceRole === "instance_local"
            ? "tier"
            : sourceRole;
          migrationSkips = inRepoConfigMigrationSkips(role);
          cleanupKeeps = migrationSkips;

          const migrationDest = ns ? join(syncCachePath, ns) : syncCachePath;

          // An in-repo tier may be joining a remote holding the team's config
          // tier: pull it first so the push never overwrites it. Any failure
          // stops setup.
          if (role === "tier" && !planeOnly) {
            await deps.ensureDir(migrationDest);
            try {
              await runBoundedSync(
                input.type,
                "pull",
                timeoutMs,
                (signal) =>
                  syncService.pullChanged({
                    signal,
                    namespace: ns,
                    subdirs: ["config"],
                    ...(input.hydrationStrategy === "lazy"
                      ? { metadataOnly: true }
                      : {}),
                  }),
              );
            } catch (error) {
              onlyTimeouts = false;
              const { summary } = summarizeSyncError(
                "pull",
                input.type,
                error,
              );
              errors.push(summary);
            }
            if (errors.length === 0) {
              const merge = planConfigTierMerge(
                await deps.listConfigTierConflicts(
                  join(sourceDir, "config"),
                  join(migrationDest, "config"),
                ),
              );
              migrationSkips = [...migrationSkips, ...merge.copySkips];
              cleanupKeeps = [...cleanupKeeps, ...merge.cleanupKeeps];
              keptConfigPaths = merge.keptPaths;
              skippedConfigFiles = merge.copySkips.length;
            }
          }

          if (errors.length === 0) {
            const config = { type: "filesystem" as const, path: migrationDest };
            // The catalog is a local index: never copied, rebuilt below.
            const result = planeOnly
              ? {
                filesCopied: 0,
                bytesCopied: 0,
                directoriesMigrated: [],
                errors: [],
              }
              : await deps.migrateData(
                sourceDir,
                migrationDest,
                config,
                [...migrationSkips, ...CATALOG_FILES],
              );
            for (const error of result.errors) errors.push(error);
            if (result.errors.length > 0) onlyTimeouts = false;
            filesCopied = result.filesCopied;
            migrationResult = result;

            const controlKeys = [...(control?.source.keys() ?? [])];
            let pushFailed = false;
            // always pass namespace so the extension scopes the push to
            // {namespace}/ on the remote
            // a source holding only _control still pushes, which binds the plane's namespace
            if (
              result.filesCopied > 0 || skippedConfigFiles > 0 ||
              controlKeys.length > 0
            ) {
              ctx.logger.debug`Pushing data to remote datastore...`;
              try {
                // the copy wrote into the cache behind the sync service; a clean
                // cache would otherwise take the push fast path and upload none
                // of it
                await syncService.markDirty();
                await runBoundedSync(
                  input.type,
                  "push",
                  timeoutMs,
                  (signal) =>
                    syncService.pushChanged({
                      signal,
                      namespace: ns,
                    }),
                );
                ctx.logger.debug`Push complete`;
              } catch (error) {
                pushFailed = true;
                if (!(error instanceof SyncTimeoutError)) onlyTimeouts = false;
                const { summary } = summarizeSyncError(
                  "push",
                  input.type,
                  error,
                );
                errors.push(summary);
              }
            }
            // the sync treats _control as its own and never uploads it, so it is
            // copied into the plane the push bound; left uncopied, nothing
            // switches, since no later sync would carry it
            if (controlKeys.length > 0) {
              const store = errors.length === 0
                ? syncService.controlPlaneStore?.()
                : undefined;
              const failed = (reason: string) => {
                onlyTimeouts = false;
                errors.push(
                  `The ${controlKeys.length} control-plane keys in ${
                    join(swampPath(input.repoDir), "_control")
                  } were not carried over: ${reason}`,
                );
              };
              if (errors.length > 0) {
                failed(
                  pushFailed
                    ? "the push did not finish"
                    : "setup stopped at an earlier step",
                );
              } else if (store === undefined) {
                failed(`${input.type} offers no control-plane store`);
              } else {
                try {
                  ctx.logger
                    .info`Carrying ${controlKeys.length} control-plane keys to the ${input.type} datastore, ${
                    Math.min(carryConcurrency, controlKeys.length)
                  } at a time`;
                  const carried = await copyControlPlaneToStore(
                    store,
                    control!.source,
                    input.outgoingCachePath === undefined
                      ? swampPath(input.repoDir)
                      : undefined,
                    {
                      concurrency: carryConcurrency,
                      onProgress: progressEvery(
                        CARRY_PROGRESS_STEP,
                        ({ stage, done, total }) =>
                          stage === "checking"
                            ? ctx.logger
                              .info`Checked ${done} of ${total} control-plane keys`
                            : ctx.logger
                              .info`Carried ${done} of the ${total} control-plane keys the datastore lacked`,
                      ),
                    },
                  );
                  ctx.logger
                    .info`Carried ${carried.copied} control-plane keys, ${carried.present} already there`;
                  controlCarried = true;
                } catch (error) {
                  failed(
                    error instanceof Error ? error.message : String(error),
                  );
                }
              }
            }
          }
        }

        // Hydration runs unconditionally with a sync service, independent of
        // skip-migration: a contributor joining a populated remote needs it.
        if (syncService && errors.length === 0) {
          // ensures the cache directory exists before pull: the skip-migration
          // path does not create it, and a sync service that does not ensureDir
          // would ENOENT on the first write
          await deps.ensureDir(syncCachePath);
          yield { kind: "hydrating" };
          ctx.logger.debug`Hydrating cache from remote datastore...`;
          try {
            // always pass namespace so the pull is scoped to {namespace}/;
            // without it the extension reads the root index and downloads all
            // data, foreign namespaces included
            const pulled = await runBoundedSync(
              input.type,
              "pull",
              timeoutMs,
              (signal) =>
                syncService.pullChanged({
                  signal,
                  namespace: ns,
                  ...(input.hydrationStrategy === "lazy"
                    ? { metadataOnly: true }
                    : {}),
                }),
            );
            filesPulled = typeof pulled === "number" ? pulled : 0;
            ctx.logger.debug`Hydration complete: ${filesPulled} file(s) pulled`;
          } catch (error) {
            if (!(error instanceof SyncTimeoutError)) onlyTimeouts = false;
            const { summary } = summarizeSyncError(
              "pull",
              input.type,
              error,
            );
            errors.push(summary);
          }
        }

        // clean up only after both push and pull succeed, so a pull failure keeps
        // .swamp/ intact for a retry; an external filesystem datastore is never
        // cleaned up since other repositories may share it
        if (
          migrationResult &&
          errors.length === 0 &&
          (migrationResult.filesCopied > 0 || skippedConfigFiles > 0) &&
          migrationResult.directoriesMigrated.length > 0
        ) {
          if (input.outgoingDatastorePath) {
            ctx.logger
              .info`Left the previous datastore's data in place at ${sourceDir}`;
          } else if (outgoingRoot === undefined) {
            await deps.cleanupSourceDirs(
              sourceDir,
              migrationResult.directoriesMigrated,
              cleanupKeeps,
            );
          }
        }

        if (errors.length === 0 && migrationResult !== undefined) {
          const leftBehind = control?.leftBehind ?? [];
          if (leftBehind.length > 0) {
            const groups = leftBehindGroups(leftBehind);
            yield {
              kind: "warning",
              data: {
                code: "control_plane_left_behind",
                message:
                  `${leftBehind.length} control-plane keys stay in ${
                    join(swampPath(input.repoDir), "_control")
                  } (${
                    groups.map((g) => `${g.prefix} ${g.count}`).join(", ")
                  }): records of the runs the old serve was running, which a ` +
                  "new serve would never clean up.",
                groups,
              },
            };
          }
        }
        const inPlace = input.outgoingCachePath !== undefined &&
          await isSamePath(input.outgoingCachePath, cachePath);
        // a cache made here when only the new config had arrived goes unused once
        // the default directory is this datastore's
        const earlierOwn = inPlace && staging.cache !== undefined &&
            providerCachePath === undefined
          ? await deps.pickCacheDirectory(input.repoId, location)
          : undefined;
        let swap: CacheSwap | undefined;
        let handOver: CacheHandOver | undefined;
        if (staging.cache && (errors.length === 0 || onlyTimeouts)) {
          try {
            handOver = providerCachePath === undefined
              ? await deps.handOverCacheDirectory(
                input.repoId,
                cachePath,
                location,
              )
              : undefined;
            swap = await staging.cache.swapIn();
            await handOver?.settle();
          } catch (error) {
            await swap?.rollback();
            swap = undefined;
            await handOver?.restore();
            onlyTimeouts = false;
            errors.push(
              `The new cache could not replace ${cachePath} (${
                error instanceof Error ? error.message : String(error)
              }); the repository stays on its current datastore.`,
            );
          }
        }

        // persist when data movement succeeded or only timeouts occurred: a
        // timeout means the datastore is configured but the transfer was slow;
        // hard failures still block. Setup owns the namespace key
        if (errors.length === 0 || onlyTimeouts) {
          const persistedConfig: Record<string, unknown> = {
            type: input.type,
            // the expressions, never what they resolved to: a vault secret must
            // not reach .swamp.yaml
            config: input.config,
          };
          if (input.hydrationStrategy) {
            persistedConfig.hydrationStrategy = input.hydrationStrategy;
          }
          if (ns) {
            persistedConfig.namespace = writtenNamespace;
          }
          try {
            await deps.updateRepoConfig(input.repoDir, persistedConfig);
          } catch (error) {
            try {
              await swap?.rollback();
              if (swap) await handOver?.restore();
            } catch (rollbackError) {
              const msg = rollbackError instanceof Error
                ? rollbackError.message
                : String(rollbackError);
              ctx.logger
                .warn`The previous cache could not be put back; the next setup keeps it and names it: ${msg}`;
            }
            throw error;
          }
          if (inPlace) {
            // the replaced cache holds the only local copy of kept config files
            const undeleted = keptConfigPaths.length > 0
              ? undefined
              : await swap?.commit();
            if (undeleted) yield previousCacheKept(undeleted);
            if (
              earlierOwn && earlierOwn.path !== cachePath &&
              earlierOwn.isNew !== true
            ) yield previousCacheKept(earlierOwn.path);
          } else if (input.outgoingCachePath !== undefined) {
            yield previousCacheKept(input.outgoingCachePath);
            // an earlier cache of this bucket may hold changes never pushed
            const earlier = staging.cache?.outgoingPath;
            if (swap && earlier !== undefined) {
              const kept = await holdsFiles(earlier)
                ? earlier
                : await swap.commit();
              if (kept) {
                yield previousCacheKept(kept);
              }
            }
          }
          await deps.invalidateCatalog(input.repoDir);
          if (controlCarried) {
            // the local plane is frozen from here: a later setup must not bring
            // back what the new serve has since deleted
            await markControlPlaneMoved(
              swampPath(input.repoDir),
              controlTarget,
            );
          }
        }

        // after .swamp.yaml is written: a consumer that stops at this event must
        // not leave the swapped cache on the old datastore
        if ((errors.length === 0 || swap) && keptConfigPaths.length > 0) {
          const localConfigPath = staging.cache && inPlace &&
              outgoingRoot !== undefined
            ? join(
              staging.cache.outgoingPath,
              relative(input.outgoingCachePath!, outgoingRoot),
              "config",
            )
            : join(sourceDir, "config");
          yield {
            kind: "warning",
            data: {
              code: "remote_config_tier_kept",
              message:
                `This datastore already has a config tier, so setup kept it ` +
                `and did not upload these local config files, which differ ` +
                `from it: ${keptConfigPaths.join(", ")}. The local copies ` +
                `are still in ${localConfigPath} for you to reconcile.`,
              keptPaths: keptConfigPaths,
              localConfigPath,
            },
          };
        }

        // Only after a complete transfer: a timeout-only commit may leave the
        // tier partly hydrated, which proves nothing about the remote.
        if (errors.length === 0) {
          const settled = staging.cache
            ? provider.createSyncService?.(input.repoDir, cachePath)
            : syncService;
          const hydrateFile = input.hydrationStrategy === "lazy"
            ? settled?.hydrateFile?.bind(settled)
            : undefined;
          const warning = await emptyConfigTierWarning(
            ctx,
            deps,
            input.repoDir,
            hydrateFile
              ? (tierPath) =>
                hydrateSentinel(
                  ctx,
                  (relPath) =>
                    runBoundedSync(
                      input.type,
                      "pull",
                      timeoutMs,
                      (signal) => hydrateFile(relPath, { signal }),
                    ),
                  cachePath,
                  tierPath,
                )
              : undefined,
          );
          if (warning) yield warning;
        }

        if ((errors.length === 0 || onlyTimeouts) && ns && input.repoId) {
          const datastorePath = provider.resolveDatastorePath(input.repoDir);
          if (provider.registerNamespace) {
            try {
              await provider.registerNamespace(datastorePath, ns, input.repoId);
              // materialise the manifest into the local cache so push's orphan
              // detection sees a local counterpart and does not delete the remote
              // copy
              await writeNamespaceManifest(cachePath, ns, input.repoId);
              ctx.logger.info`Registered namespace ${ns} in datastore`;
            } catch (error) {
              const msg = error instanceof Error
                ? error.message
                : String(error);
              ctx.logger
                .warn`Namespace registration failed: ${msg}`;
            }
          } else {
            ctx.logger
              .warn`Datastore backend does not support namespace registration — conflict detection is unavailable`;
          }
        }

        yield* localVaultWarnings(ctx, deps, input.repoDir);

        const migratedDirs = migrationResult?.directoriesMigrated ?? [];
        const migratedBytes = migrationResult?.bytesCopied ?? 0;

        yield {
          kind: "completed",
          data: {
            type: input.type,
            filesCopied,
            filesPulled,
            bytesCopied: migratedBytes,
            directoriesMigrated: migratedDirs,
            errors,
            ...(ns ? { namespace: ns } : {}),
            ...(errors.length > 0
              ? {
                retryHint:
                  "Re-run the same command to retry. Local data is preserved and the retry is safe.",
              }
              : {}),
            // a swapped cache has the path it had, so nothing was relocated
            ...(migratedDirs.length > 0 && !(staging.cache && inPlace)
              ? {
                sourcePath: sourceDir,
                destinationPath: cachePath,
                ...(input.outgoingDatastorePath || outgoingRoot !== undefined
                  ? { sourceKept: true }
                  : {}),
              }
              : {}),
          },
        };
      })(),
    );
  } finally {
    await held.release?.();
    // the next setup removes a staged copy this cannot
    await staging.cache?.discard().catch(() => {});
  }
}

function previousCacheKept(path: string): DatastoreSetupEvent {
  return {
    kind: "warning",
    data: {
      code: "previous_cache_kept",
      message: `An earlier local cache is still at ${path}. ` +
        `Setup does not use it; delete it once nothing in it is needed.`,
      path,
    },
  };
}

/**
 * symlinks resolve through Deno.realPath (macOS /tmp is /private/tmp); a path
 * that cannot be resolved is compared as given
 */
async function isSamePath(a: string, b: string): Promise<boolean> {
  return await realOrResolved(a) === await realOrResolved(b);
}

async function realOrResolved(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch {
    return resolve(path);
  }
}

async function inaccessibleSourceError(
  path: string,
): Promise<SwampError | undefined> {
  let reason: string | undefined;
  try {
    if (!(await Deno.stat(path)).isDirectory) reason = "not a directory";
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  // setup creates every datastore subdir on its first move, so a root holding
  // none is not a datastore: typically an unmounted mount point whose empty
  // directory would migrate as zero files
  if (!reason && !(await holdsDatastoreSubdir(path))) {
    reason = "it holds no datastore data; if it is a mount point, mount it";
  }
  if (!reason) return undefined;
  return {
    code: "validation_failed",
    message:
      `The current datastore at ${path} is not accessible (${reason}), ` +
      `so its data cannot be moved. Make it available and re-run, or ` +
      `switch without moving any data with 'swamp datastore setup ` +
      `filesystem' or 'swamp datastore setup extension' and ` +
      `--skip-migration.`,
  };
}

/** a namespace expression is only ever written back, never used as a name */
interface BoundNamespace {
  readonly name: string;
  readonly written: string;
}

async function resolveNamespace(
  resolveConfigExpressions: ResolveConfigExpressions,
  repoDir: string,
  written: string,
): Promise<string> {
  if (!containsExpressions(written)) return written;
  const { namespace } = await resolveConfigExpressions(repoDir, {
    namespace: written,
  });
  try {
    return restoreNamespace(typeof namespace === "string" ? namespace : "");
  } catch {
    // the value is left out: it may have come from a vault
    throw new UserError(
      `Invalid namespace: ${written} does not resolve to a valid name. Use ` +
        "at most 64 lowercase letters, digits and hyphens, starting and " +
        "ending with a letter or digit. Nothing was changed.",
    );
  }
}

/** throws a UserError when .swamp.yaml's namespace does not resolve */
async function boundNamespace(
  deps: DatastoreSetupDeps,
  repoDir: string,
): Promise<BoundNamespace | undefined> {
  const { namespace: written } = await deps.currentDatastore(repoDir);
  if (!written) return undefined;
  const name = await resolveNamespace(
    deps.resolveConfigExpressions,
    repoDir,
    written,
  );
  return { name, written };
}

/**
 * a fresh start: the repo's own .swamp/<namespace> is absent or holds no
 * datastore subdir, so setup has nothing to move; undefined for anything else,
 * external roots included. Refuses while un-namespaced records remain in .swamp
 */
async function freshNamespaceStart(
  deps: DatastoreSetupDeps,
  repoDir: string,
  root: string,
  namespace: string | undefined,
): Promise<{ namespace: string } | { error: SwampError } | undefined> {
  if (!namespace || !await isSamePath(root, swampPath(repoDir, namespace))) {
    return undefined;
  }
  try {
    const info = await Deno.stat(root);
    if (!info.isDirectory || await holdsDatastoreSubdir(root)) {
      return undefined;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) return undefined;
  }

  const repoSwampDir = swampPath(repoDir);
  const subdirs = deps.getDatastoreDirectories({ type: "filesystem" })
    .filter((subdir) =>
      !(REPO_LOCAL_STREAM_SUBDIRS as readonly string[]).includes(subdir)
    );
  // instance-local config never moves with a datastore, so it is not a record
  // left behind
  const skips = [
    ...inRepoConfigMigrationSkips(await deps.resolveInRepoConfigRole(repoDir)),
    ...CATALOG_FILES,
  ];
  if (await deps.hasDatastoreRecords(repoSwampDir, subdirs, skips)) {
    return {
      error: {
        code: "validation_failed",
        message: `${repoSwampDir} holds records outside namespace ` +
          `${namespace}, and setup would leave them behind. Move them into ` +
          `the namespace with 'swamp datastore namespace migrate --confirm', ` +
          `then re-run setup. Nothing was changed.`,
      },
    };
  }
  return { namespace };
}

async function holdsDatastoreSubdir(root: string): Promise<boolean> {
  for (
    const subdir of getDatastoreDirectories({ type: "filesystem", path: root })
  ) {
    try {
      if ((await Deno.stat(join(root, subdir))).isDirectory) return true;
    } catch {
      // Not there; try the next one.
    }
  }
  return false;
}

interface OutgoingBucketInput {
  readonly repoDir: string;
  readonly skipMigration: boolean;
  readonly outgoingCachePath?: string;
  readonly outgoingNamespace?: string;
  readonly outgoingDatastorePath?: string;
  readonly format?: 2 | 3;
}

/** where the current bucket's records lie in its cache */
async function outgoingRecordRoot(
  deps: DatastoreSetupDeps,
  input: Pick<OutgoingBucketInput, "repoDir" | "outgoingNamespace">,
  cachePath: string,
): Promise<string> {
  const namespace = input.outgoingNamespace ??
    (await deps.currentDatastore(input.repoDir)).namespace;
  if (!namespace) return cachePath;
  const root = join(cachePath, namespace);
  // a namespace set but not yet migrated leaves the records at the cache root
  return !await anyHoldRecords(deps, [root]) &&
      await anyHoldRecords(deps, [cachePath])
    ? cachePath
    : root;
}

const LEAVE_RECORDS_HINT =
  "To leave them there, run setup with --skip-migration";

/** bounds reading a bucket's root: slow or unreadable, it never stops the move */
const ROOT_CHECK_TIMEOUT_MS = 30_000;

function recordsLeftBehind(reason: string): DatastoreSetupEvent {
  return {
    kind: "error",
    error: {
      code: "datastore_records_not_carried",
      message: `${reason}, so its records would be left behind. Nothing was ` +
        `changed. ${LEAVE_RECORDS_HINT}.`,
    },
  };
}

/** root records may be copies a teammate's migrate already moved, so no refusal */
function recordsOutsideNamespace(namespace: string): DatastoreSetupEvent {
  return {
    kind: "warning",
    data: {
      code: "records_outside_namespace",
      message: `This checkout's cache of the current datastore also holds ` +
        `records outside namespace ${namespace}. Setup moves only the ` +
        `namespace's, and the others stay in the current datastore. They may ` +
        `be old copies of records already moved into the namespace; any that ` +
        `never were are missing from the new datastore.`,
      namespace,
      moved: "namespace",
    },
  };
}

function recordsMovedFromRoot(namespace: string): DatastoreSetupEvent {
  return {
    kind: "warning",
    data: {
      code: "records_outside_namespace",
      message: `Namespace ${namespace} of the current datastore holds no ` +
        `records, but this checkout's cache holds records outside it, so ` +
        `setup moves those.`,
      namespace,
      moved: "root",
    },
  };
}

function recordsAtBucketRoot(namespace: string): DatastoreSetupEvent {
  return {
    kind: "warning",
    data: {
      code: "records_outside_namespace",
      message: `Namespace ${namespace} of the current datastore holds no ` +
        `records, so setup moves none. That datastore also holds records ` +
        `outside the namespace, which stay there. If they are this ` +
        `repository's, its namespace was set but never migrated: run setup ` +
        `from a checkout that has them in its local cache.`,
      namespace,
      moved: "none",
    },
  };
}

/** a bucket the caller could not resolve is refused, never read as .swamp/ */
async function unresolvedBucketRefusal(
  deps: DatastoreSetupDeps,
  input: OutgoingBucketInput,
): Promise<DatastoreSetupEvent | undefined> {
  if (
    input.skipMigration || input.outgoingCachePath !== undefined ||
    input.outgoingDatastorePath !== undefined
  ) return undefined;
  const { type } = await deps.currentDatastore(input.repoDir);
  return type === undefined || type === "filesystem"
    ? undefined
    : recordsLeftBehind(`The current ${type} datastore could not be resolved`);
}

/**
 * a cache can lack records peers pushed and content lazy hydration left on the
 * remote, so the bucket is pulled whole before anything is copied from it
 */
async function hydrateOutgoingBucket(
  deps: DatastoreSetupDeps,
  input: OutgoingBucketInput,
  cachePath: string,
  timeoutMs: number,
): Promise<
  | { root: string; warning?: DatastoreSetupEvent }
  | { refusal: DatastoreSetupEvent }
> {
  let root = await outgoingRecordRoot(deps, input, cachePath);
  // format 3 refuses any record, so one is enough to know
  if (input.format === 3 && await anyHoldRecords(deps, [root])) return { root };
  const current = await deps.currentDatastore(input.repoDir);
  const type = current.type ?? "current";
  const namespace = input.outgoingNamespace ?? current.namespace;
  const pull = (scope: string | undefined) =>
    runBoundedSync(
      type,
      "pull",
      timeoutMs,
      (signal) =>
        deps.hydrateOutgoingCache(input.repoDir, cachePath, scope, signal),
    );
  // advisory: a root that cannot be read never stops the move
  const rootHoldsRecords = () =>
    runBoundedSync(
      type,
      "pull",
      Math.min(timeoutMs, ROOT_CHECK_TIMEOUT_MS),
      (signal) =>
        deps.outgoingRootHoldsRecords(input.repoDir, cachePath, signal),
    ).catch(() => false);
  try {
    let pulled = await pull(namespace);
    let warning: DatastoreSetupEvent | undefined;
    if (namespace && await anyHoldRecords(deps, [cachePath])) {
      root = await outgoingRecordRoot(deps, input, cachePath);
      if (root === cachePath) {
        // a pull scoped to the namespace leaves these records incomplete
        pulled = await pull(undefined);
        warning = recordsMovedFromRoot(namespace);
      } else {
        warning = recordsOutsideNamespace(namespace);
      }
    }
    if (
      namespace && !await anyHoldRecords(deps, [root]) &&
      await rootHoldsRecords()
    ) {
      warning = recordsAtBucketRoot(namespace);
    }
    if (pulled > 0 && await inaccessibleSourceError(root)) {
      return {
        refusal: recordsLeftBehind(
          `The current datastore was downloaded, but ${root} is not there`,
        ),
      };
    }
    // an empty namespace has no directory, and a missing root reads as .swamp/
    await deps.ensureDir(root);
    return { root, ...(warning ? { warning } : {}) };
  } catch (error) {
    return {
      refusal: recordsLeftBehind(
        `The current datastore could not be downloaded in full (${
          summarizeSyncError("pull", type, error).summary
        })`,
      ),
    };
  }
}

/** setup runs outside the flush coordinator, so per-config timeouts do not apply */
function setupSyncTimeoutMs(override?: number): number {
  if (override != null && override > 0) return override;
  const envValue = Deno.env.get(SYNC_TIMEOUT_ENV_VAR);
  const parsed = envValue ? Number.parseInt(envValue, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_SYNC_TIMEOUT_MS;
}

/**
 * an external root that is missing or not a directory is an error, never a
 * fallback to .swamp/
 */
async function resolveMigrationSource(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  input: DatastoreSetupFilesystemInput,
  bound: BoundNamespace | undefined,
): Promise<
  | {
    sourceDir: string;
    fromOutgoingCache: boolean;
    freshNamespace?: string;
  }
  | { error: SwampError; currentPath: string }
> {
  if (input.outgoingDatastorePath) {
    const path = input.outgoingDatastorePath;
    const fresh = await freshNamespaceStart(
      deps,
      input.repoDir,
      path,
      bound?.name,
    );
    if (fresh && "error" in fresh) {
      return { error: fresh.error, currentPath: path };
    }
    if (fresh) {
      return {
        sourceDir: path,
        fromOutgoingCache: false,
        freshNamespace: fresh.namespace,
      };
    }
    const error = await inaccessibleSourceError(path);
    if (error) return { error, currentPath: path };
    return { sourceDir: path, fromOutgoingCache: false };
  }

  // switching from a remote datastore, content lives in the local cache, not
  // under .swamp/: use the cache path when provided and present on disk
  const swampDir = swampPath(input.repoDir);
  if (input.outgoingCachePath) {
    const root = await outgoingRecordRoot(deps, input, input.outgoingCachePath);
    try {
      const stat = await Deno.stat(root);
      if (stat.isDirectory) {
        ctx.logger
          .debug`Migrating from outgoing datastore cache at ${root}`;
        return { sourceDir: root, fromOutgoingCache: true };
      }
    } catch {
      ctx.logger
        .warn`Outgoing cache path ${root} not found, falling back to ${swampDir}`;
    }
  }
  return { sourceDir: swampDir, fromOutgoingCache: false };
}

/**
 * an external filesystem datastore's config is the managed tier when
 * .swamp.yaml says so; an inspection that fails counts as instance-local, so
 * nothing moves
 */
async function sourceConfigRole(
  deps: DatastoreSetupDeps,
  repoDir: string,
  sourceDir: string,
): Promise<InRepoConfigRole> {
  if (await isSamePath(sourceDir, swampPath(repoDir))) {
    return await deps.resolveInRepoConfigRole(repoDir);
  }
  try {
    const tier = await deps.inspectManagedConfigTier(repoDir);
    if (!tier.managed) return "unmanaged";
    return classifyInRepoConfig(
      true,
      tier.tierPath && await realOrResolved(tier.tierPath),
      await realOrResolved(join(sourceDir, "config")),
    );
  } catch {
    return "instance_local";
  }
}

/**
 * copying into the migrated subdir that holds destPath would recurse into its
 * own output, and cleanup would then delete the destination
 */
async function migratedSubdirHolding(
  sourceDir: string,
  destPath: string,
  subdirs: readonly string[],
): Promise<string | undefined> {
  const dest = await realOrResolved(destPath);
  const source = await realOrResolved(sourceDir);
  for (const subdir of subdirs) {
    const dir = join(source, subdir);
    const rel = relative(dir, dest);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return join(sourceDir, subdir);
    }
  }
  return undefined;
}

/** each lookup fails on its own, so one never hides the other's warning */
async function* localVaultWarnings(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  repoDir: string,
): AsyncGenerator<DatastoreSetupEvent> {
  const warnings = [
    await localDefaultVaultWarning(ctx, deps, repoDir),
    await otherLocalVaultsWarning(ctx, deps, repoDir),
  ];
  for (const warning of warnings) {
    if (warning) yield warning;
  }
}

async function otherLocalVaultsWarning(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  repoDir: string,
): Promise<DatastoreSetupEvent | undefined> {
  let vaultNames: string[];
  try {
    vaultNames = await deps.findOtherLocalVaults(repoDir);
  } catch (error) {
    ctx.logger.debug`Could not inspect the vaults: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return undefined;
  }
  if (vaultNames.length === 0) return undefined;
  return {
    kind: "warning",
    data: {
      code: "other_local_vaults",
      message:
        `These vaults use local encryption: ${vaultNames.join(", ")}. Their ` +
        `keys and secrets stay on this machine, so other machines using this ` +
        `datastore cannot read them. To share one, migrate it with ` +
        `'swamp vault migrate <vault>'.`,
      vaultNames,
    },
  };
}

/**
 * its key and secrets stay on this machine, so other machines sharing the
 * datastore cannot read the values; advisory: a failed lookup is logged and
 * skipped rather than failing setup
 */
async function localDefaultVaultWarning(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  repoDir: string,
): Promise<DatastoreSetupEvent | undefined> {
  let vaultName: string | undefined;
  try {
    vaultName = await deps.findLocalDefaultVault(repoDir);
  } catch (error) {
    ctx.logger.debug`Could not inspect the default vault: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return undefined;
  }
  if (vaultName === undefined) return undefined;
  return {
    kind: "warning",
    data: {
      code: "local_default_vault",
      message:
        `The default vault '${vaultName}' is a local_encryption vault: its ` +
        `key and secrets stay on this machine, so other machines using this ` +
        `datastore cannot read secrets or sensitive outputs stored in it. ` +
        `To share them, migrate it with 'swamp vault migrate ${vaultName}', ` +
        `or create a vault with a shared provider and set it as ` +
        `defaultVault in .swamp.yaml.`,
      vaultName,
    },
  };
}

/**
 * hydrateSentinel gives a lazily hydrated tier one chance to fetch the sentinel
 * before it counts as empty; advisory: setup has already committed .swamp.yaml,
 * so a failed inspection is logged and skipped
 */
async function emptyConfigTierWarning(
  ctx: LibSwampContext,
  deps: DatastoreSetupDeps,
  repoDir: string,
  hydrateSentinel?: (tierPath: string) => Promise<boolean>,
): Promise<DatastoreSetupEvent | undefined> {
  let tier: ManagedConfigTierInspection;
  try {
    tier = await deps.inspectManagedConfigTier(repoDir);
  } catch (error) {
    ctx.logger.debug`Could not inspect the config tier: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return undefined;
  }
  if (!tier.managed || tier.populated) return undefined;
  if (tier.tierPath === undefined) {
    ctx.logger
      .debug`Could not resolve the config tier; skipping the empty tier check`;
    return undefined;
  }
  if (hydrateSentinel && await hydrateSentinel(tier.tierPath)) {
    return undefined;
  }
  return {
    kind: "warning",
    data: {
      code: "empty_config_tier",
      message:
        `managedConfig is on, but the config tier at ${tier.tierPath} has ` +
        `no behavior, workflow or vault definitions, so this repo will not ` +
        `find any. Run 'swamp datastore config migrate' to copy this repo's ` +
        `models/, workflows/ and vaults/ into the tier. Setup does not move ` +
        `definitions that were only in the previous datastore's config ` +
        `tier; copy those in yourself.`,
      configTierPath: tier.tierPath,
    },
  };
}

/**
 * a tier outside the cache (an excluded config) is never fetched, and a failed
 * or timed-out fetch counts as absent
 */
async function hydrateSentinel(
  ctx: LibSwampContext,
  hydrateFile: (relPath: string) => Promise<boolean>,
  cachePath: string,
  tierPath: string,
): Promise<boolean> {
  const rel = relative(cachePath, tierPath);
  if (rel === ".." || rel.startsWith(`..${SEPARATOR}`) || isAbsolute(rel)) {
    return false;
  }
  const relPath = getMigrationSentinelPath(rel).split(SEPARATOR).join("/");
  try {
    return await hydrateFile(relPath);
  } catch (error) {
    ctx.logger.debug`Could not hydrate the migration sentinel: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return false;
  }
}

const TOP_LEVEL_DIRS = ["models", "workflows", "vaults"] as const;

async function requireUpgradedRepo(repoDir: string): Promise<void> {
  const dirsWithSymlinks: string[] = [];
  for (const dir of TOP_LEVEL_DIRS) {
    const dirPath = join(repoDir, dir);
    try {
      const stat = await Deno.lstat(dirPath);
      if (stat.isSymlink) {
        dirsWithSymlinks.push(dir);
        continue;
      }
      if (stat.isDirectory && await hasSymlinks(dirPath)) {
        dirsWithSymlinks.push(dir);
      }
    } catch {
      // Directory doesn't exist — that's fine
    }
  }
  if (dirsWithSymlinks.length > 0) {
    throw new UserError(
      `This repository has symlinks in ${
        dirsWithSymlinks.join(", ")
      }/ from an old layout. ` +
        `Run 'swamp repo upgrade' before setting up a datastore.`,
    );
  }
}

async function hasSymlinks(dirPath: string): Promise<boolean> {
  for await (const entry of Deno.readDir(dirPath)) {
    if (entry.isSymlink) {
      return true;
    }
    if (entry.isDirectory) {
      if (await hasSymlinks(join(dirPath, entry.name))) {
        return true;
      }
    }
  }
  return false;
}

/** supplied by the caller because resolving a datastore is a CLI concern */
export type ResolveConfigTierPath = (
  repoDir: string,
  marker: RepoMarkerData,
) => Promise<string | undefined>;

/** supplied by the caller because reading env and vaults is a CLI concern */
export type ResolveConfigExpressions = (
  repoDir: string,
  config: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/**
 * required so every caller decides, through the same datastore resolution the
 * CLI uses at startup, whether the repo's .swamp/config is the config tier and
 * what the expressions in a setup's config resolve to
 */
export function createDatastoreSetupDeps(
  _repoDir: string,
  resolveConfigTierPath: ResolveConfigTierPath,
  resolveConfigExpressions: ResolveConfigExpressions,
  options: {
    /** Recorded as `writtenBy` in a v3 datastore's format marker. */
    readonly swampVersion?: string;
  } = {},
): DatastoreSetupDeps {
  const vaultConfigsOf = async (
    repoDir: string,
    marker: RepoMarkerData | null,
  ) => {
    const tierPath = marker?.datastore?.managedConfig === true
      ? await resolveConfigTierPath(repoDir, marker)
      : undefined;
    return new YamlVaultConfigRepository(
      repoDir,
      undefined,
      join(tierPath ?? repoDir, "vaults"),
    );
  };
  const openOutgoing = async (repoDir: string) => {
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(repoDir),
    );
    const block = marker?.datastore as
      | {
        type?: string;
        config?: Record<string, unknown>;
        namespace?: string;
      }
      | undefined;
    const type = block?.type;
    if (type === undefined || type === "filesystem") {
      throw new UserError(
        "The current datastore is not an extension datastore, so it has no remote to read",
      );
    }
    await datastoreTypeRegistry.ensureTypeLoaded(type);
    const config = await resolveConfigExpressions(repoDir, block?.config ?? {});
    const provider = datastoreTypeRegistry.get(type)?.createProvider?.(config);
    if (provider === undefined) {
      throw new UserError(
        `Datastore type "${type}" is not registered or has no provider. ` +
          `Install it with: swamp extension pull ${type}`,
      );
    }
    return {
      type,
      config,
      provider,
      namespace: block?.namespace || undefined,
      syncService: (cachePath: string) => {
        const service = provider.createSyncService?.(repoDir, cachePath);
        if (service === undefined) {
          throw new UserError(
            `The ${type} datastore offers no sync service, so it cannot be read; update the extension, then retry`,
          );
        }
        return service;
      },
    };
  };
  return {
    requireUpgradedRepo,
    resolveConfigExpressions,
    assertV3CacheContained: assertV3CacheSubdirsContained,
    verifyPath: async (path: string) => {
      const verifier = new FilesystemDatastoreVerifier(path);
      return await verifier.verify();
    },
    ensureDir,
    getDatastoreDirectories: (config) =>
      getDatastoreDirectories(config as FilesystemDatastoreConfig),
    migrateData: (sourceDir, destPath, config, skip) =>
      migrateDatastore(
        sourceDir,
        destPath,
        config as FilesystemDatastoreConfig,
        skip,
      ),
    verifyMigration: (sourceDir, destPath, config, skip) =>
      verifyMigration(
        sourceDir,
        destPath,
        config as FilesystemDatastoreConfig,
        skip,
      ),
    cleanupSourceDirs: async (
      sourceDir: string,
      dirs: string[],
      keep: readonly string[] = [],
    ) => {
      const kept = keep.map((p) => resolve(sourceDir, p));
      for (const subdir of dirs) {
        // run logs stay with the checkout: their records point at them in
        // .swamp whatever the datastore
        const keepFile = mayHoldRunLogs(subdir)
          ? (name: string) => isRunLogFile(subdir, name)
          : undefined;
        await removeExcept(resolve(sourceDir, subdir), kept, keepFile);
      }
    },
    invalidateCatalog: (repoDir: string) => removeCatalogDb(repoDir),
    holdEmptyV3: async (repoDir: string) => {
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
      );
      const ds = marker?.datastore;
      if (ds?.type !== "filesystem" || ds.format !== 3 || !ds.path) {
        return undefined;
      }
      const path = resolve(repoDir, ds.path);
      const subdirs = getDatastoreDirectories({ type: "filesystem", path: "" })
        .filter((subdir) =>
          !(REPO_LOCAL_STREAM_SUBDIRS as readonly string[]).includes(subdir)
        );
      const noRecords = async () =>
        !(await hasDatastoreRecords(
          swampPath(repoDir),
          subdirs,
          CATALOG_FILES,
          isCheckoutLocalKey,
        ));
      try {
        if (!(await isFreshV3Skeleton(path)) || !(await noRecords())) {
          return undefined;
        }
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return undefined;
        throw error;
      }
      // the lock adds its own record, so the skeleton is checked before it;
      // under it, a writer that ran in between shows as a commit
      const release = await acquireV3WriterLock(path);
      let empty = false;
      try {
        empty = !(await hasV3Commits(path)) && await noRecords();
      } finally {
        if (!empty) await release();
      }
      return empty ? () => release() : undefined;
    },
    updateRepoConfig: async (
      dir: string,
      datastoreConfig: Record<string, unknown>,
    ) => {
      const markerRepo = new RepoMarkerRepository();
      const repoPath = RepoPath.create(dir);
      const marker = await markerRepo.read(repoPath);
      if (marker) {
        marker.datastore = mergeSetupDatastoreBlock(
          marker.datastore,
          datastoreConfig as unknown as DatastoreConfigData,
        );
        await markerRepo.write(repoPath, marker);
      }
    },
    resolveInRepoConfigRole: async (repoDir: string) => {
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
      );
      const managedConfig = marker?.datastore?.managedConfig === true;
      const tierPath = marker && managedConfig
        ? await resolveConfigTierPath(repoDir, marker)
        : undefined;
      return classifyInRepoConfig(
        managedConfig,
        tierPath,
        swampPath(repoDir, "config"),
      );
    },
    listConfigTierConflicts: async (
      localConfigDir: string,
      destConfigDir: string,
    ) => {
      const conflicts: ConfigTierConflict[] = [];
      await collectConfigTierConflicts(
        localConfigDir,
        destConfigDir,
        "",
        conflicts,
      );
      return conflicts;
    },
    inspectManagedConfigTier: async (repoDir: string) => {
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
      );
      if (!marker || marker.datastore?.managedConfig !== true) {
        return { managed: false };
      }
      const tierPath = await resolveConfigTierPath(repoDir, marker);
      return {
        managed: true,
        tierPath,
        populated: tierPath !== undefined &&
          await isConfigTierPopulated(tierPath),
      };
    },
    findLocalDefaultVault: async (repoDir: string) => {
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
      );
      if (!marker?.defaultVault) return undefined;
      const vaults = await vaultConfigsOf(repoDir, marker);
      const vault = await vaults.findByName(marker.defaultVault, true);
      return vault && isLocalEncryptionType(vault.type)
        ? vault.name
        : undefined;
    },
    findOtherLocalVaults: async (repoDir: string) => {
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
      );
      const vaults = await vaultConfigsOf(repoDir, marker);
      const { configs } = await vaults.findAllReadable();
      return configs
        .filter((vault) =>
          isLocalEncryptionType(vault.type) &&
          vault.name !== marker?.defaultVault
        )
        .map((vault) => vault.name)
        .sort();
    },
    collapseEnvVars,
    inspectV3Target,
    hasDatastoreRecords,
    currentDatastore,
    readOutgoingControlPlane: async (repoDir, cachePath, signal, namespace) => {
      const outgoing = await openOutgoing(repoDir);
      return await readBucketControlPlane(
        outgoing.syncService(cachePath),
        namespace ?? outgoing.namespace,
        signal,
      );
    },
    readOutgoingRootPlane: async (repoDir, cachePath, signal) => {
      // a service of its own, as reading a namespace binds one to it
      const root = (await openOutgoing(repoDir)).syncService(cachePath)
        .controlPlaneStore?.();
      return root && await readBucketRootPlane(root, signal);
    },
    outgoingDatastoreTarget: async (repoDir) => {
      const { type, config, provider } = await openOutgoing(repoDir);
      return {
        type,
        config,
        datastorePath: provider.resolveDatastorePath(repoDir),
      };
    },
    hydrateOutgoingCache: async (repoDir, cachePath, namespace, signal) => {
      const service = (await openOutgoing(repoDir)).syncService(cachePath);
      await ensureDir(cachePath);
      return await pullWholeDatastore(service, namespace, signal);
    },
    outgoingRootHoldsRecords: async (repoDir, cachePath, signal) => {
      const service = (await openOutgoing(repoDir)).syncService(cachePath);
      const root = await service.readRemoteIndex?.({ signal });
      if (root === undefined) return false;
      const subdirs = checkoutRecordSubdirs();
      for await (const { relPath } of root.entries) {
        if (subdirs.includes(relPath.split("/")[0])) return true;
      }
      return false;
    },
    stageCache,
    pickCacheDirectory,
    claimCacheDirectory,
    handOverCacheDirectory,
    createV3Datastore: (path) =>
      initializeV3Datastore(path, options.swampVersion ?? "unknown"),
    assertV3BucketHost: (provider, type) => {
      assertV3BucketHost(provider, type);
    },
    assertV3ExtensionVersion: async (type, repoDir) => {
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
      );
      const modelsDir = resolveModelsDir(marker);
      await assertV3BucketExtensionVersions(
        repoDir,
        type,
        marker?.datastore?.managedConfig === true ? undefined : join(
          isAbsolute(modelsDir) ? modelsDir : join(repoDir, modelsDir),
          "upstream_extensions.json",
        ),
      );
    },
    inspectV3BucketTarget: (provider, type, repoDir, namespace) =>
      inspectV3BucketTarget(provider, type, repoDir, namespace),
    createV3BucketDatastore: (provider, type) =>
      initializeV3BucketDatastore(
        provider,
        type,
        options.swampVersion ?? "unknown",
      ),
    assertDatastoreFormat: (repoDir, config, provider) =>
      ensureSupportedDatastoreFormat(repoDir, config, {
        // a lost marker's advice names setup, not the repo's datastore
        setupTarget: true,
        ...(provider
          ? { resolveProvider: () => Promise.resolve(provider) }
          : {}),
      }),
  };
}

/**
 * a nested symlink is compared as a file and never descended into, matching how
 * migration copies it
 */
async function collectConfigTierConflicts(
  localRoot: string,
  destRoot: string,
  relDir: string,
  out: ConfigTierConflict[],
): Promise<void> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(join(localRoot, relDir)));
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = relDir === "" ? entry.name : join(relDir, entry.name);
    if (rel === PULLED_EXTENSIONS_SUBDIR) continue;
    let dest: Deno.FileInfo | undefined;
    try {
      dest = await Deno.lstat(join(destRoot, rel));
    } catch {
      dest = undefined;
    }
    if (entry.isDirectory) {
      // A local directory where the destination has a file cannot be
      // copied; it conflicts as a whole.
      if (dest && !dest.isDirectory) {
        out.push({ path: rel, differs: true });
      } else {
        await collectConfigTierConflicts(localRoot, destRoot, rel, out);
      }
      continue;
    }
    if (!dest) continue;
    out.push({
      path: rel,
      differs: await configFileDiffers(
        join(localRoot, rel),
        entry.isSymlink,
        join(destRoot, rel),
        dest,
      ),
    });
  }
}

async function configFileDiffers(
  localPath: string,
  localIsSymlink: boolean,
  destPath: string,
  dest: Deno.FileInfo,
): Promise<boolean> {
  // A file that cannot be read counts as differing, so its local copy is
  // kept and reported rather than failing setup.
  try {
    if (localIsSymlink || dest.isSymlink) {
      return !(localIsSymlink && dest.isSymlink &&
        await Deno.readLink(localPath) === await Deno.readLink(destPath));
    }
    if (!dest.isFile) return true;
    const [local, remote] = await Promise.all([
      Deno.readFile(localPath),
      Deno.readFile(destPath),
    ]);
    if (local.length !== remote.length) return true;
    return local.some((byte, i) => byte !== remote[i]);
  } catch {
    return true;
  }
}

/**
 * a symlink is never descended into: with a kept path inside it the link stays,
 * so cleanup never deletes its target's files; removal failures are non-fatal
 * since the source may be gone
 */
async function removeExcept(
  path: string,
  kept: readonly string[],
  keepFile?: (name: string) => boolean,
): Promise<void> {
  if (kept.includes(path)) return;
  const keptInside = kept.filter((k) => k.startsWith(path + SEPARATOR));
  try {
    if (keptInside.length === 0 && !keepFile) {
      await Deno.remove(path, { recursive: true });
      return;
    }
    const stat = await Deno.lstat(path);
    if (stat.isSymlink) {
      if (keptInside.length === 0) await Deno.remove(path);
      return;
    }
    if (!stat.isDirectory) {
      if (!keepFile?.(basename(path))) await Deno.remove(path);
      return;
    }
    for await (const entry of Deno.readDir(path)) {
      await removeExcept(join(path, entry.name), keptInside, keepFile);
    }
  } catch {
    return;
  }
  if (keepFile) await removeIfEmpty(path);
}

async function removeIfEmpty(path: string): Promise<void> {
  try {
    for await (const _ of Deno.readDir(path)) return;
    await Deno.remove(path);
  } catch {
    // Non-fatal: already gone, or not empty
  }
}

async function inspectV3Target(path: string): Promise<V3TargetState> {
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
    throw error;
  }
  if (info.isSymlink) {
    return { kind: "refused", reason: `${path} is a symbolic link` };
  }
  if (!info.isDirectory) {
    return { kind: "refused", reason: `${path} is not a directory` };
  }
  // a setup that stopped after writing the marker leaves a fresh skeleton; a
  // re-run completes it, and writes the marker if a crash lost it
  if (await isFreshV3Skeleton(path)) return { kind: "empty" };
  for await (const entry of Deno.readDir(path)) {
    return {
      kind: "refused",
      reason: `${path} is not empty (it holds ${entry.name})`,
    };
  }
  return { kind: "empty" };
}

async function currentDatastore(
  repoDir: string,
): Promise<
  {
    engine: DatastoreEngine;
    namespace?: string;
    repoId?: string;
    type?: string;
  }
> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  const namespace = marker?.datastore?.namespace;
  const type = marker?.datastore?.type;
  return {
    engine: datastoreBlockEngine(repoDir, marker?.datastore),
    ...(namespace ? { namespace } : {}),
    ...(marker?.repoId ? { repoId: marker.repoId } : {}),
    ...(typeof type === "string" ? { type } : {}),
  };
}

/** the datastore a plane moved to: type, namespace, bucket and prefix, never credentials */
function controlPlaneTargetOf(
  type: string,
  namespace: string | undefined,
  config: Record<string, unknown>,
): string {
  return createHash("sha256").update(JSON.stringify([
    type,
    namespace ?? "",
    typeof config.bucket === "string" ? config.bucket : "",
    typeof config.prefix === "string" ? config.prefix : "",
  ])).digest("hex");
}

/** a serve started as a daemon or with --hot-reload names itself in serve.pid */
async function liveServePid(repoDir: string): Promise<number | undefined> {
  let text: string;
  try {
    text = await Deno.readTextFile(swampPath(repoDir, "serve.pid"));
  } catch {
    return undefined;
  }
  const pid = Number.parseInt(text.trim(), 10);
  return Number.isSafeInteger(pid) && pid > 0 && pid !== Deno.pid &&
      isProcessAlive(pid)
    ? pid
    : undefined;
}

const OUTGOING_PLANE_TIMEOUT_MS = 120_000;

const LEAVE_PLANE_HINT =
  "To move without it, run setup with --skip-migration: the plane then stays on the current datastore";

/**
 * the outgoing bucket's plane under the shared carry rule, or the refusal that
 * keeps the repo where it is; never read under --skip-migration, which is the
 * way off a bucket that cannot be read
 */
async function outgoingControlPlane(
  deps: DatastoreSetupDeps,
  repoDir: string,
  cachePath: string,
  namespace: string | undefined,
  /** the serve asking, whose own heartbeat is no other serve's */
  ownHeartbeatId?: string,
  /** false for a re-run on the same bucket, which leaves nothing at its root */
  moving = true,
): Promise<
  | {
    readonly source: Map<string, Uint8Array>;
    readonly leftBehind: string[];
    readonly warning?: DatastoreSetupEvent;
  }
  | { readonly refusal: DatastoreSetupEvent }
> {
  const refusal = (code: string, message: string) => ({
    refusal: { kind: "error" as const, error: { code, message } },
  });
  let plane: BucketControlPlane;
  try {
    plane = await deps.readOutgoingControlPlane(
      repoDir,
      cachePath,
      AbortSignal.timeout(OUTGOING_PLANE_TIMEOUT_MS),
      namespace,
    );
  } catch (error) {
    return refusal(
      "datastore_control_plane_unreadable",
      `The current datastore's control plane could not be read (${
        error instanceof Error ? error.message : String(error)
      }), so it would be left behind. Nothing was changed. ${LEAVE_PLANE_HINT}.`,
    );
  }
  const now = Date.now();
  // the freeze's own margin: another host's clock may run behind this one
  const live = [...plane.heartbeats].filter(([, bytes]) =>
    serveHeartbeatFresh(bytes, now - CLOCK_SKEW_MARGIN_MS) !== false
  ).map(([key]) => key.slice("heartbeats/".length))
    .filter((id) => id !== ownHeartbeatId);
  if (live.length > 0) {
    return refusal(
      "datastore_serve_running",
      `A serve on the current datastore has beaten its heartbeat within the last ${
        (SERVE_HEARTBEAT_STALE_MS + CLOCK_SKEW_MARGIN_MS) / 1000
      } seconds (its ${SERVE_HEARTBEAT_STALE_MS / 1000} s window plus ${
        CLOCK_SKEW_MARGIN_MS / 1000
      } s for clock skew), or left one that cannot be read (${
        live.join(", ")
      }); stop it and wait for its heartbeat to age out, so nothing it writes after the copy is lost. Nothing was changed. ${LEAVE_PLANE_HINT}.`,
    );
  }
  const { entries, warning } = moving
    ? await withOwnRootTokens(
      deps,
      repoDir,
      cachePath,
      namespace,
      plane.entries,
    )
    : { entries: plane.entries, warning: undefined };
  const source = new Map<string, Uint8Array>();
  for (const [key, bytes] of entries) {
    if (isCarriedControlKey(key)) source.set(key, bytes);
  }
  try {
    preflightTokenSecrets(source, undefined);
  } catch (error) {
    return refusal(
      "datastore_control_plane_copy_failed",
      `${
        error instanceof Error ? error.message : String(error)
      } ${LEAVE_PLANE_HINT}.`,
    );
  }
  return { source, leftBehind: [], ...(warning ? { warning } : {}) };
}

/**
 * tokens minted before the namespace was set keep their secrets at the bucket's
 * root until a token command or serve carries them; a move would lose them
 */
async function withOwnRootTokens(
  deps: DatastoreSetupDeps,
  repoDir: string,
  cachePath: string,
  namespace: string | undefined,
  own: ReadonlyMap<string, Uint8Array>,
): Promise<{
  readonly entries: ReadonlyMap<string, Uint8Array>;
  readonly warning?: DatastoreSetupEvent;
}> {
  if (!namespace || !mayAdoptRootTokens(own)) return { entries: own };
  const left = (message: string, keys: readonly string[]) => ({
    kind: "warning" as const,
    data: {
      code: "control_plane_left_behind" as const,
      message,
      groups: leftBehindGroups(keys),
    },
  });
  try {
    const root = await runBoundedSync(
      "current",
      "pull",
      ROOT_CHECK_TIMEOUT_MS,
      (signal) => deps.readOutgoingRootPlane(repoDir, cachePath, signal),
    );
    if (root === undefined) return { entries: own };
    const recordRoot = await outgoingRecordRoot(
      deps,
      { repoDir, outgoingNamespace: namespace },
      cachePath,
    );
    const { entries, leftAtRoot } = await adoptRootTokenSecrets(
      own,
      root,
      recordRoot,
    );
    if (leftAtRoot.length === 0) return { entries };
    const groups = leftBehindGroups(leftAtRoot)
      .map((g) => `${g.prefix} ${g.count}`).join(", ");
    return {
      entries,
      warning: left(
        `${leftAtRoot.length} control-plane keys outside namespace ` +
          `${namespace} stay on the current datastore (${groups}). They may ` +
          `belong to another project, so setup does not move them. If they are ` +
          `this repository's, they are still there: rotate any token that ` +
          `'swamp access token reveal' cannot read, and create the others again.`,
        leftAtRoot,
      ),
    };
  } catch (error) {
    return {
      entries: own,
      warning: left(
        `The current datastore's control plane outside namespace ` +
          `${namespace} could not be read (${
            error instanceof Error ? error.message : String(error)
          }). Secrets of tokens minted before the namespace was set may be ` +
          `left there: rotate any token that 'swamp access token reveal' ` +
          `cannot read afterwards.`,
        [],
      ),
    };
  }
}

async function planeLeftOnBucket(
  deps: DatastoreSetupDeps,
  repoDir: string,
): Promise<DatastoreSetupEvent> {
  const datastoreType = (await deps.currentDatastore(repoDir)).type ??
    "the current";
  return {
    kind: "warning",
    data: {
      code: "control_plane_not_carried",
      message:
        `The control plane was not carried: --skip-migration leaves it on the ${datastoreType} datastore this repository is leaving. Server tokens, approvals, schedules and suspended-run waits stay there, not on the new datastore.`,
      datastoreType,
    },
  };
}
