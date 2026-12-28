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

import { writeBundleFile } from "../domain/extensions/bundle_file.ts";
import { VERSION } from "../infrastructure/runtime/build_info.ts";
import type { SettingsReloadReport } from "./serve_settings_reload.ts";
import { dirname, isAbsolute, join, resolve } from "@std/path";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { vaultTypeRegistry } from "../domain/vaults/vault_type_registry.ts";
import { reportRegistry } from "../domain/reports/report_registry.ts";
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";
import { webhookTypeRegistry } from "../domain/webhooks/webhook_type_registry.ts";
import { auditSinkTypeRegistry } from "../domain/serve_audit/audit_sink_type_registry.ts";
import { eventSourceTypeRegistry } from "../domain/event_sources/event_source_type_registry.ts";
import type { WebhookApplyContext, WebhookUpdater } from "./webhook_reload.ts";
import { ExtensionCatalogStore } from "../infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../infrastructure/persistence/extension_repository.ts";
import { resolveMountedSourceDirs } from "../infrastructure/persistence/swamp_sources_repository.ts";
import {
  enumeratePulledDatastoreExtensionsOnDisk,
  enumeratePulledExtensionDirs,
} from "../libswamp/extensions/enumerate_pulled.ts";
import { LockfileRepository } from "../infrastructure/persistence/lockfile_repository.ts";
import {
  ReconcileFromDiskService,
  type UncataloguedPulledResult,
} from "../libswamp/extensions/reconcile_from_disk_service.ts";
import type { DenoRuntime } from "../domain/runtime/deno_runtime.ts";
import {
  detachExtensionSources,
  modelKindAdapter,
  removeAttachedExtensionsForType,
} from "../domain/extensions/model_kind_adapter.ts";
import { extensionKindToKindDir } from "../domain/extensions/source_failure_recorder.ts";
import { computeSourceFingerprint } from "../domain/extensions/bundle_freshness.ts";
import { bundleExtension } from "../domain/models/bundle.ts";
import { EmbeddedDenoRuntime } from "../infrastructure/runtime/embedded_deno_runtime.ts";
import { ExtensionLoader } from "../domain/extensions/extension_loader.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { isControlPlaneModelType } from "../domain/models/control_plane_types.ts";
import { swampPath } from "../infrastructure/persistence/paths.ts";
import {
  canonicalizePath,
  realCanonicalPath,
} from "../infrastructure/persistence/canonicalize_path.ts";
import {
  type RepoMarkerData,
  RepoMarkerRepository,
} from "../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import { getAutoResolver } from "../domain/extensions/auto_resolver_context.ts";
import { AuthRepository } from "../infrastructure/persistence/auth_repository.ts";
import { resolveTrustedCollectives } from "../libswamp/extensions/trust.ts";
import {
  managedConfigLockfilePath,
  resolvePulledExtensionsRoot,
} from "../infrastructure/persistence/paths.ts";
import { resolveModelsDir } from "../cli/resolve_models_dir.ts";
import type { ServeReloadResponse } from "./protocol.ts";
import {
  readServeConfigFile,
  SERVE_CONFIG_PATH,
  type ServeConfigFile,
  validateWebhookEntries,
} from "./serve_config.ts";
import type { TriggerOverride } from "../libswamp/workflows/scheduled_execution.ts";
import { vaultKindAdapter } from "../domain/extensions/vault_kind_adapter.ts";
import { datastoreKindAdapter } from "../domain/extensions/datastore_kind_adapter.ts";
import { reportKindAdapter } from "../domain/extensions/report_kind_adapter.ts";
import { webhookKindAdapter } from "../domain/extensions/webhook_kind_adapter.ts";
import { auditSinkKindAdapter } from "../domain/extensions/audit_sink_kind_adapter.ts";
import { eventSourceKindAdapter } from "../domain/extensions/event_source_kind_adapter.ts";
import type { KindAdapter } from "../domain/extensions/kind_adapter.ts";
import { pulledExtensionsLock } from "../infrastructure/persistence/pulled_extensions_lock.ts";
import { transitionalInstalledNames } from "../infrastructure/persistence/installed_entries.ts";
import { isExtensionBackedDatastore } from "../infrastructure/persistence/managed_config_lockfile.ts";
import {
  capturePulledTypes,
  isBuiltInType,
  isPulledTypeKind,
  type PulledTypeRef,
  type PulledTypeSnapshot,
  unregisterPulledType,
} from "./pulled_type_snapshot.ts";
import { createDenoInfoModuleGraphReader } from "../infrastructure/runtime/deno_info_module_graph_reader.ts";

const logger = getSwampLogger(["serve", "reload"]);

/**
 * an unreadable sources file logs a warning and counts as no mounts, so a
 * reload does not fail on a sources file being edited
 */
