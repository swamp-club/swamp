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

import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import {
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import { UserError } from "../domain/errors.ts";
import {
  flushDatastoreSyncNamed,
  getRegisteredLockKeys,
  GLOBAL_LOCK_KEY,
  registerDatastoreSyncNamed,
} from "../infrastructure/persistence/datastore_sync_coordinator.ts";
import type { ExtensionWorkflowRepository } from "../infrastructure/persistence/extension_workflow_repository.ts";
import { isExtensionBackedDatastore } from "../infrastructure/persistence/managed_config_lockfile.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  type RootUnitOfWork,
  runInRootUnitOfWork,
} from "../infrastructure/persistence/repo_unit_of_work.ts";
import {
  createRepoPendingLockfileStore,
  createRootLockfileSync,
  LockfilePublishWiringError,
  type LockfileTransaction,
  type ManagedLockfileLock,
  ManagedLockfileTransaction,
} from "../libswamp/extensions/managed_lockfile_transaction.ts";
import { createDatastoreLock } from "../infrastructure/persistence/datastore_global_lock.ts";
import type { RepoMarkerData } from "../infrastructure/persistence/repo_marker_repository.ts";
import {
  buildMarkDirtyHook,
  type ManagedLockfileWrite,
  refreshExtensionWorkflowDirs,
  requireInitializedRepoUnlocked,
} from "./repo_context.ts";
import { runCommandInRootUnit } from "./command_root_unit.ts";
import {
  pushBoundOf,
  pushNamespace,
  pushNamespaceCounted,
} from "../infrastructure/persistence/push_paths.ts";
import { datastoreBlockEngine } from "../infrastructure/persistence/datastore_format_guard.ts";
import { createV3LockfileSync } from "../infrastructure/datastore_v3/v3_lockfile_sync.ts";
import {
  findMissingPulledExtensions,
  findStalePulledExtensions,
  readInstalledEntries,
} from "../infrastructure/persistence/installed_entries.ts";
import {
  extensionInstall,
  type ExtensionInstallData,
} from "../libswamp/extensions/install.ts";
import { consumeStream } from "../libswamp/stream.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import { LockfilePublishRefusedError } from "../domain/extensions/lockfile_publish_refused_error.ts";
import { createExtensionInstallDeps } from "./create_extension_install_deps.ts";

/**
 * the local write is kept; the message names the retry, which is swamp
 * extension install for a lockfile change because a plain push would publish a
 * stale copy
 */
export class ManagedConfigUnpublishedError extends UserError {
  constructor(
    cause: unknown,
    retryAdvice = "Run 'swamp datastore sync --push' to publish it.",
    summary = "The change is saved locally but was not published to the " +
      "datastore",
  ) {
    const reason = (cause instanceof Error ? cause.message : String(cause))
      .replace(/\.+$/, "");
    super(
      `${summary}: ${reason}. ${retryAdvice}`,
      "managed_config_unpublished",
    );
    this.name = "ManagedConfigUnpublishedError";
    this.cause = cause;
  }
}

function toUnpublishedError(error: unknown): ManagedConfigUnpublishedError {
  return error instanceof ManagedConfigUnpublishedError
    ? error
    : new ManagedConfigUnpublishedError(error);
}

export async function pushManagedConfigChanges(
  syncService: DatastoreSyncService | undefined,
  datastoreConfig: DatastoreConfig,
  marker: RepoMarkerData | null,
): Promise<void> {
  if (!syncService) return;
  if (marker?.datastore?.managedConfig !== true) return;

  const namespace = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;
  try {
    await syncService.markDirty();
    await pushNamespace(syncService, namespace, pushBoundOf(datastoreConfig));
  } catch (error) {
    throw toUnpublishedError(error);
  }
}

export async function stageManagedConfigChanges(
  root: RootUnitOfWork,
  reason: string,
): Promise<void> {
  try {
    await root.stage({ kind: "bulk", reason });
  } catch (error) {
    throw toUnpublishedError(error);
  }
}

