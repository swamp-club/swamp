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
import { isAbsolute, join, resolve } from "@std/path";
import {
  type CommandContext,
  createContext,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoUnlocked } from "../repo_context.ts";
import {
  pushBoundOf,
  pushNamespace,
} from "../../infrastructure/persistence/push_paths.ts";
import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../../domain/datastore/datastore_sync_service.ts";
import {
  getMigrationSentinelPath,
  migrateConfigToDatastore,
  writeMigrationSentinel,
} from "../../domain/datastore/managed_config_migration.ts";
import { resolveModelsDir } from "../resolve_models_dir.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import {
  type RepoMarkerData,
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { ManagedConfigUnpublishedError } from "../managed_config_sync.ts";
import {
  adoptV3Config,
  type ConfigAdoptionPlan,
  type ConfigAdoptionSkipReason,
  type SkippedConfigFile,
} from "../../infrastructure/datastore_v3/v3_config_adoption.ts";
import { v3DatastoreConfigOf } from "../../infrastructure/datastore_v3/v3_repo_context.ts";

/**
 * pulls the config tier so the sentinel check sees a migration another repo
 * published; a failed pull refuses before anything is written.
 */
async function pullConfigTier(
  syncService: DatastoreSyncService,
  datastoreConfig: DatastoreConfig,
  namespace: string | undefined,
): Promise<void> {
  const timeoutMs = isCustomDatastoreConfig(datastoreConfig)
    ? resolveSyncTimeoutMs(datastoreConfig)
    : 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await syncService.pullChanged({
      subdirs: ["config"],
      signal: controller.signal,
      namespace,
    });
  } catch (error) {
    throw new UserError(
      `Failed to pull config from remote datastore: ${
        error instanceof Error ? error.message : String(error)
      }. Check datastore connectivity and credentials.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * runs on the already-migrated path too: the sentinel lives in the shared
 * datastore, so a second repo joining still needs its own marker updated.
 */
export async function ensureManagedConfig(
  markerRepo: RepoMarkerRepository,
  repoPath: RepoPath,
  marker: RepoMarkerData,
): Promise<boolean> {
  if (!marker.datastore || marker.datastore.managedConfig) return false;
  const updated: RepoMarkerData = {
    ...marker,
    datastore: { ...marker.datastore, managedConfig: true },
  };
  await markerRepo.write(repoPath, updated);
  return true;
}

function renderV3Migration(
  ctx: CommandContext,
  plan: ConfigAdoptionPlan,
  managedConfigSet: boolean,
  configRoot: string,
): void {
  const adopted = (kind: string) =>
    plan.adoptions.filter((a) => a.kind === kind).length;
  const skipped = plan.skipped.map((s) => ({
    kind: s.kind,
    path: s.path,
    name: s.name ?? null,
    reason: s.reason,
    ...(s.holderId === undefined ? {} : { holderId: s.holderId }),
  }));
  const alreadyMigrated = plan.adoptions.length === 0 &&
    plan.lockfile === undefined;
  if (ctx.outputMode === "json") {
    writeOutput(JSON.stringify(
      alreadyMigrated ? { alreadyMigrated: true, managedConfigSet, skipped } : {
        alreadyMigrated: false,
        copiedModels: adopted("model") > 0,
        copiedWorkflows: adopted("workflow") > 0,
        copiedVaults: adopted("vault") > 0,
        copiedLockfile: plan.lockfile !== undefined,
        copiedPulledExtensions: plan.lockfile?.pulledExtensions !== undefined,
        managedConfigSet,
        configRoot,
        pushed: false,
        committed: plan.adoptions.length,
        skipped,
      },
    ));
    return;
  }
  if (managedConfigSet) {
    ctx.logger.info`Set managedConfig: true in .swamp.yaml`;
  }
  for (const s of plan.skipped) {
    ctx.logger.warn`Skipped ${s.path}: ${skipReasonText(s)}`;
  }
  if (alreadyMigrated) {
    if (plan.alreadyCommitted === 0) {
      ctx.logger.info`No config files found to migrate`;
    } else {
      ctx.logger.info`Config migration already completed`;
    }
    return;
  }
  ctx.logger.info`Committed ${adopted("model")} behavior(s), ${
    adopted("workflow")
  } workflow(s) and ${adopted("vault")} vault(s) into datastore config tier`;
  if (plan.lockfile !== undefined) {
    ctx.logger
      .info`Committed the extension lockfile into datastore config tier`;
  }
  if (plan.lockfile?.pulledExtensions !== undefined) {
    ctx.logger
      .info`Copied pulled extensions into ${plan.lockfile.pulledExtensions.target}`;
  }
}

const SKIP_REASON_TEXT: Record<ConfigAdoptionSkipReason, string> = {
  "unnamed": "it declares no usable name",
  "unreadable": "it could not be read",
  "name-committed":
    "the datastore already holds a definition of this name (another checkout's, or one renamed or deleted since)",
  "history-compacted":
    "the datastore's history for this name was compacted, so swamp cannot tell whether its definition was deleted or never committed, and left it out",
  "not-shown":
    "serve does not show you a definition of this name, so it may hold one already",
  "invalid-path": "its path cannot be stored in the datastore",
  "duplicate-name": "another file declares the same name",
  "name-held": "another behavior already has this name",
};

const RECREATE_COMMAND: Record<SkippedConfigFile["kind"], string | undefined> =
  {
    model: "behavior",
    workflow: "workflow",
    vault: "vault",
    lockfile: undefined,
  };

/** the holder's id is known only when this checkout's own copy shows it */
export function takeOverText({ holderId }: SkippedConfigFile): string {
  const rename = "Rename the one in the file";
  return holderId === undefined
    ? `${rename}, or ask an admin which behavior has the name`
    : `${rename}, or set 'id: ${holderId}' in it to take over that behavior with its data, which works only for the same type. For another type, 'swamp behavior delete ${holderId}' frees the name and also deletes that behavior's data`;
}

function skipReasonText(s: SkippedConfigFile): string {
  const text = SKIP_REASON_TEXT[s.reason];
  const command = RECREATE_COMMAND[s.kind];
  if (s.reason === "name-held") return `${text}. ${takeOverText(s)}`;
  if (s.reason !== "history-compacted" || command === undefined) return text;
  return `${text}. If it should exist, recreate it from this file ('swamp ${command} create', then 'swamp ${command} edit' with the file's content), or restore it from git`;
}

export const datastoreConfigMigrateCommand = new Command()
  .description(
    "Migrate configuration into the datastore.\n\n" +
      "Copies behavior definitions, workflow definitions, vault configs,\n" +
      "the extension lockfile, and pulled extensions into the datastore\n" +
      "config tier. Sets managedConfig: true in .swamp.yaml if not already\n" +
      "set, including when another repo has already migrated the datastore.\n" +
      "Idempotent — safe to re-run: the datastore's migration sentinel\n" +
      "prevents duplicate work, and a re-run after a failed push publishes\n" +
      "the migration.\n\n" +
      "On a v3 datastore it commits the behavior definitions, workflow\n" +
      "definitions and vault configs not already in the datastore; a\n" +
      "re-run commits nothing. The extension lockfile is committed with\n" +
      "them, and pulled extensions are copied in this checkout only.",
  )
  .option("--repo-dir <dir:string>", "Path to the swamp repository")
  // deno-lint-ignore no-explicit-any
  .action(async (options: any) => {
    const ctx = createContext(options);
    const repoDir = resolveRepoDir(options.repoDir);

    const {
      repoContext,
      datastoreResolver,
      datastoreConfig,
      syncService,
    } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: ctx.outputMode,
    });

    const markerRepo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(repoDir);
    const marker = await markerRepo.read(repoPath);

    if (!marker?.datastore) {
      throw new UserError(
        "No datastore configured. Set up a datastore with " +
          "'swamp datastore setup' before migrating config.",
      );
    }

    // a v3 config tier is what its commits say, so the repo's existing config
    // is committed rather than copied.
    if (repoContext.commitLog !== undefined) {
      const configBase = datastoreResolver.resolvePath("config");
      const v3ModelsDir = resolveModelsDir(marker);
      const plan = await adoptV3Config({
        repoContext,
        repoDir,
        config: await v3DatastoreConfigOf(repoDir, datastoreConfig),
        configBase,
        lockfileSource: join(
          isAbsolute(v3ModelsDir) ? v3ModelsDir : resolve(repoDir, v3ModelsDir),
          "upstream_extensions.json",
        ),
        verifyTierCopies: true,
      });
      const managedConfigSet = await ensureManagedConfig(
        markerRepo,
        repoPath,
        marker,
      );
      renderV3Migration(ctx, plan, managedConfigSet, configBase);
      return;
    }

    if (
      isCustomDatastoreConfig(datastoreConfig) && syncService &&
      !syncService.capabilities?.().configRefresh
    ) {
      throw new UserError(
        `The datastore extension "${datastoreConfig.type}" does not support ` +
          "managed config sync yet. Update the extension to the latest version " +
          "that supports the configRefresh capability before migrating.\n\n" +
          "Refusing to migrate — a partial migration would leave config in the " +
          "datastore that other instances cannot pull.",
      );
    }

    const configRoot = datastoreResolver.resolvePath("config");
    const modelsDir = resolveModelsDir(marker);
    const absoluteModelsDir = isAbsolute(modelsDir)
      ? modelsDir
      : resolve(repoDir, modelsDir);
    const lockfileSourcePath = join(
      absoluteModelsDir,
      "upstream_extensions.json",
    );
    const pulledExtensionsSource = swampPath(repoDir, "pulled-extensions");

    const namespace = isCustomDatastoreConfig(datastoreConfig)
      ? datastoreConfig.namespace
      : undefined;
    if (syncService) {
      await pullConfigTier(syncService, datastoreConfig, namespace);
    }

    // migrated files push at a checkpoint and the sentinel is written only
    // after, so a sentinel always means published; either push failing leaves
    // migrate re-runnable.
    const sentinelPath = getMigrationSentinelPath(configRoot);
    const publish = syncService
      ? async () => {
        try {
          await pushNamespace(
            syncService,
            namespace,
            pushBoundOf(datastoreConfig),
          );
        } catch (error) {
          throw new ManagedConfigUnpublishedError(
            error,
            "Run 'swamp datastore config migrate' again to publish it.",
            "The migration is saved locally but was not published to the " +
              "datastore",
          );
        }
      }
      : undefined;
    let pushed = false;
    const migrated = await runCommandInRootUnit(
      repoContext,
      { push: publish, pushWhen: "completed", checkpoint: publish },
      async (root) => {
        const result = await migrateConfigToDatastore(
          repoDir,
          lockfileSourcePath,
          configRoot,
          pulledExtensionsSource,
        );

        const managedConfigSet = await ensureManagedConfig(
          markerRepo,
          repoPath,
          marker,
        );
        if (managedConfigSet && ctx.outputMode !== "json") {
          ctx.logger.info`Set managedConfig: true in .swamp.yaml`;
        }

        if (result.alreadyMigrated) {
          // Publishes the sentinel if an earlier run's push of it failed;
          // re-sending one the datastore already has is harmless.
          if (syncService) {
            await root.stage({ kind: "write", path: sentinelPath });
          }
          return { alreadyMigrated: true as const, managedConfigSet };
        }

        const copied = [
          result.copiedModels && "models",
          result.copiedWorkflows && "workflows",
          result.copiedVaults && "vaults",
          result.copiedLockfile && "lockfile",
          result.copiedPulledExtensions && "pulled-extensions",
        ].filter(Boolean);

        if (syncService && (copied.length > 0 || managedConfigSet)) {
          await root.stage({
            kind: "bulk",
            reason: "datastore config migrate",
          });
          await root.checkpoint();
        }
        await writeMigrationSentinel(configRoot, result.sources);
        if (syncService) {
          await root.stage({ kind: "write", path: sentinelPath });
          pushed = true;
        }
        return {
          alreadyMigrated: false as const,
          result,
          managedConfigSet,
          copied,
        };
      },
    );
    // Reported only once the root's push has published the sentinel.
    if (migrated.alreadyMigrated) {
      if (ctx.outputMode === "json") {
        writeOutput(JSON.stringify({
          alreadyMigrated: true,
          managedConfigSet: migrated.managedConfigSet,
        }));
      } else {
        ctx.logger.info`Config migration already completed`;
      }
      return;
    }
    const { result, managedConfigSet, copied } = migrated;

    if (ctx.outputMode === "json") {
      writeOutput(JSON.stringify({
        alreadyMigrated: false,
        copiedModels: result.copiedModels,
        copiedWorkflows: result.copiedWorkflows,
        copiedVaults: result.copiedVaults,
        copiedLockfile: result.copiedLockfile,
        copiedPulledExtensions: result.copiedPulledExtensions,
        managedConfigSet,
        configRoot,
        pushed,
      }));
    } else {
      if (copied.length > 0) {
        ctx.logger
          .info`Migrated ${copied.join(", ")} into datastore config tier`;
      } else {
        ctx.logger.info`No config files found to migrate`;
      }
      if (pushed) {
        ctx.logger.info`Pushed config to datastore`;
      }
    }
  });
