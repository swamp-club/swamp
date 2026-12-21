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

import { DataDeleteReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  type BatchDeleteFilter,
  createDataDeleteDeps,
  dataBatchDelete,
  dataBatchDeletePreview,
  dataDelete,
  dataDeletePreview,
} from "../../libswamp/data/delete.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDataBatchDeleteRenderer,
  createDataDeleteRenderer,
  renderDataDeleteCancelled,
} from "../../presentation/renderers/data_delete.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireModelLocks,
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import {
  requestServerResponse,
  requireDataModelType,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import {
  findOwnerToLock,
  refuseIgnoredBehaviorType,
} from "../behavior_type_option.ts";
import type { DataDeleteResponse } from "../../serve/protocol.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { promptConfirmation } from "../prompt_helpers.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const dataDeleteCommand = withRemoteOptions(
  new Command()
    .name("delete")
    .description(
      `Delete data artifacts: one by name, many by prefix, or all for a behavior

Errors follow the --json envelope and exit codes in 'swamp --help'. Error codes this command reports when deleting one artifact by name (match on "code", not the message):

    lifecycle_reserved  The data is a behavior's lifecycle record, which swamp keeps
    validation_failed   Behaviors of several types share the name (pass --behavior-type), or --behavior-type is not a type
    not_found           No behavior of that name (and type) exists`,
    )
    .example(
      "Delete an artifact (prompts for confirmation)",
      "swamp data delete my-server hetzner-state",
    )
    .example(
      "Delete using flags",
      "swamp data delete --behavior my-server --name hetzner-state",
    )
    .example(
      "Delete a specific version",
      "swamp data delete my-server hetzner-state --version 2",
    )
    .example(
      "Delete all data matching a prefix",
      "swamp data delete my-server --prefix run-",
    )
    .example(
      "Preview what --prefix would delete",
      "swamp data delete my-server --prefix run- --dry-run",
    )
    .example(
      "Delete all data for a behavior",
      "swamp data delete my-server --all",
    )
    .example(
      "Skip the confirmation prompt",
      "swamp data delete my-server hetzner-state --yes",
    )
    .example(
      "Delete a result a log still shows (the log then says its output is gone)",
      "swamp data delete my-shell result --version 3 --force",
    )
    .arguments("[behavior_id_or_name:string] [data_name:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--behavior, --model <behavior:string>",
      "Behavior name or ID (alternative to positional argument; --model is the kept legacy spelling)",
    )
    .option(
      "--behavior-type <type:string>",
      "Act on the behavior of this type, when behaviors of several types share the name",
    )
    .option(
      "--name <name:string>",
      "Data name (alternative to positional argument)",
    )
    .option("--version <n:integer>", "Delete a specific version")
    .option(
      "--prefix <prefix:string>",
      "Delete all data names starting with this prefix",
    )
    .option("--all", "Delete all data for the behavior")
    .option("--dry-run", "Show what would be deleted without deleting")
    .option("-y, --yes", "Skip confirmation prompt")
    .option(
      "-f, --force",
      "Skip confirmation, and delete even a result a log still shows (not an alias for --yes)",
    ),
).action(
  async function (
    options: AnyOptions,
    positionalModel?: string,
    positionalName?: string,
  ) {
    const modelIdOrName = (options.behavior as string | undefined) ??
      positionalModel;
    const dataName = (options.name as string | undefined) ?? positionalName;
    const prefix = options.prefix as string | undefined;
    const all = options.all as boolean | undefined;
    const dryRun = options.dryRun as boolean | undefined;

    const isBatchMode = prefix !== undefined || all;

    if (isBatchMode) {
      if (!modelIdOrName) {
        throw new UserError(
          "Behavior is required for batch delete. Use positional argument (swamp data delete <behavior> --prefix <prefix>) or flag (--behavior <behavior>).",
        );
      }
      if (dataName) {
        throw new UserError(
          "Cannot combine data name with --prefix or --all. Use --prefix/--all for batch delete, or specify a data name for single delete.",
        );
      }
      if (options.version !== undefined) {
        throw new UserError(
          "Cannot combine --version with --prefix or --all. Version-specific delete only applies to single data names.",
        );
      }
      if (prefix !== undefined && prefix.length === 0) {
        throw new UserError(
          "--prefix value cannot be empty. Use --all to delete all data.",
        );
      }
      if (prefix !== undefined && all) {
        throw new UserError(
          "Cannot combine --prefix and --all. Use one or the other.",
        );
      }
    } else {
      if (!modelIdOrName || !dataName) {
        throw new UserError(
          "Both behavior and data name are required. Use positional arguments (swamp data delete <behavior> <name>) or flags (--behavior <behavior> --name <name>).",
        );
      }
      if (dryRun) {
        throw new UserError(
          "--dry-run is only supported with --prefix or --all.",
        );
      }
    }

    const cliCtx = createContext(options as GlobalOptions, [
      "data",
      "delete",
    ]);

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      if (isBatchMode) {
        throw new UserError(
          "Batch delete (--prefix, --all) is not supported with --server. Use single-item delete instead.",
        );
      }
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      if (options.behaviorType !== undefined) {
        await requireDataModelType({ server, token });
      }
      const response = await requestServerResponse<DataDeleteResponse>(
        { server, token },
        {
          type: "data.delete",
          payload: {
            modelIdOrName: modelIdOrName!,
            dataName: dataName!,
            version: options.version as number | undefined,
            ...(options.force ? { force: true } : {}),
            modelType: options.behaviorType as string | undefined,
          },
        },
        DataDeleteReplySchema,
      );
      refuseIgnoredBehaviorType(
        options.behaviorType as string | undefined,
        response.data as { modelType?: string; modelName?: string },
        { wrote: true },
      );
      const renderer = createDataDeleteRenderer(cliCtx.outputMode);
      await consumeStream(
        (async function* () {
          yield {
            kind: "completed" as const,
            data: response
              .data as unknown as import("../../libswamp/data/delete.ts").DataDeleteData,
          };
        })(),
        renderer.handlers(),
      );
      return;
    }

    const {
      repoDir,
      repoContext,
      datastoreResolver,
      datastoreConfig,
      syncService,
    } = await requireInitializedRepoUnlocked({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

    const preResult = await findOwnerToLock(
      repoContext.definitionRepo,
      modelIdOrName!,
      options.behaviorType as string | undefined,
    );

    const lockResult = await acquireModelLocks(
      datastoreConfig,
      [
        {
          modelType: preResult.type.normalized,
          modelId: preResult.definition.id,
        },
      ],
      repoDir,
      syncService,
      repoContext.catalogStore,
    );
    if (lockResult.synced) repoContext.catalogStore.invalidate();

    await runCommandInRootUnit(
      repoContext,
      {
        push: lockResult.push,
        release: lockResult.release,
        onCleanupError: (releaseError) => {
          cliCtx.logger.warn(
            "Failed to release locks during cleanup: {error}",
            {
              error: releaseError instanceof Error
                ? releaseError.message
                : String(releaseError),
            },
          );
        },
      },
      async () => {
        const ctx = libSwampContextForRepo(repoContext, {
          logger: cliCtx.logger,
        });
        const deps = createDataDeleteDeps(
          repoDir,
          datastoreResolver,
          repoContext.unifiedDataRepo,
          undefined,
          { sameNameCatalog: repoContext.catalogStore },
        );

        if (isBatchMode) {
          const filter: BatchDeleteFilter = all
            ? { kind: "all" }
            : { kind: "prefix", value: prefix! };

          if (
            cliCtx.outputMode === "log" && !options.yes && !options.force &&
            !dryRun
          ) {
            let preview;
            try {
              preview = await dataBatchDeletePreview(ctx, deps, {
                modelIdOrName: modelIdOrName!,
                modelType: options.behaviorType as string | undefined,
                filter,
              });
            } catch (error) {
              throw new UserError(
                error instanceof Error ? error.message : String(error),
              );
            }

            const filterDesc = filter.kind === "prefix"
              ? `prefix "${filter.value}"`
              : "all data";
            const confirmed = await promptConfirmation(
              `About to delete ${preview.totalItems} data artifact(s) (${preview.totalVersions} version(s)) matching ${filterDesc} from ${preview.modelName}. Proceed?`,
            );
            if (!confirmed) {
              renderDataDeleteCancelled(cliCtx.outputMode);
              return;
            }
          }

          const renderer = createDataBatchDeleteRenderer(cliCtx.outputMode);
          await consumeStream(
            dataBatchDelete(ctx, deps, {
              modelIdOrName: modelIdOrName!,
              modelType: options.behaviorType as string | undefined,
              filter,
              dryRun: dryRun ?? false,
              force: options.force === true,
            }),
            renderer.handlers(),
          );
        } else {
          const renderer = createDataDeleteRenderer(cliCtx.outputMode);

          if (cliCtx.outputMode === "log" && !options.yes && !options.force) {
            let preview;
            try {
              preview = await dataDeletePreview(ctx, deps, {
                modelIdOrName: modelIdOrName!,
                modelType: options.behaviorType as string | undefined,
                dataName: dataName!,
              });
            } catch (error) {
              throw new UserError(
                error instanceof Error ? error.message : String(error),
              );
            }

            const target = options.version !== undefined
              ? `version ${options.version} of "${dataName}"`
              : `${preview.versionsCount} version(s) of "${dataName}"`;
            const confirmed = await promptConfirmation(
              `About to delete ${target} from ${preview.modelName}. Proceed?`,
            );
            if (!confirmed) {
              renderDataDeleteCancelled(cliCtx.outputMode);
              return;
            }
          }

          await consumeStream(
            dataDelete(ctx, deps, {
              modelIdOrName: modelIdOrName!,
              modelType: options.behaviorType as string | undefined,
              dataName: dataName!,
              version: options.version,
              force: options.force === true,
            }),
            renderer.handlers(),
          );
        }

        cliCtx.logger.debug("Data delete command completed");
      },
    );
  },
);
