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

import { Command } from "@cliffy/command";
import { ensureDir, walk } from "@std/fs";
import { dirname, join, resolve } from "@std/path";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  datastoreNamespaceMigrate,
  INFRASTRUCTURE_FILES,
} from "../../libswamp/datastores/namespace_migrate.ts";
import { datastoreNamespaceSet } from "../../libswamp/datastores/namespace_set.ts";
import { datastoreNamespaceUnset } from "../../libswamp/datastores/namespace_unset.ts";
import {
  createNamespaceMigrateRenderer,
} from "../../presentation/renderers/datastore_namespace_migrate.ts";
import {
  createNamespaceSetRenderer,
} from "../../presentation/renderers/datastore_namespace_set.ts";
import {
  createNamespaceUnsetRenderer,
} from "../../presentation/renderers/datastore_namespace_unset.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { resolveDatastoreForRepo } from "../repo_context.ts";
import { datastoreBasePath } from "../resolve_datastore.ts";
import {
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import {
  catalogDbPath,
  createCatalogStore,
} from "../../infrastructure/persistence/repository_factory.ts";
import {
  listNamespaceManifests,
  removeNamespaceManifest,
  writeNamespaceManifest,
} from "../../infrastructure/persistence/namespace_manifest.ts";
import { basename } from "@std/path";
import {
  type CustomDatastoreConfig,
  type DatastoreConfig,
  getDatastoreDirectories,
  isCustomDatastoreConfig,
} from "../../domain/datastore/datastore_config.ts";
import type { DatastoreProvider } from "../../domain/datastore/datastore_provider.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { UserError } from "../../domain/errors.ts";
import {
  compareFiles,
  dirContents,
  dirHasFiles,
  findFileCollisions,
  mergeDirInto,
  removeCatalogFiles,
} from "../../infrastructure/persistence/directory_merge.ts";
import { requireFullV3Recovery } from "../../infrastructure/datastore_v3/v3_catalog.ts";
import type { DatastoreEngine } from "../../domain/datastore/datastore_format.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/**
 * v3 commits are recorded per namespace, so moving a checkout to another would
 * leave every commit it made behind.
 */
export function refuseNamespaceChangeOnV3(
  engine: DatastoreEngine,
  config: DatastoreConfig,
): void {
  if (engine === "v3") {
    const setup = isCustomDatastoreConfig(config)
      ? `swamp datastore setup extension ${config.type} --config '...' ` +
        "--format 3"
      : "swamp datastore setup filesystem --path <dir> --format 3";
    throw new UserError(
      "Changing the namespace of a v3 datastore is not supported yet: its " +
        "commits are recorded per namespace. To use a namespace, run " +
        `\`swamp datastore namespace set <name>\` before \`${setup}\`.`,
    );
  }
}

export const datastoreNamespaceSetCommand = new Command()
  .description("Assign a namespace to this repository")
  .example("Set namespace", "swamp datastore namespace set infra")
  .arguments("<slug:string>")
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .action(async function (options: AnyOptions, slug: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "datastore",
      "namespace",
      "set",
    ]);
    cliCtx.logger.debug("Executing datastore namespace set command");

    const repoDir = resolveRepoDir(options.repoDir);
    const { datastoreConfig, marker, engine } = await resolveDatastoreForRepo(
      repoDir,
    );
    refuseNamespaceChangeOnV3(engine, datastoreConfig);
    const dsBasePath = datastoreBasePath(datastoreConfig);
    const markerRepo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(repoDir);
    const repoId = marker?.repoId ?? crypto.randomUUID();

    let supportsRegistration = true;
    let resolvedProvider: DatastoreProvider | undefined;
    if (isCustomDatastoreConfig(datastoreConfig)) {
      await datastoreTypeRegistry.ensureLoaded();
      await datastoreTypeRegistry.ensureTypeLoaded(datastoreConfig.type);
      const typeInfo = datastoreTypeRegistry.get(datastoreConfig.type);
      resolvedProvider = typeInfo?.createProvider?.(datastoreConfig.config);
      supportsRegistration = !!resolvedProvider?.registerNamespace;
    }

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const deps = {
      getDatastorePath: () => dsBasePath,
      getCurrentNamespace: () => datastoreConfig.namespace,
      getDatastoreDirectories: () => getDatastoreDirectories(datastoreConfig),
      supportsRegistration,
      listNamespaces: async () => {
        if (resolvedProvider?.listNamespaces) {
          const slugs = await resolvedProvider.listNamespaces(
            (datastoreConfig as CustomDatastoreConfig).datastorePath,
          );
          const cachePath =
            (datastoreConfig as CustomDatastoreConfig).cachePath;
          if (cachePath) {
            const manifests = await listNamespaceManifests(cachePath);
            const bySlug = new Map(
              manifests.map((m) => [m.namespace, m.repoId]),
            );
            return slugs.map((ns) => ({
              namespace: ns,
              repoId: bySlug.get(ns) ?? "",
            }));
          }
          return slugs.map((ns) => ({ namespace: ns, repoId: "" }));
        }
        const manifests = await listNamespaceManifests(dsBasePath);
        return manifests.map((m) => ({
          namespace: m.namespace,
          repoId: m.repoId,
        }));
      },
      registerNamespace: async (namespace: string, rId: string) => {
        if (resolvedProvider?.registerNamespace) {
          await resolvedProvider.registerNamespace(
            (datastoreConfig as CustomDatastoreConfig).datastorePath,
            namespace,
            rId,
          );
          // materialize the manifest into the local cache so push's orphan
          // detection sees a local counterpart and does not delete the remote
          // copy.
          const cachePath =
            (datastoreConfig as CustomDatastoreConfig).cachePath;
          if (cachePath) {
            await writeNamespaceManifest(cachePath, namespace, rId);
          }
          return;
        }
        await writeNamespaceManifest(dsBasePath, namespace, rId);
      },
      updateMarkerNamespace: async (namespace: string) => {
        const current = await markerRepo.read(repoPath);
        if (!current) {
          throw new UserError(
            "Cannot update namespace: .swamp.yaml marker not found.",
          );
        }
        current.datastore = current.datastore ??
          { type: "filesystem", path: join(repoDir, ".swamp") };
        current.datastore.namespace = namespace;
        await markerRepo.write(repoPath, current);
      },
      getRepoId: () => repoId,
    };

    const renderer = createNamespaceSetRenderer(cliCtx.outputMode);
    await consumeStream(
      datastoreNamespaceSet(ctx, deps, { slug }),
      renderer.handlers(),
    );
  });

