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

import { ExtensionPullReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import type { Logger } from "@logtape/logtape";
import { relative } from "@std/path";
import type { DenoRuntime } from "../../domain/runtime/deno_runtime.ts";
import { EmbeddedDenoRuntime } from "../../infrastructure/runtime/embedded_deno_runtime.ts";
import { ExtensionRepository } from "../../infrastructure/persistence/extension_repository.ts";
import { readLocalManifestIdentity } from "../../infrastructure/persistence/local_manifest_reader.ts";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { transitionalLocalLockfilePath } from "../../infrastructure/persistence/installed_entries.ts";
import { resolveMountedSourceDirs } from "../../infrastructure/persistence/swamp_sources_repository.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  requireRepoMarker,
  resolveManagedLockfileForWrite,
} from "../repo_context.ts";
import { createExtensionRegistryLookup } from "../extension_registry_lookup.ts";
import { createManagedLockfileTransaction } from "../managed_config_sync.ts";
import { UserError } from "../../domain/errors.ts";
import { parseExtensionVersionArgument } from "../../domain/extensions/extension_version_argument.ts";
import { resolveUniqueLocalSkillsDirs } from "../../domain/repo/skill_dirs.ts";
import { loadIdentity } from "../load_identity.ts";
import {
  ConflictError,
  createExtensionPullDeps,
  extensionPull,
  type ExtensionPullDeps,
  type ExtensionRegistryInfo,
  type InstallResult,
  type PullResult,
  resolveServerUrl,
  validateExtensionName,
} from "../../libswamp/extensions/pull.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDependencyUpgrader,
  createExtensionUpdateDeps,
} from "../../libswamp/extensions/update.ts";
import {
  type ConfirmUpgradeConflict,
  createUpgradeInstaller,
} from "../../libswamp/extensions/upgrade_extension_service.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import type { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { warnLegacyExtensionLayout } from "../../libswamp/extensions/layout.ts";
import { withManagedLockfileTransaction } from "../../libswamp/extensions/managed_lockfile_transaction.ts";
import {
  createExtensionPullRenderer,
  type ExtensionPullRenderer,
  renderClearedLocalEntries,
  renderExtensionPullCancelled,
  renderLocalEditsOverwriteWarning,
} from "../../presentation/renderers/extension_pull.ts";
import {
  clearAfterPull,
  findLocalEditsBeforePull,
} from "../../libswamp/extensions/clear_superseded_local_entries.ts";
import { ReleaseChannel } from "../../domain/extensions/release_channel.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  serverReloadCommand,
  withRemoteOptions,
} from "../remote_run.ts";
import { renderServerExtensionChange } from "../../presentation/output/server_extension_change_output.ts";
import type { ExtensionPullResponse } from "../../serve/protocol.ts";

export {
  ConflictError,
  createInstallContext,
  detectConflicts,
  type ExtensionRef,
  type ExtensionRegistryInfo,
  type InstallContext,
  installExtension,
  type InstallResult,
  parseExtensionRef,
  validateExtensionName,
} from "../../libswamp/extensions/pull.ts";
export { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";

import { promptConfirmation, stdinIsInteractive } from "../prompt_helpers.ts";
import { overwritePrompt } from "../../presentation/renderers/extension_pull_prompts.ts";
import { createDefaultExtensionArchiveCache } from "../../infrastructure/persistence/extension_archive_cache.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export interface PullContext {
  getExtension: (name: string) => Promise<ExtensionRegistryInfo | null>;
  getLatestVersion?: (
    name: string,
    channel: string,
  ) => Promise<string | null>;
  downloadArchive: (
    name: string,
    version: string,
    channel?: string,
  ) => Promise<Uint8Array>;
  getChecksum: (
    name: string,
    version: string,
    channel?: string,
  ) => Promise<string | null>;
  logger: Logger;
  /** captures a snapshot at construction; construct fresh per pull. */
  lockfileRepository: LockfileRepository;
  skillsDirs: string[];
  repoDir: string;
  force: boolean;
  outputMode: "log" | "json";
  alreadyPulled: Set<string>;
  depth: number;
  installPolicy: ExtensionPullDeps["installPolicy"];
  getVersionDependencies?: ExtensionPullDeps["getVersionDependencies"];
  channel?: string;
  /**
   * when both are provided, extensionPull routes through
   * InstallExtensionService (catalog populated synchronously, rollback on
   * conflict); otherwise it falls back to the older free-function path.
   */
  denoRuntime?: DenoRuntime;
  repository?: ExtensionRepository;
  getVersionChannels?: ExtensionPullDeps["getVersionChannels"];
  confirm?: (question: string, details: string[]) => Promise<boolean>;
  installExtensionFn?: ExtensionPullDeps["installExtensionFn"];
  archiveCache?: ExtensionPullDeps["archiveCache"];
  /** required so every caller decides; undefined names no missing dependency */
  findMissing: ExtensionPullDeps["findMissing"] | undefined;
  /** given the pull's own hooks, so an upgraded dependency reports the same way */
  buildDependencyUpgrader?: (hooks: {
    onReplacing: NonNullable<ExtensionPullDeps["onReplacing"]>;
    onUnoptedPrerelease: NonNullable<ExtensionPullDeps["onUnoptedPrerelease"]>;
    force: boolean;
    confirmConflict: ConfirmUpgradeConflict;
  }) => Promise<NonNullable<ExtensionPullDeps["upgradeDependencies"]>>;
}

