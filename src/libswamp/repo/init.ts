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
import { UserError } from "../../domain/errors.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import {
  type RepoInitResult,
  RepoService,
  type RepoUpgradeResult,
} from "../../domain/repo/repo_service.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { validationFailed } from "../errors.ts";
import {
  extensionInstall,
  type ExtensionInstallDeps,
  type ExtensionInstallEvent,
} from "../extensions/install.ts";
import { YamlVaultConfigRepository } from "../../infrastructure/persistence/yaml_vault_config_repository.ts";
import { ToolSettingsPruner } from "../../domain/repo/tool_settings_pruner.ts";
import { enrolledTools } from "../../domain/repo/primary_tool.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { atomicWriteTextFile } from "../../infrastructure/persistence/atomic_write.ts";
import {
  CATALOG_FILES,
  getDatastoreDirectories,
} from "../../domain/datastore/datastore_config.ts";
import {
  isCheckoutLocalKey,
  REPO_LOCAL_STREAM_SUBDIRS,
} from "../../infrastructure/datastore_v3/record_path_guard.ts";
import { hasDatastoreRecords } from "../../infrastructure/persistence/datastore_records.ts";
import { initializeV3Datastore } from "../../infrastructure/datastore_v3/v3_datastore.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { createWorkspaceDeps } from "../workspace/deps.ts";
import { importWorkspace } from "../workspace/workspace_store.ts";

export interface PrunableToolSettings {
  tool: string;
  paths: string[];
}

export type FindPrunableSettings = (
  repoRoot: string,
) => Promise<PrunableToolSettings[]>;

async function findPrunableSettings(repoRoot: string) {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoRoot),
  );
  if (!marker) return [];
  const plan = await new ToolSettingsPruner(repoRoot, atomicWriteTextFile)
    .find(enrolledTools(marker));
  const byTool = new Map<string, string[]>();
  for (const action of plan.actions) {
    byTool.set(action.tool, [...byTool.get(action.tool) ?? [], action.path]);
  }
  return [...byTool].map(([tool, paths]) => ({ tool, paths }));
}