export async function publishManagedConfigChanges(
  syncService: DatastoreSyncService,
  datastoreConfig: DatastoreConfig,
): Promise<void> {
  const namespace = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;
  try {
    await pushNamespace(syncService, namespace, pushBoundOf(datastoreConfig));
  } catch (error) {
    throw toUnpublishedError(error);
  }
}

export async function runManagedConfigMutation<T>(
  repoContext: Pick<RepositoryContext, "markDirty">,
  syncService: DatastoreSyncService | undefined,
  datastoreConfig: DatastoreConfig,
  marker: RepoMarkerData | null,
  reason: string,
  mutate: () => Promise<T>,
  options: { readonly outputOnlyOnSuccess?: boolean } = {},
): Promise<T> {
  const publishes = syncService !== undefined &&
    marker?.datastore?.managedConfig === true;
  return await runCommandInRootUnit(
    repoContext,
    {
      push: publishes
        ? () => publishManagedConfigChanges(syncService, datastoreConfig)
        : undefined,
      pushWhen: "completed",
      ...(options.outputOnlyOnSuccess === true
        ? { outputOnlyOnSuccess: true }
        : {}),
    },
    async (root) => {
      const value = await mutate();
      if (publishes) await stageManagedConfigChanges(root, reason);
      return value;
    },
  );
}

/** only a repo with managedConfig turns a completed mutation's failed push into ManagedConfigUnpublishedError */
export function managedConfigPushFailure(
  error: unknown,
  mutated: boolean,
  marker: RepoMarkerData | null,
): unknown {
  return mutated && marker?.datastore?.managedConfig === true
    ? toUnpublishedError(error)
    : error;
}

/**
 * after a completed mutation a failed release throws
 * ManagedConfigUnpublishedError; otherwise the error goes to onCleanupError so
 * it cannot replace one already propagating
 */
export function reportManagedConfigCleanupError(
  error: unknown,
  mutated: boolean,
  marker: RepoMarkerData | null,
  onCleanupError: (error: unknown) => void,
): void {
  const failure = managedConfigPushFailure(error, mutated, marker);
  if (failure !== error) throw failure;
  onCleanupError(error);
}

/**
 * the change is refused: making it on a stale lockfile would publish over other
 * checkouts' entries
 */
export class ManagedLockfileUnavailableError extends UserError {
  constructor(cause: unknown) {
    const reason = (cause instanceof Error ? cause.message : String(cause))
      .replace(/\.+$/, "");
    super(
      "Could not fetch the extension lockfile from the datastore, so no " +
        `extension was changed: ${reason}. ` +
        "Check that the datastore is reachable and retry.",
      "managed_lockfile_unavailable",
    );
    this.name = "ManagedLockfileUnavailableError";
    this.cause = cause;
  }
}

const HELD_LOCK: ManagedLockfileLock = {
  acquire: () => Promise.resolve(),
  release: () => Promise.resolve(),
};

export interface ManagedLockfileTransactionDeps {
  syncService: DatastoreSyncService;
  datastoreConfig: DatastoreConfig;
  repoDir: string;
  lockfilePath: string;
  lock: ManagedLockfileLock;
}

/**
 * the root is per run, not per command: extension commands resolve the
 * datastore on first lockfile use, and some never make one. a failed publish
 * records the change in .swamp/ for the next transaction to replay
 */
