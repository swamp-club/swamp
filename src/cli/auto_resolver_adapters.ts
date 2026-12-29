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

import { writingOutsideHold } from "./committed_output.ts";
import { VERSION } from "../infrastructure/runtime/build_info.ts";
import { getLogger } from "@logtape/logtape";
import {
  isBundleArtifactPath,
  isPulledSkillPath,
  resolvePulledExtensionsRoot,
  swampPath,
} from "../infrastructure/persistence/paths.ts";
import { assertContainedPath } from "../infrastructure/persistence/safe_path.ts";
import {
  canonicalizePath,
  realCanonicalPath,
} from "../infrastructure/persistence/canonicalize_path.ts";
import { recordedSkillsDirs } from "../domain/repo/skill_dirs.ts";
import type { CheckoutInstallDirs } from "../domain/extensions/own_copy_paths.ts";
import {
  hasOwnCopies,
  sharedLockfileInstallDirs,
} from "../infrastructure/persistence/own_copies.ts";
import type { DenoRuntime } from "../domain/runtime/deno_runtime.ts";
import { isAbsolute, join, relative, resolve, SEPARATOR } from "@std/path";
import { readInstalledEntries } from "../infrastructure/persistence/installed_entries.ts";
import {
  readUpstreamExtensions,
  type UpstreamExtensionEntry,
} from "../infrastructure/persistence/upstream_extensions.ts";
import type {
  AutoResolveOutputPort,
  ExtensionInstallerPort,
  ExtensionInstallOutcome,
  ExtensionLookupInfo,
  FailedLocalSource,
  InstallationInspection,
  InstallLockHolder,
  LocalRecordInfo,
} from "../domain/extensions/extension_auto_resolver.ts";
import type { ExtensionArchiveCache } from "../domain/extensions/extension_archive_cache.ts";
import {
  ConflictError,
  type ExtensionRegistryInfo,
  flattenInstallResults,
  installExtension,
  type InstallResult,
} from "../libswamp/extensions/pull.ts";
import { resolveExtensionInstallPolicy } from "../libswamp/extensions/trust.ts";
import {
  enumeratePulledDatastoreExtensionsOnDisk,
  enumeratePulledExtensionDirs,
} from "../libswamp/extensions/enumerate_pulled.ts";
import { InstallExtensionService } from "../libswamp/extensions/install_extension_service.ts";
import { LockfileRepository } from "../infrastructure/persistence/lockfile_repository.ts";
import { ExtensionLoader } from "../domain/extensions/extension_loader.ts";
import type { KindAdapter } from "../domain/extensions/kind_adapter.ts";
import { modelKindAdapter } from "../domain/extensions/model_kind_adapter.ts";
import { vaultKindAdapter } from "../domain/extensions/vault_kind_adapter.ts";
import { datastoreKindAdapter } from "../domain/extensions/datastore_kind_adapter.ts";
import { webhookKindAdapter } from "../domain/extensions/webhook_kind_adapter.ts";
import { auditSinkKindAdapter } from "../domain/extensions/audit_sink_kind_adapter.ts";
import { eventSourceKindAdapter } from "../domain/extensions/event_source_kind_adapter.ts";
import type { DatastorePathResolver } from "../domain/datastore/datastore_path_resolver.ts";
import type { ExtensionRepository } from "../infrastructure/persistence/extension_repository.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { vaultTypeRegistry } from "../domain/vaults/vault_type_registry.ts";
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";
import { webhookTypeRegistry } from "../domain/webhooks/webhook_type_registry.ts";
import { auditSinkTypeRegistry } from "../domain/serve_audit/audit_sink_type_registry.ts";
import { eventSourceTypeRegistry } from "../domain/event_sources/event_source_type_registry.ts";
import { FileLock } from "../infrastructure/persistence/file_lock.ts";
import type { OutputMode } from "../presentation/output/output.ts";
import {
  renderAutoResolveAlreadyInstalled,
  renderAutoResolveCollectiveNotTrusted,
  renderAutoResolveInstallBusy,
  renderAutoResolveInstalled,
  renderAutoResolveInstalledWithoutType,
  renderAutoResolveInstalling,
  renderAutoResolveLegacyInstallation,
  renderAutoResolveLocalSourceFailed,
  renderAutoResolveNetworkError,
  renderAutoResolveNoStableVersion,
  renderAutoResolveNotFound,
  renderAutoResolveRecordedLocally,
  renderAutoResolveSearching,
  renderAutoResolveTruncated,
  renderAutoResolveUnrecorded,
} from "../presentation/renderers/extension_auto_resolve.ts";
import {
  buildLocalInstallContext,
  localSkillsDirs,
} from "./local_install_context.ts";
import { createDenoInfoModuleGraphReader } from "../infrastructure/runtime/deno_info_module_graph_reader.ts";