export const datastoreNamespaceUnsetCommand = new Command()
  .description("Remove namespace from this repository")
  .example("Unset namespace", "swamp datastore namespace unset")
  .example(
    "Unset and reverse-migrate data",
    "swamp datastore namespace unset --migrate --confirm",
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "--migrate",
    "Also reverse-migrate data back to un-namespaced layout",
  )
  .option(
    "-y, --yes",
    "Execute the migration (required with --migrate, ignored otherwise)",
  )
  .option(
    "--confirm",
    "Execute the migration (alias for --yes)",
  )
  .action(async function (options: AnyOptions) {
    const cliCtx = createContext(options as GlobalOptions, [
      "datastore",
      "namespace",
      "unset",
    ]);
    cliCtx.logger.debug("Executing datastore namespace unset command");

    const repoDir = resolveRepoDir(options.repoDir);
    const { datastoreConfig, engine } = await resolveDatastoreForRepo(repoDir);
    refuseNamespaceChangeOnV3(engine, datastoreConfig);
    const dsBasePath = isCustomDatastoreConfig(datastoreConfig) &&
        datastoreConfig.cachePath
      ? datastoreConfig.cachePath
      : datastoreBasePath(datastoreConfig);
    const markerRepo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(repoDir);

    let unsetProvider: DatastoreProvider | undefined;
    if (isCustomDatastoreConfig(datastoreConfig)) {
      await datastoreTypeRegistry.ensureLoaded();
      await datastoreTypeRegistry.ensureTypeLoaded(datastoreConfig.type);
      const typeInfo = datastoreTypeRegistry.get(datastoreConfig.type);
      unsetProvider = typeInfo?.createProvider?.(datastoreConfig.config);
    }

    if (options.migrate) {
      const savedNamespace = datastoreConfig.namespace;
      if (!savedNamespace) {
        throw new UserError(
          "No namespace is configured. Nothing to unset or migrate.",
        );
      }

      const namespaces = unsetProvider?.listNamespaces
        ? await unsetProvider.listNamespaces(
          (datastoreConfig as CustomDatastoreConfig).datastorePath,
        )
        : (await listNamespaceManifests(dsBasePath)).map((m) => m.namespace);

      if (namespaces.length > 1) {
        throw new UserError(
          `Cannot unset namespace: datastore contains ${namespaces.length} namespaces ` +
            `(${
              namespaces.join(", ")
            }). Unsetting is only allowed when a single namespace exists.`,
        );
      }

      const ctx = createLibSwampContext({ logger: cliCtx.logger });
      const migrateDeps = buildMigrateDeps(
        repoDir,
        dsBasePath,
        datastoreConfig,
        savedNamespace,
        unsetProvider,
      );

      const migrateRenderer = createNamespaceMigrateRenderer(
        cliCtx.outputMode,
      );
      await consumeStream(
        datastoreNamespaceMigrate(ctx, migrateDeps, {
          confirm: !!options.yes || !!options.confirm,
          reverse: true,
        }),
        migrateRenderer.handlers(),
      );

      if (options.yes || options.confirm) {
        const current = await markerRepo.read(repoPath);
        if (current?.datastore) {
          delete current.datastore.namespace;
          await markerRepo.write(repoPath, current);
        }
      }

      return;
    }

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const deps = {
      getCurrentNamespace: () => datastoreConfig.namespace,
      listNamespaces: async () => {
        if (unsetProvider?.listNamespaces) {
          return await unsetProvider.listNamespaces(
            (datastoreConfig as CustomDatastoreConfig).datastorePath,
          );
        }
        const manifests = await listNamespaceManifests(dsBasePath);
        return manifests.map((m) => m.namespace);
      },
      removeMarkerNamespace: async () => {
        const current = await markerRepo.read(repoPath);
        if (current?.datastore) {
          delete current.datastore.namespace;
          await markerRepo.write(repoPath, current);
        }
      },
    };

    const renderer = createNamespaceUnsetRenderer(cliCtx.outputMode);
    await consumeStream(
      datastoreNamespaceUnset(ctx, deps),
      renderer.handlers(),
    );
  });