export function buildManagedLockfileTransaction(
  deps: ManagedLockfileTransactionDeps,
): ManagedLockfileTransaction {
  const { syncService, datastoreConfig, repoDir, lockfilePath } = deps;
  const cachePath = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.cachePath
    : undefined;
  if (!isCustomDatastoreConfig(datastoreConfig) || !cachePath) {
    throw new ManagedLockfileUnavailableError(
      `the ${datastoreConfig.type} datastore has no local cache`,
    );
  }
  const namespace = datastoreConfig.namespace;
  // One hook for the root and the publish: the publish finds its root by
  // hook identity.
  const markDirty = buildMarkDirtyHook(syncService, cachePath, repoDir);
  const sync = createRootLockfileSync({
    syncService,
    namespace,
    timeoutMs: resolveSyncTimeoutMs(datastoreConfig),
    lockfilePath,
    markDirty,
  });
  return new ManagedLockfileTransaction({
    lockfilePath,
    inRoot: (fn) =>
      runInRootUnitOfWork(
        { markDirty },
        {
          flush: undefined,
          checkpoint: ({ signal }) =>
            pushNamespaceCounted(syncService, namespace, signal),
        },
        () => fn(),
      ),
    lock: {
      // an unreachable datastore fails here, before anything is downloaded;
      // errors that explain themselves (lock timeout, misconfigured datastore)
      // pass through
      acquire: async () => {
        try {
          await deps.lock.acquire();
        } catch (error) {
          if (error instanceof UserError) throw error;
          throw new ManagedLockfileUnavailableError(error);
        }
      },
      release: () => deps.lock.release(),
    },
    onWarning: warnOfLockfile,
    sync: {
      hydrate: async () => {
        try {
          await sync.hydrate();
        } catch (error) {
          throw new ManagedLockfileUnavailableError(error);
        }
      },
      publish: async (options) => {
        try {
          await sync.publish(options);
        } catch (error) {
          // A wiring mistake, not an unpublished change: no retry advice.
          if (error instanceof LockfilePublishWiringError) throw error;
          // Only an earlier command's change was being published: this
          // command changed nothing, and must not read as if it had.
          throw options.earlierChangeOnly
            ? new ManagedConfigUnpublishedError(
              error,
              "Run 'swamp extension install' to publish the earlier change " +
                "once the datastore accepts it, then run this command again.",
              "An earlier extension lockfile change is still not published " +
                "to the datastore, so this command did not change the " +
                "lockfile",
            )
            : new ManagedConfigUnpublishedError(
              error,
              "Run 'swamp extension install' to publish it: it fetches the " +
                "datastore's lockfile and replays the change onto it.",
            );
        }
      },
    },
    pending: createRepoPendingLockfileStore(repoDir),
  });
}

/**
 * undefined when the lockfile is not shared through a datastore. the datastore
 * resolves on first use and the held-global-lock check runs when built, so a
 * transaction must not outlive its command
 */
export function createManagedLockfileTransaction(
  repoDir: string,
  marker: RepoMarkerData | null,
  write: ManagedLockfileWrite,
): LockfileTransaction | undefined {
  if (write.publish && isV3ManagedConfigDatastore(repoDir, marker)) {
    return lazyLockfileTransaction(write.lockfilePath, async () => {
      const resolved = await requireInitializedRepoUnlocked({
        repoDir,
        outputMode: "log",
      });
      return buildV3ManagedLockfileTransaction(
        resolved.repoContext,
        resolved.repoDir,
        write.lockfilePath,
        resolved.datastoreResolver.resolvePath("config"),
        resolved.datastoreConfig,
      );
    });
  }
  if (!write.publish || !isExtensionBackedDatastore(marker)) return undefined;

  return lazyLockfileTransaction(write.lockfilePath, async () => {
    let resolved: Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;
    try {
      resolved = await requireInitializedRepoUnlocked({
        repoDir,
        outputMode: "log",
      });
    } catch (error) {
      // Nothing has changed yet: say so, as a failed lock or fetch does.
      if (error instanceof UserError) throw error;
      throw new ManagedLockfileUnavailableError(error);
    }
    const { syncService, datastoreConfig, repoDir: resolvedRepoDir } = resolved;
    if (!syncService) {
      throw new ManagedLockfileUnavailableError(
        `the ${datastoreConfig.type} datastore has no sync service`,
      );
    }
    return buildManagedLockfileTransaction({
      syncService,
      datastoreConfig,
      repoDir: resolvedRepoDir,
      lockfilePath: write.lockfilePath,
      lock: getRegisteredLockKeys().includes(GLOBAL_LOCK_KEY)
        ? HELD_LOCK
        : coordinatedGlobalLock(datastoreConfig),
    });
  });
}

