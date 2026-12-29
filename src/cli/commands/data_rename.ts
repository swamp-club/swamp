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

import { DataRenameReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDataRenameDeps,
  dataRename,
  type DataRenameData,
} from "../../libswamp/data/rename.ts";
import { createDataRenameRenderer } from "../../presentation/renderers/data_rename.ts";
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
import type { DataRenameResponse } from "../../serve/protocol.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";

export const dataRenameCommand = withRemoteOptions(
  new Command()
    .name("rename")
    .description(
      `Rename a data instance with backwards-compatible forwarding

Errors follow the --json envelope and exit codes in 'swamp --help'. Error codes this command reports (match on "code", not the message):

    lifecycle_reserved  The data is a behavior's lifecycle record, which swamp keeps
    validation_failed   Behaviors of several types share the name (pass --behavior-type), --behavior-type is not a type, or the old and new names are the same
    not_found           No behavior of that name (and type) exists`,
    )
    .example(
      "Rename with forwarding",
      "swamp data rename my-server old-name new-name",
    )
    .example(
      "Rename using flags",
      "swamp data rename --behavior my-server --name old-name --new-name new-name",
    )
    .arguments(
      "[behavior_id_or_name:string] [old_name:string] [new_name:string]",
    )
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
      "Current data name (alternative to positional argument)",
    )
    .option(
      "--new-name <newName:string>",
      "New data name (alternative to positional argument)",
    ),
).action(
  async function (
    // deno-lint-ignore no-explicit-any
    options: any,
    positionalModel?: string,
    positionalOldName?: string,
    positionalNewName?: string,
  ) {
    const modelIdOrName = (options.behavior as string | undefined) ??
      positionalModel;
    const oldName = (options.name as string | undefined) ?? positionalOldName;
    const newName = (options.newName as string | undefined) ??
      positionalNewName;

    if (!modelIdOrName || !oldName || !newName) {
      throw new UserError(
        "Behavior, current name, and new name are all required. Use positional arguments (swamp data rename <behavior> <old-name> <new-name>) or flags (--behavior <behavior> --name <name> --new-name <new-name>).",
      );
    }
    const cliCtx = createContext(options as GlobalOptions, [
      "data",
      "rename",
    ]);

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      if (options.behaviorType !== undefined) {
        await requireDataModelType({ server, token });
      }
      const response = await requestServerResponse<DataRenameResponse>(
        { server, token },
        {
          type: "data.rename",
          payload: {
            modelIdOrName: modelIdOrName!,
            oldName: oldName!,
            newName: newName!,
            modelType: options.behaviorType as string | undefined,
          },
        },
        DataRenameReplySchema,
      );
      refuseIgnoredBehaviorType(
        options.behaviorType as string | undefined,
        response.data as { modelType?: string; modelName?: string },
        { wrote: true },
      );
      const renderer = createDataRenameRenderer(cliCtx.outputMode);
      await consumeStream(
        (async function* () {
          yield {
            kind: "completed" as const,
            data: response.data as unknown as DataRenameData,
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
      modelIdOrName,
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
        const deps = createDataRenameDeps(
          repoDir,
          datastoreResolver,
          repoContext.unifiedDataRepo,
          repoContext.definitionRepo,
          { sameNameCatalog: repoContext.catalogStore },
        );
        const renderer = createDataRenameRenderer(cliCtx.outputMode);
        await consumeStream(
          dataRename(ctx, deps, {
            modelIdOrName,
            oldName,
            newName,
            modelType: options.behaviorType as string | undefined,
          }),
          renderer.handlers(),
        );

        cliCtx.logger.debug("Data rename command completed");
      },
    );
  },
);