async function dirSize(
  path: string,
  ignore: (name: string) => boolean = () => false,
): Promise<{ fileCount: number; totalBytes: number }> {
  let fileCount = 0;
  let totalBytes = 0;
  try {
    for await (
      const entry of walk(path, { includeFiles: true, includeDirs: false })
    ) {
      if (ignore(entry.name)) continue;
      fileCount++;
      try {
        const stat = await Deno.stat(entry.path);
        totalBytes += stat.size;
      } catch {
        // Skip files that can't be stat'd
      }
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      return { fileCount: 0, totalBytes: 0 };
    }
    throw e;
  }
  return { fileCount, totalBytes };
}

function realPathOf(path: string): string {
  try {
    return Deno.realPathSync(path);
  } catch {
    return resolve(path);
  }
}

function buildMigrateDeps(
  repoDir: string,
  dsBasePath: string,
  datastoreConfig: DatastoreConfig,
  namespace: string,
  provider: DatastoreProvider | undefined,
): Parameters<typeof datastoreNamespaceMigrate>[1] {
  const isExtension = isCustomDatastoreConfig(datastoreConfig);
  let catalogStore: ReturnType<typeof createCatalogStore> | null = null;

  return {
    getDatastorePath: () => dsBasePath,
    getNamespace: () => namespace,
    getDatastoreDirectories: () => getDatastoreDirectories(datastoreConfig),
    dirExists: async (path: string) => {
      try {
        const stat = await Deno.stat(path);
        return stat.isDirectory;
      } catch {
        return false;
      }
    },
    dirHasDataFiles: async (path: string) => {
      try {
        const stat = await Deno.stat(path);
        if (!stat.isDirectory) return false;
      } catch {
        return false;
      }
      for await (const entry of Deno.readDir(path)) {
        if (!INFRASTRUCTURE_FILES.has(basename(entry.name))) return true;
      }
      return false;
    },
    dirContents: (path: string) => dirContents(path),
    isCheckoutLocal: !isExtension &&
      realPathOf(dsBasePath) === realPathOf(swampPath(repoDir)),
    dirHasFiles: async (path, ignore) => {
      try {
        return await dirHasFiles(path, ignore);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      }
    },
    dirSize,
    // flagged first, so a move never happens unflagged
    renameDir: async (source: string, destination: string) => {
      requireFullV3Recovery(repoDir);
      await Deno.rename(source, destination);
    },
    findFileCollisions,
    compareFiles: (a: string, b: string) => compareFiles(a, b),
    removeFile: (path: string) => Deno.remove(path),
    mergeDirInto: (source, destination, leave) => {
      requireFullV3Recovery(repoDir);
      return mergeDirInto(source, destination, leave);
    },
    ensureDir: (path: string) => ensureDir(path),
    removeOrphanedCatalogFiles: (namespaceDataDir: string) =>
      removeCatalogFiles(namespaceDataDir, dirname(catalogDbPath(repoDir))),
    invalidateCatalog: () => {
      catalogStore = createCatalogStore(repoDir);
      try {
        catalogStore.invalidate({ rowsMoved: true });
      } finally {
        catalogStore.close();
      }
    },
    markDirtyBulk: async () => {
      if (!provider?.createSyncService) return;
      const customConfig = datastoreConfig as CustomDatastoreConfig;
      const syncService = provider.createSyncService(
        repoDir,
        customConfig.cachePath ?? customConfig.datastorePath,
      );
      await syncService.markDirty();
    },
    removeNamespaceManifest: (ns: string) =>
      removeNamespaceManifest(dsBasePath, ns),
    listLocalNamespaces: async () => {
      const manifests = await listNamespaceManifests(dsBasePath);
      return manifests.map((m) => m.namespace);
    },
    isExtensionDatastore: isExtension,
  };
}