// reporting leftovers must never fail an init or upgrade that succeeded
async function prunableSettingsFor(
  ctx: LibSwampContext,
  find: FindPrunableSettings | undefined,
  repoRoot: string,
): Promise<PrunableToolSettings[]> {
  if (!find) return [];
  try {
    return await find(repoRoot);
  } catch (error) {
    ctx.logger.debug`Could not look for prunable tool settings: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return [];
  }
}

/**
 * tools is the canonical field; tool is deprecated and always present: the
 * primary tool when tools.length === 1, null otherwise, so SDK consumers cannot
 * silently miss a multi-tool repo
 */
export interface RepoInitData {
  path: string;
  version: string;
  initializedAt: string;
  skillsCopied: string[];
  instructionsFileCreated: boolean;
  settingsCreated: boolean;
  gitignoreAction: string;
  tools: string[];
  removedTools: string[];
  prunableSettings: PrunableToolSettings[];
  /**
   * The repository's default vault: `created` is false when a vault named
   * `default` already existed and was kept. `null` when init was told not
   * to set one up.
   */
  vault: { name: string; type: string; created: boolean } | null;
  /** absent when the caller does not register workspaces */
  workspace?: RepoWorkspaceRegistration;
  tool: string | null;
  datastoreFormat: 2 | 3;
  /** where this init created the v3 log, relative to the repository */
  datastorePath?: string;
  /** why a v3 init kept format 2, when it did */
  datastoreNotice?: string;
}

/**
 * the repo's entry in the workspace list; registering never fails the command,
 * so a list that can't be read or written is reported as not registered
 */
export type RepoWorkspaceRegistration =
  | { registered: true; name: string; alreadyRegistered: boolean }
  | { registered: false; reason: string };

export type RegisterRepoWorkspace = (
  path: string,
) => Promise<{ name: string; alreadyRegistered: boolean }>;

/** adds the repo to the workspace list where it is, as `swamp workspace import` does */
export function createRepoWorkspaceRegistrar(
  version: string,
): RegisterRepoWorkspace {
  // deps are built per call: a missing HOME throws there, inside the caller's catch
  return async (path) => {
    const { name, alreadyRegistered } = await importWorkspace(
      createWorkspaceDeps({ version }),
      { path },
    );
    return { name, alreadyRegistered };
  };
}

async function registerRepoWorkspace(
  ctx: LibSwampContext,
  register: RegisterRepoWorkspace,
  path: string,
): Promise<RepoWorkspaceRegistration> {
  try {
    return { registered: true, ...await register(path) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.logger.debug`Could not add ${path} to the workspace list: ${reason}`;
    return { registered: false, reason };
  }
}

export type RepoInitEvent =
  | { kind: "initializing" }
  | { kind: "completed"; data: RepoInitData }
  | { kind: "error"; error: SwampError };

/**
 * the deprecated tool is accepted for single-tool callers and wraps to [tool];
 * when both are passed, tools wins
 */
export interface RepoInitInput {
  path: string;
  force: boolean;
  tools?: string[];
  tool?: string;
  version: string;
  serverAddress?: string;
  /**
   * whether to set up the default vault: a local_encryption vault named
   * default, recorded as defaultVault. Defaults to true so every new repository
   * has one; false skips it
   */
  vault?: boolean;
  /**
   * 3 starts a new repository on a v3 datastore kept in .swamp/commits; only a
   * repository with no marker and no records gets one, so an existing
   * repository and its datastore are never touched
   */
  datastoreFormat?: 2 | 3;
}

/** where a new repository keeps its v3 commit log, relative to the repository */
export const REPO_LOCAL_V3_PATH = ".swamp/commits";

export interface RepoInitDeps {
  init: (
    repoPath: RepoPath,
    options: {
      force?: boolean;
      tools?: string[];
      serverAddress?: string;
      defaultVault?: boolean;
    },
  ) => Promise<RepoInitResult>;
  findPrunableSettings?: FindPrunableSettings;
  /** only the CLI wires this, so tests and SDK callers never write the user's list */
  registerWorkspace?: RegisterRepoWorkspace;
  /** whether the directory is already a swamp repository */
  hasMarker?: (repoDir: string) => Promise<boolean>;
  /** starts the repository on a v3 datastore; false when .swamp holds records */
  startV3Datastore?: (repoDir: string) => Promise<boolean>;
  datastoreFormatOf?: (repoDir: string) => Promise<2 | 3>;
}

export function createRepoInitDeps(version: string): RepoInitDeps {
  const service = new RepoService(version);
  return {
    init: (repoPath, { defaultVault, ...options }) =>
      service.init(repoPath, {
        ...options,
        // The repo's own vaults/ dir: a new repository has no datastore
        // config tier to put it in.
        defaultVaultStore: defaultVault
          ? new YamlVaultConfigRepository(
            repoPath.value,
            undefined,
            join(repoPath.value, "vaults"),
          )
          : undefined,
      }),
    findPrunableSettings,
    hasMarker: async (repoDir) =>
      (await new RepoMarkerRepository().read(RepoPath.create(repoDir))) !==
        null,
    startV3Datastore: (repoDir) => startV3Datastore(repoDir, version),
    datastoreFormatOf: async (repoDir) =>
      (await new RepoMarkerRepository().read(RepoPath.create(repoDir)))
          ?.datastore?.format === 3
        ? 3
        : 2,
  };
}

async function startV3Datastore(
  repoDir: string,
  version: string,
): Promise<boolean> {
  const subdirs = getDatastoreDirectories({ type: "filesystem", path: "" })
    .filter((
      subdir,
    ) => !(REPO_LOCAL_STREAM_SUBDIRS as readonly string[]).includes(subdir));
  if (
    await hasDatastoreRecords(
      join(repoDir, ".swamp"),
      subdirs,
      CATALOG_FILES,
      isCheckoutLocalKey,
    )
  ) {
    return false;
  }
  const markers = new RepoMarkerRepository();
  const repoPath = RepoPath.create(repoDir);
  const marker = await markers.read(repoPath);
  if (!marker) return false;
  const logDir = join(repoDir, REPO_LOCAL_V3_PATH);
  // only a log this init creates may be removed if starting it fails
  const logExisted = await Deno.lstat(logDir).then(() => true, (error) => {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  });
  try {
    await initializeV3Datastore(logDir, version);
    marker.datastore = {
      type: "filesystem",
      path: REPO_LOCAL_V3_PATH,
      format: 3,
    };
    await markers.write(repoPath, marker);
  } catch (error) {
    // this init wrote the marker, so a retry would read it as an existing
    // repository and stay on v2: taking it back lets the retry start v3
    if (!logExisted) {
      await Deno.remove(logDir, { recursive: true }).catch(() => {});
    }
    await Deno.remove(markers.getMarkerPath(repoPath)).catch(() => {});
    throw error;
  }
  return true;
}

export async function* repoInit(
  ctx: LibSwampContext,
  deps: RepoInitDeps,
  input: RepoInitInput,
): AsyncIterable<RepoInitEvent> {
  yield* withGeneratorSpan(
    "swamp.repo.create",
    {},
    (async function* () {
      yield { kind: "initializing" };

      ctx.logger.debug`Initializing repository at: ${input.path}`;

      const repoPath = RepoPath.create(input.path);
      // decided before init writes its marker: an existing repository keeps
      // the datastore it has
      const startsOnV3 = input.datastoreFormat === 3 &&
        deps.startV3Datastore !== undefined &&
        !(await deps.hasMarker?.(repoPath.value) ?? true);

      let result: RepoInitResult;
      try {
        result = await deps.init(repoPath, {
          force: input.force,
          tools: resolveToolsInput(input.tools, input.tool),
          serverAddress: input.serverAddress,
          defaultVault: input.vault ?? true,
        });
      } catch (error) {
        yield {
          kind: "error",
          error: validationFailed(
            error instanceof Error ? error.message : String(error),
          ),
        };
        return;
      }

      ctx.logger.debug`Repository initialized: ${result.path}`;
      let datastoreFormat: 2 | 3 = 2;
      let datastoreNotice: string | undefined;
      let createdV3 = false;
      if (!startsOnV3) {
        datastoreFormat = await deps.datastoreFormatOf?.(result.path) ?? 2;
      } else {
        try {
          if (await deps.startV3Datastore!(result.path)) {
            datastoreFormat = 3;
            createdV3 = true;
          } else {
            datastoreNotice = "This directory's .swamp already holds " +
              "records, so the repository stays on format 2. To move it to " +
              "v3, run `swamp datastore migrate-v3`.";
          }
        } catch (error) {
          yield {
            kind: "error",
            error: validationFailed(
              error instanceof Error ? error.message : String(error),
            ),
          };
          return;
        }
      }

      const data: RepoInitData = {
        path: result.path,
        version: result.version,
        initializedAt: result.initializedAt,
        skillsCopied: result.skillsCopied,
        instructionsFileCreated: result.instructionsFileCreated,
        settingsCreated: result.settingsCreated,
        gitignoreAction: result.gitignoreAction,
        tools: result.tools,
        removedTools: result.removedTools,
        prunableSettings: await prunableSettingsFor(
          ctx,
          deps.findPrunableSettings,
          result.path,
        ),
        vault: result.vault,
        ...(deps.registerWorkspace
          ? {
            workspace: await registerRepoWorkspace(
              ctx,
              deps.registerWorkspace,
              result.path,
            ),
          }
          : {}),
        tool: legacyToolField(result.tools),
        datastoreFormat,
        ...(datastoreNotice ? { datastoreNotice } : {}),
        ...(createdV3 ? { datastorePath: REPO_LOCAL_V3_PATH } : {}),
      };

      yield { kind: "completed", data };
    })(),
  );
}

/**
 * tools wins when both are supplied; undefined when neither is given so the
 * caller applies its own default
 */
function resolveToolsInput(
  tools: string[] | undefined,
  tool: string | undefined,
): string[] | undefined {
  if (tools !== undefined) {
    return tools;
  }
  if (tool !== undefined) {
    return [tool];
  }
  return undefined;
}

/**
 * tools [] maps to "none" (the legacy sentinel), one tool to that tool, several
 * to null so SDK consumers cannot silently miss the second tool
 */
function legacyToolField(tools: string[]): string | null {
  if (tools.length === 0) return "none";
  if (tools.length === 1) return tools[0];
  return null;
}

/**
 * addedTools and removedTools are the diff against the previous marker;
 * extensionsToReinstall lists pulled extensions in the previous primary tool's
 * skills dir that did not reach a newly added tool
 */
export interface RepoUpgradeData {
  path: string;
  previousVersion: string;
  newVersion: string;
  upgradedAt: string;
  skillsUpdated: string[];
  instructionsUpdated: boolean;
  settingsUpdated: boolean;
  gitignoreAction: string;
  previousTools: string[];
  tools: string[];
  addedTools: string[];
  removedTools: string[];
  prunableSettings: PrunableToolSettings[];
  extensionsToReinstall: { tool: string; names: string[] }[];
  localSkillCopies: { skillsDir: string; names: string[] }[];
  changedFiles: string[];
  /** collectives referenced in the lockfile that are not trusted */
  untrustedCollectives: string[];
  /**
   * Present only when the untrusted-collectives check did not run because
   * the extension lockfile could not be resolved, so an empty
   * `untrustedCollectives` means "not checked" rather than "none found".
   */
  untrustedCollectivesSkipped?: true;
  /**
   * true when the extension install pass did not run because its dependencies
   * could not be built (e.g. the managed config base is unresolved)
   */
  installSkipped: boolean;
  installSkippedReason?: string;
  /** absent when the caller does not register workspaces */
  workspace?: RepoWorkspaceRegistration;
  tool: string | null;
}

/**
 * the extensions variant wraps the install sub-stream's events so the renderer
 * can delegate to the install renderer
 */
export type RepoUpgradeEvent =
  | { kind: "upgrading" }
  | { kind: "extensions"; event: ExtensionInstallEvent }
  | { kind: "completed"; data: RepoUpgradeData }
  | { kind: "error"; error: SwampError };

/**
 * tools sets the full enrolled list (replace semantics); deprecated tool wraps
 * to [tool], and tools wins when both are passed. Pass neither to keep
 * marker.tools and just bump the version
 */
export interface RepoUpgradeInput {
  path: string;
  tools?: string[];
  tool?: string;
  includeGitignore?: boolean;
  version: string;
  /**
   * dependencies for the extension install pass after the core upgrade; when
   * absent the pass is skipped (callers without registry access, e.g. some
   * tests)
   */
  extensionInstallDeps?: ExtensionInstallDeps;
  /**
   * Set when the caller could not build `extensionInstallDeps` and the
   * install pass is skipped for that reason; reported in the result.
   */
  extensionInstallSkippedReason?: string;
  /**
   * The resolved extension lockfile, for the untrusted-collectives check.
   * `null` when it could not be resolved (the check is skipped).
   */
  lockfilePath?: string | null;
}

export interface RepoUpgradeDeps {
  upgrade: (
    repoPath: RepoPath,
    options: {
      tools?: string[];
      includeGitignore?: boolean;
      lockfilePath?: string | null;
    },
  ) => Promise<RepoUpgradeResult>;
  findPrunableSettings?: FindPrunableSettings;
  /** only the CLI wires this, so tests and SDK callers never write the user's list */
  registerWorkspace?: RegisterRepoWorkspace;
}

export function createRepoUpgradeDeps(version: string): RepoUpgradeDeps {
  const service = new RepoService(version);
  return {
    upgrade: (repoPath, options) => service.upgrade(repoPath, options),
    findPrunableSettings,
  };
}

/**
 * two phases: domain upgrade() refreshes the marker, skills and tool settings;
 * then extensionInstall re-pulls legacy-layout entries into the per-extension
 * subtree and sweeps legacy files. On install failure the legacy files are kept
 */
export async function* repoUpgrade(
  ctx: LibSwampContext,
  deps: RepoUpgradeDeps,
  input: RepoUpgradeInput,
): AsyncIterable<RepoUpgradeEvent> {
  yield* withGeneratorSpan(
    "swamp.repo.upgrade",
    {},
    (async function* () {
      yield { kind: "upgrading" };

      ctx.logger.debug`Upgrading repository at: ${input.path}`;

      const repoPath = RepoPath.create(input.path);

      let result: RepoUpgradeResult;
      try {
        result = await deps.upgrade(repoPath, {
          tools: resolveToolsInput(input.tools, input.tool),
          includeGitignore: input.includeGitignore,
          lockfilePath: input.lockfilePath,
        });
      } catch (error) {
        yield {
          kind: "error",
          error: validationFailed(
            error instanceof Error ? error.message : String(error),
          ),
        };
        return;
      }

      ctx.logger.debug`Repository upgraded: ${result.path}`;

      const workspace = deps.registerWorkspace
        ? await registerRepoWorkspace(ctx, deps.registerWorkspace, result.path)
        : undefined;

      // the install pass re-pulls legacy-layout lockfile entries and sweeps
      // their legacy files; idempotent. A UserError from it is raised after the
      // upgrade result is reported
      let installError: UserError | undefined;
      if (input.extensionInstallDeps) {
        try {
          for await (
            const event of extensionInstall(ctx, input.extensionInstallDeps)
          ) {
            yield { kind: "extensions", event };
          }
        } catch (error) {
          if (error instanceof UserError) {
            installError = error;
          } else {
            // extensionInstall catches per-entry failures, so anything reaching
            // here is an infrastructure error; surface it as an error event for
            // the renderer.
            yield {
              kind: "error",
              error: validationFailed(
                error instanceof Error ? error.message : String(error),
              ),
            };
            return;
          }
        }
      }

      const data: RepoUpgradeData = {
        path: result.path,
        previousVersion: result.previousVersion,
        newVersion: result.newVersion,
        upgradedAt: result.upgradedAt,
        skillsUpdated: result.skillsUpdated,
        instructionsUpdated: result.instructionsUpdated,
        settingsUpdated: result.settingsUpdated,
        gitignoreAction: result.gitignoreAction,
        previousTools: result.previousTools,
        tools: result.tools,
        addedTools: result.addedTools,
        removedTools: result.removedTools,
        prunableSettings: await prunableSettingsFor(
          ctx,
          deps.findPrunableSettings,
          result.path,
        ),
        extensionsToReinstall: result.extensionsToReinstall,
        localSkillCopies: result.localSkillCopies,
        changedFiles: result.changedFiles,
        untrustedCollectives: result.untrustedCollectives,
        ...(input.lockfilePath === null
          ? { untrustedCollectivesSkipped: true as const }
          : {}),
        installSkipped: input.extensionInstallSkippedReason !== undefined,
        ...(input.extensionInstallSkippedReason !== undefined
          ? { installSkippedReason: input.extensionInstallSkippedReason }
          : {}),
        ...(workspace ? { workspace } : {}),
        tool: legacyToolField(result.tools),
      };

      yield { kind: "completed", data };
      if (installError) throw installError;
    })(),
  );
}