function isV3ManagedConfigDatastore(
  repoDir: string,
  marker: RepoMarkerData | null,
): boolean {
  return marker?.datastore?.managedConfig === true &&
    datastoreBlockEngine(repoDir, marker.datastore) === "v3";
}

function warnOfLockfile(message: string, error?: unknown): void {
  const logger = getSwampLogger(["cli", "managed-config"]);
  // the message can carry serve's own text, which must not read as a placeholder
  const text = message.replaceAll("{", "{{").replaceAll("}", "}}");
  if (error === undefined) {
    logger.warn(text);
  } else {
    logger.warn(`${text}: {error}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** the writer lock the repo context holds stands in for the global lock */
export function buildV3ManagedLockfileTransaction(
  repoContext: RepositoryContext,
  repoDir: string,
  lockfilePath: string,
  configBase: string,
  datastoreConfig: DatastoreConfig,
): ManagedLockfileTransaction {
  const markDirty = repoContext.markDirty;
  if (markDirty === undefined || repoContext.commitLog === undefined) {
    throw new ManagedLockfileUnavailableError(
      "the datastore's managed config is v3, but the repository did not open as v3",
    );
  }
  const sync = createV3LockfileSync({
    markDirty,
    lockfilePath,
    configBase,
    commitLog: repoContext.commitLog,
  });
  // one flag for all runs: a command makes its lockfile changes one at a time
  let refused = false;
  return new ManagedLockfileTransaction({
    lockfilePath,
    inRoot: (fn) => {
      refused = false;
      return runInRootUnitOfWork(
        repoContext,
        {
          flush: undefined,
          checkpoint: () => Promise.resolve(),
          // committing at the end would send the refused change again
          commitLog: { disposition: () => refused ? "discard" : "commit" },
        },
        () => fn(),
      );
    },
    // The global lock serialises lockfile changes, as on v2, unless this
    // command already holds it.
    lock: getRegisteredLockKeys().includes(GLOBAL_LOCK_KEY)
      ? HELD_LOCK
      : coordinatedGlobalLock(datastoreConfig),
    onWarning: warnOfLockfile,
    sync: {
      hydrate: () => sync.hydrate(),
      publish: async (options) => {
        try {
          await sync.publish(options);
        } catch (error) {
          refused = error instanceof LockfilePublishRefusedError;
          throw error;
        }
      },
    },
    pending: createRepoPendingLockfileStore(repoDir),
  });
}

const MANAGED_LOCKFILE_LOCK_KEY = "__managed_lockfile__";

/**
 * held through the sync coordinator so its SIGINT handler releases it: Ctrl-C
 * mid-transaction must not leave other checkouts waiting out the lock TTL
 */
function coordinatedGlobalLock(config: DatastoreConfig): ManagedLockfileLock {
  return {
    acquire: async () =>
      await registerDatastoreSyncNamed(MANAGED_LOCKFILE_LOCK_KEY, {
        lock: await createDatastoreLock(config),
        label: config.type,
        namespace: isCustomDatastoreConfig(config)
          ? config.namespace
          : undefined,
        // Only extension-backed datastores reach this lock, and those are
        // always shareable.
        slowLockScope: { scope: { kind: "global" }, shareable: true },
      }),
    release: () => flushDatastoreSyncNamed(MANAGED_LOCKFILE_LOCK_KEY),
  };
}

function lazyLockfileTransaction(
  lockfilePath: string,
  build: () => Promise<LockfileTransaction>,
): LockfileTransaction {
  let built: Promise<LockfileTransaction> | undefined;
  // A failed build is not kept: the next change, say the next extension
  // in a restore loop, tries again rather than repeating one transient
  // failure.
  const transaction = () =>
    built ??= build().catch((error) => {
      built = undefined;
      throw error;
    });
  return {
    lockfilePath,
    run: async (fn) => await (await transaction()).run(fn),
    refresh: async () => await (await transaction()).refresh(),
  };
}

export interface PullManagedConfigAtBootDeps {
  /** absent on v3, which caught up when the repo opened */
  syncService: Pick<DatastoreSyncService, "pullChanged"> | undefined;
  namespace?: string;
  catalogInvalidate: () => void;
  extensionWorkflowRepo:
    | Pick<ExtensionWorkflowRepository, "updateAdditionalDirs">
    | null;
  repoDir: string;
  lockfilePath: string;
  pulledExtensionsRoot?: string;
  restoreMissingExtensions?: () => Promise<void>;
}

/**
 * pulled workflow dirs are re-enumerated after the pull because the repo
 * context was created before it; type registries load lazily, workflows are the
 * one kind enumerated eagerly
 */
export async function pullManagedConfigAtBoot(
  deps: PullManagedConfigAtBootDeps,
): Promise<void> {
  if (deps.syncService) {
    await deps.syncService.pullChanged({
      subdirs: ["config", "auto-definitions"],
      namespace: deps.namespace,
    });
    deps.catalogInvalidate();
  }
  if (deps.restoreMissingExtensions) {
    await deps.restoreMissingExtensions();
    deps.catalogInvalidate();
  }
  if (deps.extensionWorkflowRepo) {
    await refreshExtensionWorkflowDirs(
      deps.extensionWorkflowRepo,
      deps.repoDir,
      deps.lockfilePath,
      deps.pulledExtensionsRoot,
    );
  }
}

export interface RestorePinnedExtensionsDeps {
  repoDir: string;
  lockfilePath: string;
  localLockfilePath: string | undefined;
  install: (
    names: ReadonlySet<string>,
    signal?: AbortSignal,
  ) => Promise<ExtensionInstallData>;
  signal?: AbortSignal;
  /** false when the caller reports the returned failures itself */
  logFailures?: boolean;
  /** what a failure message tells the reader to do; defaults to the boot remedy */
  remedy?: string;
}

export const POLLER_RESTORE_REMEDY =
  "The config poller retries it, up to three times for this lockfile version; restarting this node also fetches it.";

export interface PinnedRestoreResult {
  tried: string[];
  /** one message per extension that did not restore, naming it and the remedy */
  failures: string[];
}

// team entries with nothing on disk or another version's manifest; a partial
// tree of the pinned version is left alone, as it may hold local edits
export async function restorePinnedExtensions(
  deps: RestorePinnedExtensionsDeps,
): Promise<PinnedRestoreResult> {
  const logger = getSwampLogger(["serve", "extension", "restore"]);
  let names: string[];
  try {
    const installed = await readInstalledEntries(
      deps.lockfilePath,
      deps.localLockfilePath,
    );
    const missing = await findMissingPulledExtensions(
      deps.repoDir,
      installed,
      deps.localLockfilePath,
    );
    const stale = findStalePulledExtensions(deps.repoDir, installed);
    names = [
      ...new Set([
        ...missing
          .filter((m) => m.state === "absent" && !m.autoResolved)
          .map((m) => m.name),
        ...stale.filter((s) => !s.autoResolved).map((s) => s.name),
      ]),
    ];
  } catch (error) {
    logger.warn`Cannot check pulled extensions to restore: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return { tried: [], failures: [] };
  }
  if (names.length === 0) return { tried: [], failures: [] };

  logger
    .info`Restoring ${names.length} pinned extension(s) missing on disk or at another version: ${
    names.join(", ")
  }`;
  const remedy = deps.remedy ??
    "Run 'swamp extension install --server <url>' to retry.";
  let data: ExtensionInstallData;
  try {
    data = await deps.install(new Set(names), deps.signal);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (deps.logFailures !== false) {
      logger.warn`Could not restore pinned extensions ${
        names.join(", ")
      }: ${reason}. ${remedy}`;
    }
    return {
      tried: names,
      failures: [
        `Could not restore pinned extensions ${
          names.join(", ")
        }: ${reason}. ${remedy}`,
      ],
    };
  }
  const restored = data.entries.filter((e) => e.status !== "failed").length;
  if (restored > 0) {
    logger.info`Restored ${restored} pinned extension(s)`;
  }
  const failures: string[] = [];
  for (const entry of data.entries) {
    if (entry.status === "failed") {
      const reason = entry.error ?? "unknown error";
      if (deps.logFailures !== false) {
        logger
          .warn`Could not restore ${entry.name}@${entry.version}: ${reason}. ${remedy}`;
      }
      failures.push(
        `Could not restore ${entry.name}@${entry.version}: ${reason}. ${remedy}`,
      );
    }
  }
  return { tried: names, failures };
}

// boot waits for the restore before it listens: a lookup or checksum unanswered
// for this long ends it; a download, which may run long, has its own timeout
export const PINNED_RESTORE_REQUEST_MS = 20_000;

/** no lockfile transaction: it takes no global lock or writer lease and publishes nothing */
export function createPinnedExtensionInstaller(
  repoDir: string,
  lockfilePath: string,
  requestMs = PINNED_RESTORE_REQUEST_MS,
): (
  names: ReadonlySet<string>,
  signal?: AbortSignal,
) => Promise<ExtensionInstallData> {
  return async (names, signal) => {
    const logger = getSwampLogger(["serve", "extension", "restore"]);
    const stalled = new AbortController();
    let timedOut = false;
    const stop = () => stalled.abort();
    if (signal?.aborted) stalled.abort();
    signal?.addEventListener("abort", stop, { once: true });
    const timed = async <T>(request: () => Promise<T>): Promise<T> => {
      const timer = setTimeout(() => {
        timedOut = true;
        stalled.abort();
      }, requestMs);
      try {
        return await request();
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      return await installPinned(
        repoDir,
        lockfilePath,
        names,
        stalled.signal,
        timed,
      );
    } finally {
      signal?.removeEventListener("abort", stop);
      if (timedOut) {
        logger
          .warn`Stopped restoring pinned extensions: a registry request went unanswered for ${requestMs} ms, so serve goes on without the rest`;
      }
    }
  };
}

async function installPinned(
  repoDir: string,
  lockfilePath: string,
  names: ReadonlySet<string>,
  signal: AbortSignal,
  timed: <T>(request: () => Promise<T>) => Promise<T>,
): Promise<ExtensionInstallData> {
  const logger = getSwampLogger(["serve", "extension", "restore"]);
  const deps = await createExtensionInstallDeps(repoDir, logger, {
    lockfilePath,
    signal,
  });
  const createInstallContext = deps.createInstallContext;
  deps.createInstallContext = async (name, version) => {
    const ctx = await createInstallContext(name, version);
    return {
      ...ctx,
      getExtension: (n) => timed(() => ctx.getExtension(n)),
      getChecksum: (n, v, ch) => timed(() => ctx.getChecksum(n, v, ch)),
    };
  };
  let result: ExtensionInstallData | undefined;
  await consumeStream(
    extensionInstall(createLibSwampContext({ logger }), {
      ...deps,
      refreshFromDatastore: false,
      onlyNames: names,
      keepLockfileEntries: true,
    }),
    {
      resolving: () => {},
      installing: () => {},
      migrating: () => {},
      "orphans-pruned": () => {},
      completed: (e) => {
        result = e.data;
      },
      error: (e) => {
        throw e.error;
      },
    },
  );
  return result ?? {
    entries: [],
    installed: 0,
    migrated: 0,
    upToDate: 0,
    failed: 0,
  };
}