export const datastoreNamespaceMigrateCommand = new Command()
  .description("Migrate data to namespaced layout (use --reverse to undo)")
  .example(
    "Preview migration",
    "swamp datastore namespace migrate",
  )
  .example(
    "Execute migration",
    "swamp datastore namespace migrate --confirm",
  )
  .example(
    "Reverse migration (namespaced → solo)",
    "swamp datastore namespace migrate --reverse --confirm",
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "-y, --yes",
    "Execute the migration (without this flag, only a preview is shown)",
  )
  .option(
    "--confirm",
    "Execute the migration (alias for --yes)",
  )
  .option(
    "--reverse",
    "Reverse-migrate from namespaced layout back to solo layout",
  )
  .action(async function (options: AnyOptions) {
    const cliCtx = createContext(options as GlobalOptions, [
      "datastore",
      "namespace",
      "migrate",
    ]);
    cliCtx.logger.debug("Executing datastore namespace migrate command");

    const repoDir = resolveRepoDir(options.repoDir);
    const { datastoreConfig, engine } = await resolveDatastoreForRepo(repoDir);
    refuseNamespaceChangeOnV3(engine, datastoreConfig);
    const dsBasePath = isCustomDatastoreConfig(datastoreConfig) &&
        datastoreConfig.cachePath
      ? datastoreConfig.cachePath
      : datastoreBasePath(datastoreConfig);
    const namespace = datastoreConfig.namespace;

    if (!namespace) {
      throw new UserError(
        "No namespace is configured. Run 'swamp datastore namespace set <slug>' first.",
      );
    }

    let migrateProvider: DatastoreProvider | undefined;
    if (isCustomDatastoreConfig(datastoreConfig)) {
      await datastoreTypeRegistry.ensureLoaded();
      await datastoreTypeRegistry.ensureTypeLoaded(datastoreConfig.type);
      const typeInfo = datastoreTypeRegistry.get(datastoreConfig.type);
      migrateProvider = typeInfo?.createProvider?.(datastoreConfig.config);
    }

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const deps = buildMigrateDeps(
      repoDir,
      dsBasePath,
      datastoreConfig,
      namespace,
      migrateProvider,
    );

    const renderer = createNamespaceMigrateRenderer(cliCtx.outputMode);
    await consumeStream(
      datastoreNamespaceMigrate(ctx, deps, {
        confirm: !!options.yes || !!options.confirm,
        reverse: !!options.reverse,
      }),
      renderer.handlers(),
    );
  });