/** asks as a direct pull of the dependency would; with no one to ask, it stays */
export function dependencyConflictConfirmer(args: {
  outputMode: "log" | "json";
  renderer: Pick<ExtensionPullRenderer, "renderConflicts">;
  confirm?: (question: string, details: string[]) => Promise<boolean>;
  replacementsShown?: Set<string>;
  isInteractive?: () => boolean;
}): ConfirmUpgradeConflict {
  return async (conflict, upgraded) => {
    if (args.outputMode === "json") return false;
    if (!args.confirm && !(args.isInteractive ?? stdinIsInteractive)()) {
      return false;
    }
    if (conflict.replacement) {
      args.replacementsShown?.add(conflict.replacement.name);
    }
    args.renderer.renderConflicts(
      conflict.conflicts,
      conflict.skillDirs,
      conflict.replacement,
    );
    const prompt = overwritePrompt(
      conflict.replacement,
      conflict.skillDirs.length > 0,
      upgraded
        ? `leave these files; ${upgraded.name} stays at ${upgraded.version} without an extension it now needs`
        : "keep this dependency as it is installed",
    );
    return await (args.confirm ?? promptConfirmation)(
      prompt.question,
      prompt.details,
    );
  };
}

/** undefined when the user cancelled the overwrite */
export async function pullExtension(
  ref: { name: string; version: string | null },
  ctx: PullContext,
): Promise<InstallResult | undefined> {
  const { outputMode } = ctx;
  const libCtx = createLibSwampContext({ logger: ctx.logger });
  const deps: ExtensionPullDeps = {
    getExtension: ctx.getExtension,
    getLatestVersion: ctx.getLatestVersion,
    downloadArchive: ctx.downloadArchive,
    getChecksum: ctx.getChecksum,
    lockfileRepository: ctx.lockfileRepository,
    skillsDirs: ctx.skillsDirs,
    repoDir: ctx.repoDir,
    alreadyPulled: ctx.alreadyPulled,
    depth: ctx.depth,
    installPolicy: ctx.installPolicy,
    getVersionDependencies: ctx.getVersionDependencies,
    denoRuntime: ctx.denoRuntime,
    repository: ctx.repository,
    getVersionChannels: ctx.getVersionChannels,
    installExtensionFn: ctx.installExtensionFn,
    archiveCache: ctx.archiveCache,
    findMissing: ctx.findMissing,
  };
  const renderer = createExtensionPullRenderer(outputMode);
  // The forced retry after a conflict reaches the same extensions again;
  // each summary and warning is stated once.
  const replacementsShown = new Set<string>();
  const noticesShown = new Set<string>();
  deps.onReplacing = (r) => {
    if (replacementsShown.has(r.name)) return;
    replacementsShown.add(r.name);
    renderer.renderReplacement(r);
  };
  deps.onUnoptedPrerelease = (n) => {
    const key = `${n.name}@${n.version}`;
    if (noticesShown.has(key)) return;
    noticesShown.add(key);
    renderer.renderUnoptedPrerelease(n);
  };
  if (ctx.buildDependencyUpgrader) {
    deps.upgradeDependencies = await ctx.buildDependencyUpgrader({
      onReplacing: deps.onReplacing,
      onUnoptedPrerelease: deps.onUnoptedPrerelease,
      // only --force or --yes, not the parent's confirmed retry: that answer
      // covered the parent's files
      force: ctx.force,
      confirmConflict: dependencyConflictConfirmer({
        outputMode,
        renderer,
        confirm: ctx.confirm,
        replacementsShown,
      }),
    });
  }
  const pulledBefore = new Set(deps.alreadyPulled);
  let installed: InstallResult | undefined;
  const handlers = () => {
    const base = renderer.handlers();
    return {
      ...base,
      completed: (event: { kind: "completed"; data: InstallResult }) => {
        installed = event.data;
        return base.completed(event);
      },
    };
  };

  try {
    await consumeStream(
      extensionPull(libCtx, deps, {
        ref,
        force: ctx.force,
        channel: ctx.channel,
      }),
      handlers(),
    );
    return installed;
  } catch (error) {
    if (error instanceof ConflictError) {
      if (error.replacement) replacementsShown.add(error.replacement.name);
      renderer.renderConflicts(
        error.conflicts,
        error.skillDirs,
        error.replacement,
      );
      if (outputMode === "json") {
        throw new UserError(
          "Files already exist. Use --force to overwrite.",
        );
      }
      const prompt = overwritePrompt(
        error.replacement,
        error.skillDirs.length > 0,
      );
      const confirmed = await (ctx.confirm ?? promptConfirmation)(
        prompt.question,
        prompt.details,
      );
      if (!confirmed) {
        renderExtensionPullCancelled(outputMode);
        return undefined;
      }
      // the first attempt marked every extension it reached, dependencies
      // included; the conflict may be a dependency's, so the retry starts from
      // the marks made before it.
      deps.alreadyPulled.clear();
      for (const name of pulledBefore) deps.alreadyPulled.add(name);
      await consumeStream(
        extensionPull(libCtx, deps, {
          ref,
          force: true,
          channel: ctx.channel,
        }),
        handlers(),
      );
      return installed;
    } else {
      throw error;
    }
  }
}