const logger = getLogger(["swamp", "extensions", "auto-resolver"]);

export { isBundleArtifactPath, isPulledSkillPath };

function isUnderAny(path: string, dirs: readonly string[]): boolean {
  const normalized = path.replaceAll("\\", "/");
  return dirs.some((dir) => normalized.startsWith(`${dir}/`));
}

/**
 * registry deadline shared by every call one auto-install makes; below the
 * install-lock wait so a lock holder always releases before a waiter gives up,
 * leaving room for local extract and bundle work.
 */
export const AUTO_RESOLVE_INSTALL_DEADLINE_MS = 150_000;

interface InstallerAdapterConfig {
  getExtension: (
    name: string,
    signal?: AbortSignal,
  ) => Promise<ExtensionRegistryInfo | null>;
  downloadArchive: (
    name: string,
    version: string,
    channel?: string,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
  getChecksum: (
    name: string,
    version: string,
    channel?: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  lockfilePath: string;
  repoDir: string;
  denoRuntime: DenoRuntime;
  datastoreResolver?: DatastorePathResolver;
  /**
   * also hot-load datastore extensions found on disk, as the startup datastore
   * loader does in managedConfig repos on an extension-backed datastore.
   */
  datastoresOnDisk?: boolean;
  /**
   * read per call since the managed base can resolve late; when it differs from
   * lockfilePath, pins come from both files with the resolved entry winning;
   * installs still record in lockfilePath
   */
  resolvedLockfilePath?: () => string | undefined;
  /**
   * shared ExtensionRepository used by hotLoadModels to attach user extensions
   * whose base type was just registered; optional for callers that do not need
   * the attach retry.
   */
  repository?: ExtensionRepository;
  archiveCache?: ExtensionArchiveCache;
  /** a version's declared dependencies, for the install policy's tree check */
  getVersionDependencies?: (
    name: string,
    version: string,
  ) => Promise<string[] | null>;
  /** absent where the lockfile the auto-resolver writes is the team's own */
  localRecordPolicy?: LocalRecordPolicy;
}

/** the CLI's trust policy for entries recorded only in this checkout */
export interface LocalRecordPolicy {
  classify(
    records: ReadonlyArray<{ name: string; version: string }>,
    target: string,
  ): Promise<LocalRecordInfo[]>;
  /** whether a forced pull here would publish to the shared lockfile */
  pullShares(): boolean;
}

/**
 * the pulled datastore dirs the hot-load reads: those the lockfile lists plus,
 * with datastoresOnDisk, every on-disk datastore extension, deduped and sorted
 * to match the startup loader.
 */
export async function hotLoadDatastoreDirs(
  lockfilePath: string,
  repoDir: string,
  datastoresOnDisk: boolean,
): Promise<string[]> {
  const pulledDirs = await enumeratePulledExtensionDirs(
    lockfilePath,
    repoDir,
    "datastores",
  );
  if (!datastoresOnDisk) return pulledDirs;
  const onDisk = await enumeratePulledDatastoreExtensionsOnDisk(repoDir, true);
  for (const found of onDisk) {
    if (!pulledDirs.includes(found.datastoresDir)) {
      pulledDirs.push(found.datastoresDir);
    }
  }
  return pulledDirs.sort();
}

export function createAutoResolveInstallerAdapter(
  config: InstallerAdapterConfig,
): ExtensionInstallerPort {
  const {
    getExtension,
    downloadArchive,
    getChecksum,
    lockfilePath,
    repoDir,
    denoRuntime,
    datastoreResolver,
    repository,
    archiveCache,
  } = config;

  const separateResolvedLockfilePath = (): string | undefined => {
    const resolvedPath = config.resolvedLockfilePath?.();
    return resolvedPath === undefined ||
        resolve(resolvedPath) === resolve(lockfilePath)
      ? undefined
      : resolvedPath;
  };

  const findPinnedEntry = async (
    extensionName: string,
  ): Promise<UpstreamExtensionEntry | null> => {
    const resolvedPath = separateResolvedLockfilePath();
    if (resolvedPath === undefined) {
      const lockfileRepo = await LockfileRepository.create(lockfilePath);
      return lockfileRepo.getEntry(extensionName);
    }
    const { entries } = await readInstalledEntries(resolvedPath, lockfilePath);
    return Object.hasOwn(entries, extensionName)
      ? entries[extensionName]
      : null;
  };

  return {
    async inspectInstallation(
      extensionName: string,
    ): Promise<InstallationInspection> {
      // the lockfile is the source of truth for which files should be present,
      // written in lockstep with the file copy, so drift is an install bug;
      // truncated means listed sources are absent on disk
      //   #121's "never overwrite" guard applies) or the installed
      // bundle artifacts are excluded from the truncation check because they
      // are regenerable build output; clearing the bundle cache must not flip
      // inspection to truncated
      const entry = await findPinnedEntry(extensionName);
      if (!entry) return { state: "missing" };
      // a lockfile entry exists; carry its pinned version so progress output
      // reports the version that will actually be installed, not
      // registry-latest.
      const pulledRoot = resolvePulledExtensionsRoot(repoDir);
      const path = join(pulledRoot, extensionName);
      // pre-anchor lockfile entries may omit files; treat absent or empty as no
      // surviving legacy source.
      const files = entry.files ?? [];
      const skillDirs = recordedSkillsDirs(files);
      const existingFiles: string[] = [];
      const missing: string[] = [];
      let own: Promise<CheckoutInstallDirs | undefined> | undefined;
      for (const relPath of files) {
        // Lockfiles are repository-controlled input. Validate before statting
        // so inspection cannot probe paths outside the repository.
        assertContainedPath(relPath, repoDir);
        if (isBundleArtifactPath(relPath)) continue;
        try {
          await Deno.stat(join(repoDir, relPath));
          if (!isUnderAny(relPath, skillDirs)) existingFiles.push(relPath);
        } catch {
          own ??= sharedLockfileInstallDirs(repoDir);
          if (await hasOwnCopies(repoDir, relPath, await own)) continue;
          missing.push(relPath);
        }
      }
      try {
        const stat = await Deno.stat(path);
        if (!stat.isDirectory) {
          if (existingFiles.length > 0) {
            return { state: "legacy", paths: existingFiles };
          }
          return { state: "missing", lockedVersion: entry.version };
        }
      } catch {
        if (existingFiles.length > 0) {
          return { state: "legacy", paths: existingFiles };
        }
        return { state: "missing", lockedVersion: entry.version };
      }
      if (missing.length > 0) {
        return { state: "truncated", path, missing };
      }
      const loadFailures = repository
        ? hasFailedSourceUnder(repository, path)
        : undefined;
      return {
        state: "intact",
        path,
        installedVersion: entry.version,
        ...(loadFailures === undefined ? {} : { loadFailures }),
      };
    },

    async install(extensionName: string, extInfo: ExtensionLookupInfo) {
      // One deadline for the whole install, shared by a forced re-run
      // after a conflict, so retries inside it cannot hold the install
      // lock past EXTENSION_INSTALL_LOCK_MAX_WAIT_MS.
      const deadline = AbortSignal.timeout(AUTO_RESOLVE_INSTALL_DEADLINE_MS);
      const pinnedEntry = await findPinnedEntry(extensionName);
      const pinnedFiles = (pinnedEntry?.files ?? []).map((f) =>
        f.replaceAll("\\", "/")
      );
      const { recordedDirs } = localSkillsDirs(repoDir, pinnedEntry);
      const isRecordedSkill = (path: string) =>
        isUnderAny(path, recordedDirs) &&
        pinnedFiles.some((f) => f === path || f.startsWith(`${path}/`));
      async function runInstall(force: boolean) {
        // team-recorded dependencies count as installed, so none is reinstalled over its files or unpinned
        const resolvedPath = separateResolvedLockfilePath();
        const { ref, ctx: installCtx } = buildLocalInstallContext({
          name: extensionName,
          repoDir,
          pinnedEntry,
          teamInstalled: resolvedPath === undefined
            ? []
            : Object.keys(await readUpstreamExtensions(resolvedPath)),
          lockfileRepository: await LockfileRepository.create(lockfilePath),
          force,
          // the resolver already looked the extension up; dependencies still ask
          getExtension: (name: string) =>
            name === extensionName
              ? Promise.resolve(extInfo)
              : getExtension(name, deadline),
          downloadArchive: (name: string, version: string, channel?: string) =>
            downloadArchive(name, version, channel, deadline),
          getChecksum: (name: string, version: string, channel?: string) =>
            getChecksum(name, version, channel, deadline),
          logger,
          ...(archiveCache ? { archiveCache } : {}),
          installPolicy: await resolveExtensionInstallPolicy(repoDir),
          ...(config.getVersionDependencies
            ? { getVersionDependencies: config.getVersionDependencies }
            : {}),
        });
        return repository !== undefined
          ? await new InstallExtensionService({ denoRuntime, repository })
            .execute(ref, installCtx)
          : await installExtension(ref, installCtx);
      }

      const installed = async (
        result: InstallResult | undefined,
      ): Promise<ExtensionInstallOutcome> => {
        if (!result) return { kind: "none" };
        const records = flattenInstallResults(result).map((r) => ({
          name: r.name,
          version: r.version,
        }));
        const localRecords = config.localRecordPolicy === undefined
          ? []
          : await config.localRecordPolicy.classify(records, extensionName);
        return { kind: "installed", version: result.version, localRecords };
      };
      // Force false so installExtension raises ConflictError rather than
      // overwrite files; the catch below guards races between inspect and
      // install.
      try {
        return await installed(await runInstall(false));
      } catch (error) {
        if (error instanceof ConflictError) {
          // stale bundle output is regenerable, and a shared or pinned-entry
          // skill dir is merged into with a warning. Any other conflict means
          // real files are in the way.
          const conflicts = error.conflicts.map((p) => p.replaceAll("\\", "/"));
          const bundleConflicts = conflicts.filter(isBundleArtifactPath);
          const skillConflicts = conflicts.filter((p) =>
            isPulledSkillPath(p) || isRecordedSkill(p)
          );
          const allRetryable = conflicts.length > 0 &&
            bundleConflicts.length + skillConflicts.length === conflicts.length;
          if (allRetryable) {
            if (bundleConflicts.length > 0) {
              logger
                .warn`Auto-install of ${extensionName}: overwriting stale bundle cache (${bundleConflicts.length} file(s))`;
            }
            if (skillConflicts.length > 0) {
              logger
                .warn`Auto-install of ${extensionName}: writing into existing skill dir(s) ${
                skillConflicts.join(", ")
              }`;
            }
            return await installed(await runInstall(true));
          }
          return {
            kind: "conflict",
            version: error.replacement?.incoming.version ??
              pinnedEntry?.version ??
              extInfo.latestVersion ?? "",
            paths: conflicts,
            shares: config.localRecordPolicy?.pullShares() ?? false,
          };
        }
        throw error;
      }
    },

    // hot-load walks every pulled extension's own subtree, since there is no
    // shared directory; skipAlreadyRegistered lets new types register while
    // loaded ones stay put.
    async hotLoadModels() {
      const pulledDirs = await enumeratePulledExtensionDirs(
        lockfilePath,
        repoDir,
        "models",
      );
      if (pulledDirs.length === 0) return 0;
      const loader = new ExtensionLoader(
        denoRuntime,
        modelKindAdapter,
        repoDir,
        datastoreResolver,
        repository,
        undefined,
        createDenoInfoModuleGraphReader,
        VERSION,
      );
      const [primary, ...rest] = pulledDirs;
      const result = await loader.load(primary, {
        skipAlreadyRegistered: true,
        additionalDirs: rest,
      });

      // attach user extensions whose base type was just registered: loadModels
      // registers new bases eagerly, so ensureTypeLoaded would short-circuit
      // and the attach loop would never run. Idempotent.
      if (repository && result.loaded.length > 0) {
        const pendingBases = new Set<string>();
        for (
          const row of repository.findByKind("extension")
        ) {
          if (row.extends_type) pendingBases.add(row.extends_type);
        }
        for (const type of pendingBases) {
          if (!modelRegistry.get(type)) continue;
          await loader.attachPendingExtensionsForType(type);
        }
      }

      return result.loaded.length;
    },

    async hotLoadVaults() {
      const pulledDirs = await enumeratePulledExtensionDirs(
        lockfilePath,
        repoDir,
        "vaults",
      );
      if (pulledDirs.length === 0) return;
      const loader = new ExtensionLoader(
        denoRuntime,
        vaultKindAdapter,
        repoDir,
        datastoreResolver,
        repository,
        undefined,
        createDenoInfoModuleGraphReader,
        VERSION,
      );
      const [primary, ...rest] = pulledDirs;
      await loader.load(primary, {
        skipAlreadyRegistered: true,
        additionalDirs: rest,
      });
    },

    async hotLoadDatastores() {
      const pulledDirs = await hotLoadDatastoreDirs(
        lockfilePath,
        repoDir,
        config.datastoresOnDisk === true,
      );
      if (pulledDirs.length === 0) return;
      const loader = new ExtensionLoader(
        denoRuntime,
        datastoreKindAdapter,
        repoDir,
        undefined,
        repository,
        undefined,
        createDenoInfoModuleGraphReader,
        VERSION,
      );
      const [primary, ...rest] = pulledDirs;
      await loader.load(primary, {
        skipAlreadyRegistered: true,
        additionalDirs: rest,
      });
    },

    async hotLoadWebhooks() {
      const pulledDirs = await enumeratePulledExtensionDirs(
        lockfilePath,
        repoDir,
        "webhooks",
      );
      if (pulledDirs.length === 0) return;
      const loader = new ExtensionLoader(
        denoRuntime,
        webhookKindAdapter,
        repoDir,
        datastoreResolver,
        repository,
        undefined,
        createDenoInfoModuleGraphReader,
        VERSION,
      );
      const [primary, ...rest] = pulledDirs;
      await loader.load(primary, {
        skipAlreadyRegistered: true,
        additionalDirs: rest,
      });
    },

    async hotLoadAuditSinks() {
      const pulledDirs = await enumeratePulledExtensionDirs(
        lockfilePath,
        repoDir,
        "auditSinks",
      );
      if (pulledDirs.length === 0) return;
      const loader = new ExtensionLoader(
        denoRuntime,
        auditSinkKindAdapter,
        repoDir,
        datastoreResolver,
        repository,
        undefined,
        createDenoInfoModuleGraphReader,
        VERSION,
      );
      const [primary, ...rest] = pulledDirs;
      await loader.load(primary, {
        skipAlreadyRegistered: true,
        additionalDirs: rest,
      });
    },
    async hotLoadEventSources() {
      const pulledDirs = await enumeratePulledExtensionDirs(
        lockfilePath,
        repoDir,
        "eventSources",
      );
      if (pulledDirs.length === 0) return;
      const loader = new ExtensionLoader(
        denoRuntime,
        eventSourceKindAdapter,
        repoDir,
        datastoreResolver,
        repository,
        undefined,
        createDenoInfoModuleGraphReader,
        VERSION,
      );
      const [primary, ...rest] = pulledDirs;
      await loader.load(primary, {
        skipAlreadyRegistered: true,
        additionalDirs: rest,
      });
    },

    async withInstallLock<T>(fn: () => Promise<T>): Promise<T> {
      const lock = new FileLock(swampPath(repoDir), {
        lockKey: EXTENSION_INSTALL_LOCK_KEY,
        maxWaitMs: EXTENSION_INSTALL_LOCK_MAX_WAIT_MS,
        retryIntervalMs: EXTENSION_INSTALL_LOCK_RETRY_INTERVAL_MS,
      });
      await lock.acquire();
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    },

    async providesType(normalizedType: string): Promise<boolean> {
      await modelRegistry.ensureTypeLoaded(normalizedType);
      if (modelRegistry.has(normalizedType)) return true;
      await vaultTypeRegistry.ensureTypeLoaded(normalizedType);
      if (vaultTypeRegistry.has(normalizedType)) return true;
      await datastoreTypeRegistry.ensureTypeLoaded(normalizedType);
      if (datastoreTypeRegistry.has(normalizedType)) return true;
      await webhookTypeRegistry.ensureTypeLoaded(normalizedType);
      if (webhookTypeRegistry.has(normalizedType)) return true;
      await auditSinkTypeRegistry.ensureTypeLoaded(normalizedType);
      if (auditSinkTypeRegistry.has(normalizedType)) return true;
      await eventSourceTypeRegistry.ensureTypeLoaded(normalizedType);
      return eventSourceTypeRegistry.has(normalizedType);
    },

    // Read from the catalog, since hot-loaded types are registered without the
    // extension's name. Rows hold the symlink-resolved path, so check both.
    registeredModelCount(extensionName: string): number | undefined {
      if (!repository) return undefined;
      const pulledRoot = resolvePulledExtensionsRoot(repoDir);
      const prefixes = new Set(
        [canonicalizePath(pulledRoot), realCanonicalPath(pulledRoot)].map((
          root,
        ) => `${canonicalizePath(join(root, extensionName))}/`),
      );
      const catalog = repository.getCatalogStore();
      const types = new Set<string>();
      for (const prefix of prefixes) {
        for (const row of catalog.findBySourcePathPrefix(prefix)) {
          if (
            row.kind === "model" && row.source_path.startsWith(prefix) &&
            modelRegistry.has(row.type_normalized)
          ) {
            types.add(row.type_normalized);
          }
        }
      }
      return types.size;
    },

    findFailedLocalSource(
      typeNormalized: string,
      options?: { definesType?: boolean },
    ): FailedLocalSource | null {
      if (!repository) return null;
      const pulledRoot = resolvePulledExtensionsRoot(repoDir);
      const pulledPrefixes = [
        canonicalizePath(pulledRoot),
        realCanonicalPath(pulledRoot),
      ].map((root) => `${root}/`);
      const failed = repository.getCatalogStore().getFailedLocalSources();
      for (const row of failed) {
        if (pulledPrefixes.some((p) => row.source_path.startsWith(p))) continue;
        try {
          const source = Deno.readTextFileSync(row.source_path);
          const matches = options?.definesType
            ? definesType(source, row.kind, typeNormalized)
            : source.includes(typeNormalized);
          if (!matches) continue;
        } catch {
          // Source unreadable — skip this file
          continue;
        }
        return {
          file: repoRelativeOrAbsolute(repoDir, row.source_path),
          error: row.last_error,
          sourcePath: row.source_path,
        };
      }
      return null;
    },
  };
}

const TYPE_READERS: Readonly<
  Record<string, Pick<KindAdapter, "extractTypeFromSource">>
> = {
  model: modelKindAdapter,
  extension: modelKindAdapter,
  vault: vaultKindAdapter,
  datastore: datastoreKindAdapter,
  webhook: webhookKindAdapter,
  auditSink: auditSinkKindAdapter,
  eventSource: eventSourceKindAdapter,
};

/** an add-on names the type it extends, so it does not define it */
function definesType(source: string, kind: string, type: string): boolean {
  const read = TYPE_READERS[kind]?.extractTypeFromSource(source);
  return read !== null && read !== undefined && read.extendsType === "" &&
    read.typeNormalized === type.toLowerCase();
}

/**
 * lock serializing auto-installs across processes sharing a repository;
 * repo-wide because an install also installs dependencies another extension may
 * share.
 */
const EXTENSION_INSTALL_LOCK_KEY = ".extension-install.lock";
/**
 * Long enough for another process to download and install an extension:
 * its registry calls stop at AUTO_RESOLVE_INSTALL_DEADLINE_MS.
 */
export const EXTENSION_INSTALL_LOCK_MAX_WAIT_MS = 180_000;
const EXTENSION_INSTALL_LOCK_RETRY_INTERVAL_MS = 100;

const FAILED_SOURCE_STATES: ReadonlySet<string> = new Set([
  "BundleBuildFailed",
  "ValidationFailed",
  "EntryPointUnreadable",
]);

// rows hold the symlink-resolved path, so also try the repo's real path
function repoRelativeOrAbsolute(repoDir: string, sourcePath: string): string {
  for (const root of [repoDir, realCanonicalPath(repoDir)]) {
    const fromRoot = relative(root, sourcePath);
    if (
      fromRoot !== "" && fromRoot.split(SEPARATOR)[0] !== ".." &&
      !isAbsolute(fromRoot)
    ) {
      return fromRoot;
    }
  }
  return sourcePath;
}

/**
 * matches by path, not extension_name, since failed pulled sources can sit
 * under a placeholder identity; the trailing / keeps @x/foo from matching
 * @x/foo-bar, startsWith discards LIKE hits via _ or %
 */
function hasFailedSourceUnder(
  repository: ExtensionRepository,
  extensionDir: string,
): boolean {
  const prefix = `${canonicalizePath(extensionDir)}/`;
  return repository.getCatalogStore().findBySourcePathPrefix(prefix).some(
    (row) =>
      row.source_path.startsWith(prefix) &&
      row.state !== undefined && FAILED_SOURCE_STATES.has(row.state),
  );
}

export function createAutoResolveOutputAdapter(
  mode: OutputMode,
): AutoResolveOutputPort {
  return writingOutsideHold({
    searching(type: string) {
      renderAutoResolveSearching(type, mode);
    },
    installing(
      extension: string,
      version: string,
      description: string | undefined,
    ) {
      renderAutoResolveInstalling(extension, version, description, mode);
    },
    installed(extension: string, version: string, modelsRegistered: number) {
      renderAutoResolveInstalled(extension, version, modelsRegistered, mode);
    },
    notFound(type: string) {
      renderAutoResolveNotFound(type, mode);
    },
    networkError(type: string, error: string) {
      renderAutoResolveNetworkError(type, error, mode);
    },
    alreadyInstalledButFailed(extension: string, path: string) {
      renderAutoResolveAlreadyInstalled(extension, path, mode);
    },
    installedWithoutType(
      extension: string,
      type: string,
      installedVersion: string | undefined,
      newerVersion: string | undefined,
    ) {
      renderAutoResolveInstalledWithoutType(
        extension,
        type,
        installedVersion,
        newerVersion,
        mode,
      );
    },
    alreadyInstalledTruncated(
      extension: string,
      path: string,
      missing: string[],
    ) {
      renderAutoResolveTruncated(extension, path, missing, mode);
    },
    legacyInstallation(extension: string, paths: string[]) {
      renderAutoResolveLegacyInstallation(extension, paths, mode);
    },
    recordedLocally(record: LocalRecordInfo) {
      renderAutoResolveRecordedLocally(record, mode);
    },
    unrecorded(
      extension: string,
      version: string,
      paths: string[],
      shares: boolean,
    ) {
      renderAutoResolveUnrecorded(extension, version, paths, shares, mode);
    },
    collectiveNotTrusted(collective: string, type: string) {
      renderAutoResolveCollectiveNotTrusted(collective, type, mode);
    },
    localSourceFailed(type: string, failure: FailedLocalSource) {
      renderAutoResolveLocalSourceFailed(type, failure, mode);
    },
    noStableVersion(extension: string) {
      renderAutoResolveNoStableVersion(extension, mode);
    },
    installBusy(
      type: string,
      extension: string,
      holder: InstallLockHolder | null,
      waitedMs: number,
    ) {
      renderAutoResolveInstallBusy(type, extension, holder, waitedMs, mode);
    },
  });
}