async function mountedSourceDirsForReload(
  repoDir: string,
): Promise<string[]> {
  try {
    return await resolveMountedSourceDirs(repoDir);
  } catch (err) {
    logger.warn(
      "Hot-reload: could not read .swamp-sources.yaml: {error}",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return [];
  }
}

let reloading = false;

export function isReloading(): boolean {
  return reloading;
}

let extensionMutationTail: Promise<void> = Promise.resolve();

/**
 * hot-reload and the per-run refresh of local models both rebundle sources and
 * swap registry types, so they take turns
 */
export function withExtensionMutation<T>(fn: () => Promise<T>): Promise<T> {
  const result = extensionMutationTail.then(fn, fn);
  extensionMutationTail = result.then(() => undefined, () => undefined);
  return result;
}

const pulledTypeSnapshots = new Map<string, PulledTypeSnapshot>();

/**
 * called at serve boot and again once registries load, since on an
 * extension-backed datastore the catalog repair waits for that load; each call
 * merges into the snapshot so removed extensions stay sweepable
 */
export async function seedPulledTypeSnapshot(
  repoDir: string,
  lockfilePath: string,
  pulledExtensionsRoot?: string,
): Promise<void> {
  const pulledRoot = pulledExtensionsRoot ??
    resolvePulledExtensionsRoot(repoDir);
  const lockfile = await LockfileRepository.create(lockfilePath);
  const catalog = new ExtensionCatalogStore(
    swampPath(repoDir, "_extension_catalog.db"),
  );
  try {
    const key = canonicalizePath(pulledRoot);
    const captured = capturePulledTypes(catalog, pulledRoot, [
      ...await installedPulledNames(repoDir, lockfile, lockfilePath),
    ]);
    pulledTypeSnapshots.set(
      key,
      new Map([...(pulledTypeSnapshots.get(key) ?? []), ...captured]),
    );
  } finally {
    catalog.close();
  }
}

async function installedPulledNames(
  repoDir: string,
  lockfile: LockfileRepository,
  lockfilePath: string,
): Promise<Set<string>> {
  const names = new Set(Object.keys(lockfile.getAllEntries()));
  let marker: RepoMarkerData | null = null;
  try {
    marker = await new RepoMarkerRepository().read(RepoPath.create(repoDir));
  } catch {
    // Not in a swamp repo or marker unreadable — lockfile entries only
  }
  for (
    const name of await transitionalInstalledNames(
      repoDir,
      marker,
      lockfilePath,
    )
  ) {
    names.add(name);
  }
  if (isExtensionBackedDatastore(marker)) {
    for (
      const found of await enumeratePulledDatastoreExtensionsOnDisk(
        repoDir,
        true,
      )
    ) {
      names.add(found.name);
    }
  }
  return names;
}

function pulledPrefix(pulledRoot: string, name: string): string {
  return canonicalizePath(join(pulledRoot, name) + "/");
}

async function lockfileExists(lockfilePath: string): Promise<boolean> {
  try {
    await Deno.stat(lockfilePath);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

interface SweepResult {
  installed?: ReadonlySet<string>;
  unswept: Map<string, readonly PulledTypeRef[]>;
}

async function sweepRemovedPulledExtensions(args: {
  catalog: ExtensionCatalogStore;
  lockfile: LockfileRepository;
  lockfilePath: string;
  repoDir: string;
  pulledRoot: string;
  previous: PulledTypeSnapshot | undefined;
  denoRuntime?: DenoRuntime;
}): Promise<SweepResult> {
  const { catalog, lockfile, lockfilePath, repoDir, pulledRoot, previous } =
    args;
  const keepPrevious = (): SweepResult => ({
    unswept: new Map(previous ?? []),
  });
  const repository = new ExtensionRepository({
    catalog,
    lockfileRepository: lockfile,
    repoRoot: repoDir,
    mountedSourceDirs: await mountedSourceDirsForReload(repoDir),
  });
  let installed: Set<string>;
  const candidates = new Set<string>();
  try {
    // a missing lockfile reads as no entries and would sweep every extension;
    // removing the last one leaves an empty file, so missing means a sync in
    // progress: wait for the next poll
    if (!await lockfileExists(lockfilePath)) {
      logger.debug(
        "Hot-reload: extension lockfile {path} is missing, skipping the removed-extension sweep",
        { path: lockfilePath },
      );
      return keepPrevious();
    }
    installed = await installedPulledNames(repoDir, lockfile, lockfilePath);
    for (const name of previous?.keys() ?? []) {
      if (!installed.has(name)) candidates.add(name);
    }
    // by location, not origin: without the local manifest identity the
    // repository reports every name outside @local/ as pulled, including
    // manifest-named locals and source mounts
    for (const extension of repository.loadAll()) {
      if (installed.has(extension.name)) continue;
      const prefix = pulledPrefix(pulledRoot, extension.name);
      for (const source of extension.sources.values()) {
        if (source.id.canonicalPath.startsWith(prefix)) {
          candidates.add(extension.name);
          break;
        }
      }
    }
  } catch (err) {
    logger.warn(
      "Hot-reload: could not look for removed extensions: {error}",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return keepPrevious();
  }

  const unswept = new Map<string, readonly PulledTypeRef[]>();
  for (const name of candidates) {
    const prefix = pulledPrefix(pulledRoot, name);
    let refs: PulledTypeRef[] = [...(previous?.get(name) ?? [])];
    try {
      const removed = await pulledExtensionsLock.withLock(repoDir, async () => {
        // An install that landed since the check above wins.
        if (!await lockfileExists(lockfilePath)) return false;
        await lockfile.refresh();
        const nowInstalled = await installedPulledNames(
          repoDir,
          lockfile,
          lockfilePath,
        );
        if (nowInstalled.has(name)) return false;
        // only rows under this extension's pulled dir: an aggregate of the same
        // name can also own local or source-mounted sources
        refs = [
          ...refs,
          ...(capturePulledTypes(catalog, pulledRoot, [name]).get(name) ??
            []),
        ];
        catalog.removeBySourcePrefix(prefix);
        return true;
      });
      if (!removed) continue;

      const unregistered = new Set<string>();
      const extendedTypes = new Set<string>();
      for (const ref of refs) {
        if (ref.kind === "extension") {
          extendedTypes.add(ref.type);
          continue;
        }
        const key = `${ref.kind}\0${ref.type}`;
        if (unregistered.has(key)) continue;
        // Another extension or a local source still provides this type.
        if (catalog.findAllByType(ref.type, ref.kind).length > 0) continue;
        // a built-in type stays registered
        if (!unregisterPulledType({ kind: ref.kind, type: ref.type })) {
          continue;
        }
        unregistered.add(key);
      }
      await detachRemovedAddOns({
        extendedTypes,
        prefixes: [prefix, pulledPrefix(realCanonicalPath(pulledRoot), name)],
        loader: () =>
          new ExtensionLoader(
            args.denoRuntime ?? new EmbeddedDenoRuntime(),
            modelKindAdapter,
            repoDir,
            undefined,
            repository,
            undefined,
            createDenoInfoModuleGraphReader,
            VERSION,
          ),
      });
      if (unregistered.size > 0) {
        logger.info(
          "Hot-reload: unregistered {count} type(s) of removed extension {extension}",
          { count: unregistered.size, extension: name },
        );
      } else {
        logger.debug(
          "Hot-reload: removed extension {extension} left no types to unregister",
          { extension: name },
        );
      }
    } catch (err) {
      // refs includes types read from rows this attempt already retired, so the
      // retry can still find them
      unswept.set(name, refs);
      logger.warn(
        "Hot-reload: failed to unregister removed extension {extension}, retrying on the next reload: {error}",
        {
          extension: name,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }
  return { installed, unswept };
}

/**
 * a built-in or local base type is never re-registered by the reload, so detach
 * the removed add-on's members; the attach pass still runs so a retry restores
 * an add-on the removed one displaced
 */
async function detachRemovedAddOns(args: {
  extendedTypes: ReadonlySet<string>;
  prefixes: readonly string[];
  loader: () => ExtensionLoader;
}): Promise<void> {
  if (args.extendedTypes.size === 0) return;
  const isRemoved = (sourcePath: string) =>
    args.prefixes.some((prefix) => sourcePath.startsWith(prefix));
  const loader = args.loader();
  // the removed rows are gone, so a lifecycle they attached no longer refuses
  loader.refreshLifecycleAttachers();
  for (const type of args.extendedTypes) {
    detachExtensionSources(type, isRemoved);
    if (!modelRegistry.get(type)) continue;
    await loader.attachPendingExtensionsForType(type);
  }
}

/**
 * failures are logged, never thrown: one bad add-on must not stop the reload.
 * Attaching is idempotent per source and fingerprint; lazy targets attach on
 * load and control-plane types are never extended.
 */
async function attachPulledAddOns(args: {
  catalog: ExtensionCatalogStore;
  lockfile: LockfileRepository;
  repoDir: string;
  pulledRoot: string;
  names: readonly string[];
  denoRuntime?: DenoRuntime;
}): Promise<void> {
  // rows carry the symlink-resolved source path, which differs from the
  // configured root when the repo sits under a symlink, so look under both
  // spellings
  const roots = new Set([
    args.pulledRoot,
    realCanonicalPath(args.pulledRoot),
  ]);
  const targets = new Set<string>();
  for (const name of args.names) {
    for (const root of roots) {
      for (
        const row of args.catalog.findBySourcePathPrefix(
          pulledPrefix(root, name),
        )
      ) {
        if (row.kind === "extension" && row.extends_type) {
          targets.add(row.extends_type);
        }
      }
    }
  }
  if (args.names.length === 0) return;
  const loader = new ExtensionLoader(
    args.denoRuntime ?? new EmbeddedDenoRuntime(),
    modelKindAdapter,
    args.repoDir,
    undefined,
    new ExtensionRepository({
      catalog: args.catalog,
      lockfileRepository: args.lockfile,
      repoRoot: args.repoDir,
      mountedSourceDirs: await mountedSourceDirsForReload(args.repoDir),
    }),
    undefined,
    createDenoInfoModuleGraphReader,
    VERSION,
  );
  // before attaching: a new add-on that fails to load still refuses its target
  loader.refreshLifecycleAttachers();
  // a list attacher's row names only its first type; every listed type the
  // catalog now expects it to attach to is attached too
  const prefixes = args.names.flatMap((name) =>
    [...roots].map((root) => pulledPrefix(root, name))
  );
  for (const attacher of modelRegistry.allExpectedLifecycleAttachers()) {
    const paths = [attacher.sourcePath, attacher.catalogSourcePath ?? ""];
    if (paths.some((p) => prefixes.some((prefix) => p.startsWith(prefix)))) {
      targets.add(attacher.type);
    }
  }
  for (const type of targets) {
    if (isControlPlaneModelType(type) || !modelRegistry.get(type)) continue;
    try {
      await loader.attachPendingExtensionsForType(type);
    } catch (err) {
      logger.warn(
        "Hot-reload: failed to attach pulled add-ons to {type}: {error}",
        {
          type,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }
}

/** failures are logged, never thrown: one bad extension must not stop the reload */
async function catalogueUncataloguedPulled(args: {
  catalog: ExtensionCatalogStore;
  lockfile: LockfileRepository;
  names: readonly string[];
  repoDir: string;
  pulledRoot: string;
  denoRuntime: DenoRuntime;
}): Promise<void> {
  const reconciler = new ReconcileFromDiskService({
    denoRuntime: args.denoRuntime,
    repository: new ExtensionRepository({
      catalog: args.catalog,
      lockfileRepository: args.lockfile,
      repoRoot: args.repoDir,
      mountedSourceDirs: await mountedSourceDirsForReload(args.repoDir),
    }),
    lockfileRepository: args.lockfile,
    repoDir: args.repoDir,
    pulledExtensionsRoot: args.pulledRoot,
  });
  let results: UncataloguedPulledResult[];
  try {
    // the prefix check is a cheap pre-filter; the service's own criterion
    // decides, so an extension with rows under another root is not re-sent on
    // every reload
    const names = reconciler.selectUncataloguedPulled(args.names);
    if (names.length === 0) return;
    results = await reconciler.reconcileUncataloguedPulled(names);
  } catch (err) {
    logger.warn(
      "Hot-reload: failed to catalogue new pulled extensions: {error}",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return;
  }
  for (const result of results) {
    if (result.status === "catalogued") {
      logger.info(
        "Hot-reload: catalogued pulled extension {extension} ({count} source(s))",
        { extension: result.name, count: result.transitions.length },
      );
    } else if (result.status === "failed") {
      logger.warn(
        "Hot-reload: failed to catalogue pulled extension {extension}: {error}",
        {
          extension: result.name,
          error: result.error instanceof Error
            ? result.error.message
            : String(result.error),
        },
      );
    }
  }
}

export async function reloadPulledExtensions(
  repoDir: string,
  lockfilePath: string,
  pulledExtensionsRoot?: string,
  denoRuntimeOverride?: DenoRuntime,
): Promise<number> {
  const catalogDbPath = swampPath(repoDir, "_extension_catalog.db");

  const catalog = new ExtensionCatalogStore(catalogDbPath);
  try {
    const lockfile = await LockfileRepository.create(lockfilePath);
    const entries = lockfile.getAllEntries();

    const pulledRoot = pulledExtensionsRoot ??
      resolvePulledExtensionsRoot(repoDir);
    const snapshotKey = canonicalizePath(pulledRoot);
    const previous = pulledTypeSnapshots.get(snapshotKey);
    const swept = await sweepRemovedPulledExtensions({
      catalog,
      lockfile,
      lockfilePath,
      repoDir,
      pulledRoot,
      previous,
      denoRuntime: denoRuntimeOverride,
    });

    const rebundled = new Set<string>();
    let denoRuntime: DenoRuntime | undefined = denoRuntimeOverride;
    let denoPath: string | undefined;

    const uncatalogued = Object.keys(entries).filter((extName) =>
      catalog.findBySourcePathPrefix(
        canonicalizePath(join(pulledRoot, extName) + "/"),
      ).length === 0
    );
    if (uncatalogued.length > 0) {
      denoRuntime ??= new EmbeddedDenoRuntime();
      await catalogueUncataloguedPulled({
        catalog,
        lockfile,
        names: uncatalogued,
        repoDir,
        pulledRoot,
        denoRuntime,
      });
    }

    for (const [extName] of Object.entries(entries)) {
      const sourcePrefix = canonicalizePath(
        join(pulledRoot, extName) + "/",
      );
      const allRows = catalog.findBySourcePathPrefix(sourcePrefix);
      for (const row of allRows) {
        if (
          !row.source_path || !row.bundle_path ||
          rebundled.has(row.source_path)
        ) continue;
        // a deleted source has nothing to re-bundle; its row is dropped when
        // the type is next loaded
        if (await sourceIsMissing(row.source_path)) continue;
        try {
          const kindDir = extensionKindToKindDir(
            row.kind as Parameters<typeof extensionKindToKindDir>[0],
          );
          const baseDir = join(pulledRoot, extName, kindDir);
          const currentFp = await computeSourceFingerprint(
            row.source_path,
            baseDir,
            catalog,
          );
          if (currentFp === row.source_fingerprint) continue;
          if (!denoRuntime) {
            denoRuntime = new EmbeddedDenoRuntime();
          }
          if (!denoPath) {
            denoPath = await denoRuntime.ensureDeno();
          }
          // pulled source never reads the consumer's Deno config
          const js = await bundleExtension(row.source_path, denoPath, {
            env: denoRuntime.getDenoEnv(),
            noConfig: true,
          });
          await Deno.mkdir(dirname(row.bundle_path), { recursive: true });
          await writeBundleFile(row.bundle_path, js);
          catalog.updateSourceFingerprint(row.source_path, currentFp);
          rebundled.add(row.source_path);
        } catch (err) {
          logger.warn(
            "Hot-reload: failed to re-bundle {path}, keeping old bundle: {error}",
            {
              path: row.source_path,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }
    }

    let reloadedCount = 0;
    for (const [name] of Object.entries(entries)) {
      const sourcePrefix = canonicalizePath(
        join(pulledRoot, name) + "/",
      );
      const rows = catalog.findBySourcePathPrefix(sourcePrefix);
      if (rows.length === 0) continue;

      for (const row of rows) {
        if (!row.type_normalized) continue;
        try {
          // a pulled type never replaces a built-in of the same name, or
          // invalidating would drop the built-in; inside the try so a malformed
          // row type fails only this row
          if (
            isPulledTypeKind(row.kind) &&
            isBuiltInType({ kind: row.kind, type: row.type_normalized })
          ) {
            logger.warn(
              "Hot-reload: extension {extension} declares built-in {kind} type {type}, keeping the built-in",
              { extension: name, kind: row.kind, type: row.type_normalized },
            );
            continue;
          }
          const kind = row.kind;

          if (kind === "model") {
            modelRegistry.invalidateType(row.type_normalized);
            removeAttachedExtensionsForType(row.type_normalized);
            modelRegistry.registerLazy({
              type: ModelType.create(row.type_normalized),
              bundlePath: row.bundle_path,
              sourcePath: row.source_path,
              version: row.version,
              sourceFingerprint: row.source_fingerprint,
              extensionName: row.extension_name || undefined,
            });
            await modelRegistry.ensureTypeLoaded(row.type_normalized);
            reloadedCount++;
          } else if (kind === "vault") {
            vaultTypeRegistry.invalidateType(row.type_normalized);
            vaultTypeRegistry.registerLazy({
              type: row.type_normalized,
              bundlePath: row.bundle_path,
              sourcePath: row.source_path,
              version: row.version,
            });
            await vaultTypeRegistry.ensureTypeLoaded(row.type_normalized);
            reloadedCount++;
          } else if (kind === "datastore") {
            datastoreTypeRegistry.invalidateType(row.type_normalized);
            datastoreTypeRegistry.registerLazy({
              type: row.type_normalized,
              bundlePath: row.bundle_path,
              sourcePath: row.source_path,
              version: row.version,
            });
            await datastoreTypeRegistry.ensureTypeLoaded(row.type_normalized);
            reloadedCount++;
          } else if (kind === "report") {
            reportRegistry.invalidateType(row.type_normalized);
            reportRegistry.registerLazy({
              type: row.type_normalized,
              bundlePath: row.bundle_path,
              sourcePath: row.source_path,
              version: row.version,
            });
            await reportRegistry.ensureTypeLoaded(row.type_normalized);
            reloadedCount++;
          } else if (kind === "webhook") {
            webhookTypeRegistry.invalidateType(row.type_normalized);
            webhookTypeRegistry.registerLazy({
              type: row.type_normalized,
              bundlePath: row.bundle_path,
              sourcePath: row.source_path,
              version: row.version,
            });
            await webhookTypeRegistry.ensureTypeLoaded(row.type_normalized);
            reloadedCount++;
          } else if (kind === "auditSink") {
            auditSinkTypeRegistry.invalidateType(row.type_normalized);
            auditSinkTypeRegistry.registerLazy({
              type: row.type_normalized,
              bundlePath: row.bundle_path,
              sourcePath: row.source_path,
              version: row.version,
            });
            await auditSinkTypeRegistry.ensureTypeLoaded(row.type_normalized);
            reloadedCount++;
          } else if (kind === "eventSource") {
            eventSourceTypeRegistry.invalidateType(row.type_normalized);
            eventSourceTypeRegistry.registerLazy({
              type: row.type_normalized,
              bundlePath: row.bundle_path,
              sourcePath: row.source_path,
              version: row.version,
            });
            await eventSourceTypeRegistry.ensureTypeLoaded(row.type_normalized);
            reloadedCount++;
          }
        } catch (err) {
          logger.warn(
            "Failed to reload type {type} from {extension}: {error}",
            {
              type: row.type_normalized,
              extension: name,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }
    }

    await attachPulledAddOns({
      catalog,
      lockfile,
      repoDir,
      pulledRoot,
      names: Object.keys(entries),
      denoRuntime,
    });

    // re-read: an extension installed during this reload must be in the
    // snapshot, or an rm before the next reload would miss its types
    const installedNow = await lockfile.refresh()
      .then(() => installedPulledNames(repoDir, lockfile, lockfilePath))
      .catch(() => swept.installed ?? new Set(Object.keys(entries)));
    const next = capturePulledTypes(catalog, pulledRoot, [...installedNow]);
    for (const [name, refs] of swept.unswept) {
      if (refs.length > 0 && !next.has(name)) next.set(name, [...refs]);
    }
    pulledTypeSnapshots.set(snapshotKey, next);
    return reloadedCount;
  } finally {
    catalog.close();
  }
}

export async function loadTrustedCollectives(
  repoDir: string,
): Promise<string[]> {
  const markerRepo = new RepoMarkerRepository();
  const marker = await markerRepo.read(RepoPath.create(repoDir));

  let authCollectives: string[] | undefined;
  try {
    const authRepo = new AuthRepository();
    const creds = await authRepo.load();
    authCollectives = creds?.collectives;
  } catch {
    // Auth file unreadable — continue without membership collectives
  }

  return resolveTrustedCollectives(marker, authCollectives);
}

export async function reloadTrustedCollectives(
  repoDir: string,
): Promise<string[]> {
  const collectives = await loadTrustedCollectives(repoDir);
  const resolver = getAutoResolver();
  if (resolver) {
    resolver.updateAllowedCollectives(collectives);
  }
  return collectives;
}

export async function resolveLockfilePath(
  repoDir: string,
  datastoreResolver?:
    import("../domain/datastore/datastore_path_resolver.ts").DatastorePathResolver,
): Promise<string> {
  let marker: RepoMarkerData | null = null;
  try {
    const markerRepo = new RepoMarkerRepository();
    marker = await markerRepo.read(RepoPath.create(repoDir));
  } catch {
    // Not in a swamp repo or marker unreadable — use default paths
  }
  if (marker?.datastore?.managedConfig) {
    if (datastoreResolver) {
      const configBase = datastoreResolver.resolvePath("config");
      return join(configBase, "upstream_extensions.json");
    }
    return managedConfigLockfilePath(repoDir);
  }
  const modelsDir = resolveModelsDir(marker);
  return join(
    isAbsolute(modelsDir) ? modelsDir : resolve(repoDir, modelsDir),
    "upstream_extensions.json",
  );
}

export interface ServeReloadOptions {
  triggerOverrideUpdater?: (
    overrides: ReadonlyMap<string, TriggerOverride>,
  ) => Promise<number>;
  workflowReloader?: () => Promise<number>;
  extensionDiscoverer?: () => Promise<number>;
  webhookUpdater?: WebhookUpdater;
  /** what started this reload, for the webhook route audit */
  webhookContext?: WebhookApplyContext;
  /** receives the refreshed trust list before the webhook routes are parsed */
  trustedCollectivesUpdater?: (collectives: readonly string[]) => void;
  configPath?: string;
  /**
   * validates the file as startup does and applies the settings reload can;
   * a throw leaves every setting, trigger and webhook as it was
   */
  settingsReloader?: (context: WebhookApplyContext) => Promise<{
    readonly config: ServeConfigFile | null;
    /** read again after followUp, which can take a setting out of applied */
    readonly report: SettingsReloadReport;
    /** async work after commit; returns a warning per step that failed */
    readonly followUp?: () => Promise<string[]>;
  }>;
  /**
   * rebuilds the audit sinks, from the file this reload validated when there
   * is one (undefined: read it); returns how many are in force
   */
  auditSinkReloader?: (
    config: ServeConfigFile | null | undefined,
  ) => Promise<number>;
  /**
   * makes the running event sources those of the settings now in force; last,
   * so it finds the reloaded types, trust list, workflows and settings
   */
  eventSourceReloader?: () => Promise<
    { readonly active?: number; readonly warnings: readonly string[] }
  >;
  /** called once the reload has ended, failed or not; it must not throw or block */
  onReloaded?: () => void;
}

export const RELOAD_IN_PROGRESS_ERROR = "Reload already in progress";

export type ExtensionReloadStatus = "ok" | "failed" | "busy";

export interface ExtensionReloadResult {
  status: ExtensionReloadStatus;
  errors: readonly string[];
}

export function serveReloadStatus(
  result: ServeReloadResponse,
): ExtensionReloadStatus {
  if (result.success) return "ok";
  return result.errors.includes(RELOAD_IN_PROGRESS_ERROR) ? "busy" : "failed";
}

let inFlightReload: Promise<ServeReloadResponse> | null = null;

/**
 * cleared as soon as its turn comes, so a change made after it started queues
 * another reload rather than sharing one that may have read the old files
 */
let queuedReload: Promise<ServeReloadResponse> | null = null;

/**
 * never answers busy: while a reload runs it waits, then reloads again since
 * the running one may have read files before the change; callers arriving while
 * one is queued share it
 */
export function reloadAfterExtensionChange(
  repoDir: string,
  lockfilePath: string,
  options?: ServeReloadOptions,
): Promise<ServeReloadResponse> {
  if (queuedReload) return queuedReload;
  const running = inFlightReload;
  if (!running) return performServeReload(repoDir, lockfilePath, options);
  const queued: Promise<ServeReloadResponse> = running
    .then(() => {}, () => {})
    .then(() => {
      if (queuedReload === queued) queuedReload = null;
      return reloadAfterExtensionChange(repoDir, lockfilePath, options);
    });
  queuedReload = queued;
  return queued;
}

export function performServeReload(
  repoDir: string,
  lockfilePath: string,
  options?: ServeReloadOptions,
  pulledExtensionsRoot?: string,
): Promise<ServeReloadResponse> {
  if (reloading) {
    return Promise.resolve({
      success: false,
      reloadedCount: 0,
      errors: [RELOAD_IN_PROGRESS_ERROR],
    });
  }
  const run = runServeReload(
    repoDir,
    lockfilePath,
    options,
    pulledExtensionsRoot,
  ).finally(() => {
    if (inFlightReload === run) inFlightReload = null;
    options?.onReloaded?.();
  });
  inFlightReload = run;
  return run;
}

async function runServeReload(
  repoDir: string,
  lockfilePath: string,
  options?: ServeReloadOptions,
  pulledExtensionsRoot?: string,
): Promise<ServeReloadResponse> {
  reloading = true;
  const errors: string[] = [];
  let reloadedCount = 0;
  let triggerOverridesChanged = 0;
  let workflowsReloaded = 0;
  let webhooksReloaded = 0;
  const warnings: string[] = [];
  let localRefreshFailed = false;
  let localReloaded = 0;

  try {
    // forced: an unchanged file listing proves nothing when a separate CLI
    // indexed the source into SQLite or serve's last pass failed to bundle it
    try {
      localReloaded = await modelRegistry.refreshSources(
        withExtensionMutation,
        { force: true },
      );
    } catch (err) {
      localRefreshFailed = true;
      errors.push(
        "Failed to refresh local behaviors: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    reloadedCount = localReloaded +
      await withExtensionMutation(() =>
        reloadPulledExtensions(
          repoDir,
          lockfilePath,
          pulledExtensionsRoot,
        )
      );

    if (options?.extensionDiscoverer) {
      const discover = options.extensionDiscoverer;
      try {
        const discovered = await withExtensionMutation(discover);
        reloadedCount += discovered;
      } catch (err) {
        errors.push(
          "Failed to discover new extensions: " +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    try {
      const collectives = await reloadTrustedCollectives(repoDir);
      options?.trustedCollectivesUpdater?.(collectives);
    } catch (err) {
      errors.push(
        "Failed to refresh trust list: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }

    if (options?.workflowReloader) {
      try {
        workflowsReloaded = await options.workflowReloader();
      } catch (err) {
        errors.push(
          "Failed to reload workflows: " +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    let configReadFailed = false;
    let configRejected = false;
    let settings: SettingsReloadReport | undefined;
    let config: ServeConfigFile | null = null;
    let followUp: (() => Promise<string[]>) | undefined;
    let settingsOutcome:
      | { readonly report: SettingsReloadReport }
      | undefined;
    if (options?.settingsReloader) {
      try {
        const reloaded = await options.settingsReloader(
          options.webhookContext ?? { trigger: "reload" },
        );
        config = reloaded.config;
        settingsOutcome = reloaded;
        settings = reloaded.report;
        followUp = reloaded.followUp;
      } catch (err) {
        errors.push(
          "Serve config not applied, nothing changed: " +
            (err instanceof Error ? err.message : String(err)),
        );
        configReadFailed = true;
        configRejected = true;
      }
    } else if (options?.triggerOverrideUpdater || options?.webhookUpdater) {
      config = await readServeConfigFile(repoDir, options?.configPath).catch(
        (err: unknown) => {
          errors.push(
            "Failed to read serve config: " +
              (err instanceof Error ? err.message : String(err)),
          );
          configReadFailed = true;
          return null;
        },
      );
    }

    if (options?.triggerOverrideUpdater && !configReadFailed) {
      try {
        const overrides = new Map<string, TriggerOverride>(
          config?.triggers ? Object.entries(config.triggers) : [],
        );
        triggerOverridesChanged = await options.triggerOverrideUpdater(
          overrides,
        );
      } catch (err) {
        errors.push(
          "Failed to reload trigger overrides: " +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    if (options?.webhookUpdater && !configReadFailed) {
      try {
        // a refusal skips the updater, so the previous route table stays
        const entries = validateWebhookEntries(
          config?.webhooks,
          options?.configPath ?? join(repoDir, SERVE_CONFIG_PATH),
        );
        const webhookResult = await options.webhookUpdater(
          entries,
          options.webhookContext,
        );
        webhooksReloaded = webhookResult.changed;
        for (const warning of webhookResult.warnings) warnings.push(warning);
        for (const error of webhookResult.errors) errors.push(error);
      } catch (err) {
        errors.push(
          "Failed to reload webhook config: " +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    if (followUp) {
      for (const warning of await followUp()) warnings.push(warning);
      // a setting whose follow-up failed is no longer reported as applied
      settings = settingsOutcome?.report ?? settings;
    }

    let auditSinks: number | undefined;
    if (options?.auditSinkReloader && !configReadFailed) {
      try {
        auditSinks = await options.auditSinkReloader(
          options.settingsReloader ? config : undefined,
        );
      } catch (err) {
        errors.push(
          "Audit sinks not reloaded, keeping the existing ones: " +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    let eventSources: number | undefined;
    if (options?.eventSourceReloader && !configReadFailed) {
      try {
        const reloaded = await options.eventSourceReloader();
        eventSources = reloaded.active;
        for (const warning of reloaded.warnings) warnings.push(warning);
      } catch (err) {
        errors.push(
          "Failed to reload event sources: " +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    return {
      success: !localRefreshFailed,
      ...(localRefreshFailed ? { localRefreshFailed: true } : {}),
      reloadedCount,
      triggerOverridesChanged,
      workflowsReloaded,
      webhooksReloaded,
      ...(auditSinks !== undefined ? { auditSinks } : {}),
      ...(eventSources !== undefined ? { eventSources } : {}),
      ...(settings ? { settings } : {}),
      ...(configRejected ? { configRejected: true } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      errors,
    };
  } catch (err) {
    return {
      success: false,
      reloadedCount: 0,
      errors: [
        "Hot-reload failed: " +
        (err instanceof Error ? err.message : String(err)),
      ],
    };
  } finally {
    reloading = false;
  }
}

export interface ExtensionDiscoveryDeps {
  lockfilePath: string;
  repoDir: string;
  pulledExtensionsRoot?: string;
  denoRuntime?: DenoRuntime;
}

/**
 * reloadPulledExtensions just re-registered exactly these, so discovery skips
 * them; model add-on rows are left out so those files keep the full load
 */
export function collectRegisteredPulledSources(
  catalog: ExtensionCatalogStore,
  pulledRoot: string,
  extensionNames: readonly string[],
  adapter: KindAdapter,
): Set<string> {
  const paths = new Set<string>();
  for (const name of extensionNames) {
    const prefix = canonicalizePath(join(pulledRoot, name) + "/");
    for (const row of catalog.findBySourcePathPrefix(prefix)) {
      if (row.kind !== adapter.kind || !row.type_normalized) continue;
      if (!adapter.hasType(row.type_normalized)) continue;
      paths.add(canonicalizePath(row.source_path));
    }
  }
  return paths;
}

export function createExtensionDiscoverer(
  deps: ExtensionDiscoveryDeps,
): () => Promise<number> {
  return async () => {
    const { lockfilePath, repoDir, pulledExtensionsRoot } = deps;
    const denoRuntime = deps.denoRuntime ?? new EmbeddedDenoRuntime();
    const pulledRoot = pulledExtensionsRoot ??
      resolvePulledExtensionsRoot(repoDir);
    const extensionNames = Object.keys(
      (await LockfileRepository.create(lockfilePath)).getAllEntries(),
    );
    let discovered = 0;

    const kinds: Array<
      {
        type: Parameters<typeof enumeratePulledExtensionDirs>[2];
        adapter: KindAdapter;
      }
    > = [
      { type: "models", adapter: modelKindAdapter },
      { type: "vaults", adapter: vaultKindAdapter },
      { type: "datastores", adapter: datastoreKindAdapter },
      { type: "reports", adapter: reportKindAdapter },
      { type: "webhooks", adapter: webhookKindAdapter },
      { type: "auditSinks", adapter: auditSinkKindAdapter },
      { type: "eventSources", adapter: eventSourceKindAdapter },
    ];

    const catalog = new ExtensionCatalogStore(
      swampPath(repoDir, "_extension_catalog.db"),
    );
    try {
      for (const { type, adapter } of kinds) {
        const dirs = await enumeratePulledExtensionDirs(
          lockfilePath,
          repoDir,
          type,
          pulledExtensionsRoot,
        );
        if (dirs.length === 0) continue;

        const loader = new ExtensionLoader(
          denoRuntime,
          adapter,
          repoDir,
          undefined,
          undefined,
          undefined,
          createDenoInfoModuleGraphReader,
          VERSION,
        );
        const [primary, ...rest] = dirs;
        const result = await loader.load(primary, {
          skipAlreadyRegistered: true,
          additionalDirs: rest,
          skipSourcePaths: collectRegisteredPulledSources(
            catalog,
            pulledRoot,
            extensionNames,
            adapter,
          ),
        });
        discovered += result.loaded.length;
      }
    } finally {
      catalog.close();
    }

    return discovered;
  };
}

async function sourceIsMissing(sourcePath: string): Promise<boolean> {
  try {
    await Deno.stat(sourcePath);
    return false;
  } catch (error) {
    return error instanceof Deno.errors.NotFound;
  }
}