export const extensionPullCommand = withRemoteOptions(
  new Command()
    .name("pull")
    .description("Pull an extension from the swamp registry")
    .example("Pull an extension", "swamp extension pull @stack72/aws-ec2")
    .example("Force re-pull", "swamp extension pull @stack72/aws-ec2 --force")
    .example(
      "Leave its installed dependencies as they are",
      "swamp extension pull @stack72/aws-ec2 --no-upgrade-dependencies",
    )
    .arguments("<extension:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("-y, --yes", "Overwrite existing files without prompting")
    .option(
      "--force",
      "Overwrite existing files without prompting (alias for --yes)",
    )
    .option(
      "--channel <channel:string>",
      "Release channel: 'beta', 'rc', or 'stable' (default: stable)",
    )
    .option(
      "--no-upgrade-dependencies",
      "Leave installed dependencies at their current versions (by default they are upgraded too)",
    ),
).action(async function (options: AnyOptions, extension: string) {
  let channel: string | undefined = options.channel;
  if (
    channel !== undefined && !ReleaseChannel.isValid(channel)
  ) {
    throw new UserError(
      `Invalid channel: "${channel}". Must be one of: beta, rc, stable.`,
    );
  }
  if (channel === "stable") {
    channel = undefined;
  }

  const ctx = createContext(options as GlobalOptions, ["extension", "pull"]);
  ctx.logger.debug`Starting extension pull`;

  const ref = parseExtensionVersionArgument(extension);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<ExtensionPullResponse>(
      { server, token, timeoutMs: 300_000 },
      {
        type: "extension.pull",
        payload: {
          extensionName: ref.version === null
            ? ref.name
            : `${ref.name}@${ref.version}`,
          force: options.yes ?? options.force ?? false,
          channel,
          ...(options.upgradeDependencies === false
            ? { upgradeDependencies: false }
            : {}),
        },
      },
      ExtensionPullReplySchema,
    );
    const renderer = createExtensionPullRenderer(ctx.outputMode);
    await consumeStream(
      (async function* () {
        const data = response.data as unknown as PullResult;
        yield { kind: "installed" as const, data };
        yield { kind: "completed" as const, data };
      })(),
      renderer.handlers(),
    );
    renderServerExtensionChange({
      serveReload: response.serveReload,
      reloadCommand: serverReloadCommand(server),
    }, ctx.outputMode);
    return;
  }

  // lightweight: no datastore resolution, so pulling the repo's own datastore
  // extension does not fail circularly.
  const { repoDir, marker } = await requireRepoMarker(
    resolveRepoDir(options.repoDir),
  );

  validateExtensionName(ref.name);
  const serverUrl = resolveServerUrl();
  const identity = await loadIdentity();
  // refuses to record into a guessed managed config base, except for the repo's
  // own datastore extension, which lands in the in-repo lockfile until the base
  // resolves.
  const lockfileWrite = await resolveManagedLockfileForWrite(
    repoDir,
    marker,
    {
      exemptTargets: [ref.name],
      extensionLookup: createExtensionRegistryLookup(serverUrl, identity),
    },
  );
  const { lockfilePath } = lockfileWrite;

  const tools = marker?.tools?.length ? marker.tools : ["claude"];
  const skillsDirs = resolveUniqueLocalSkillsDirs(repoDir, tools);
  const primarySkillsDirRelative = relative(repoDir, skillsDirs[0]);
  await warnLegacyExtensionLayout(
    lockfilePath,
    (msg) => ctx.logger.warn(msg),
    primarySkillsDirRelative,
  );

  // both are required for extensionPull to route through
  // InstallExtensionService; without them it falls back to the older path.
  const denoRuntime = new EmbeddedDenoRuntime();
  const catalog = new ExtensionCatalogStore(
    swampPath(repoDir, "_extension_catalog.db"),
  );
  try {
    const deps = await createExtensionPullDeps(
      serverUrl,
      lockfilePath,
      skillsDirs,
      repoDir,
      {
        identity,
        archiveCache: createDefaultExtensionArchiveCache(),
        localLockfilePath: transitionalLocalLockfilePath(
          repoDir,
          marker,
          lockfilePath,
        ),
      },
    );
    const mountedSourceDirs = await resolveMountedSourceDirs(repoDir);
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository: deps.lockfileRepository,
      repoRoot: repoDir,
      localManifestIdentity: readLocalManifestIdentity(repoDir),
      mountedSourceDirs,
    });
    const libCtx = createLibSwampContext({ logger: ctx.logger });
    const buildDependencyUpgrader: PullContext["buildDependencyUpgrader"] =
      async (
        hooks,
      ) =>
        createDependencyUpgrader(
          libCtx,
          await createExtensionUpdateDeps({
            lockfilePath,
            repoDir,
            serverUrl,
            identity,
            installExtension: createUpgradeInstaller({
              serverUrl,
              identity,
              logger: ctx.logger,
              lockfilePath,
              skillsDirs,
              repoDir,
              catalog,
              mountedSourceDirs,
              denoRuntime,
              ...hooks,
              overwriteSkillDirs: hooks.force,
            }),
          }),
        );

    renderLocalEditsOverwriteWarning(
      await findLocalEditsBeforePull({
        repoDir,
        marker,
        target: ref.name,
        lockfileWrite,
      }),
      ctx.outputMode,
    );

    // the lockfile change is made against the datastore's copy and published as
    // it lands.
    const result = await withManagedLockfileTransaction(
      createManagedLockfileTransaction(repoDir, marker, lockfileWrite),
      () =>
        pullExtension(ref, {
          getExtension: deps.getExtension,
          getLatestVersion: deps.getLatestVersion,
          downloadArchive: deps.downloadArchive,
          getChecksum: deps.getChecksum,
          logger: ctx.logger,
          lockfileRepository: deps.lockfileRepository,
          skillsDirs,
          repoDir,
          force: options.yes ?? options.force ?? false,
          outputMode: ctx.outputMode,
          alreadyPulled: new Set(),
          depth: 0,
          installPolicy: deps.installPolicy,
          getVersionDependencies: deps.getVersionDependencies,
          channel,
          denoRuntime,
          repository,
          getVersionChannels: deps.getVersionChannels,
          archiveCache: deps.archiveCache,
          findMissing: deps.findMissing,
          // the exemption covers the named datastore extension, not its dependencies
          buildDependencyUpgrader:
            options.upgradeDependencies === false || !lockfileWrite.publish
              ? undefined
              : buildDependencyUpgrader,
        }),
    );
    // a failed clear leaves duplicates the shared entry wins on read
    try {
      renderClearedLocalEntries(
        await clearAfterPull({ repoDir, marker, result, lockfileWrite }),
        ctx.outputMode,
      );
    } catch (error) {
      ctx.logger.warn`Could not tidy this checkout's own lockfile: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  } finally {
    catalog.close();
  }
});
