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
import type { AnyCommand } from "../cli_schema.ts";
import { groupCommandAction } from "../group_action.ts";
import { unknownCommandErrorHandler } from "../unknown_command_handler.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
  type ModelLifecycleSetData,
} from "../../libswamp/models/lifecycle_set.ts";
import { createModelLifecycleSetRenderer } from "../../presentation/renderers/model_lifecycle_set.ts";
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
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ModelLifecycleSetResponse } from "../../serve/protocol.ts";
import { ModelLifecycleSetReplySchema } from "../../serve/reply_schemas.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import type { CommandSurface } from "../../presentation/command_surface.ts";
import {
  recordDefiningModule,
  withPreferredExample,
} from "./command_syntax.ts";

/** shared by both spellings, which twin tests require to run one action */
async function lifecycleSetAction(
  // deno-lint-ignore no-explicit-any
  options: any,
  modelIdOrName: string,
  state: string,
): Promise<void> {
  // twins log under the model category, as every behavior command does
  const cliCtx = createContext(options as GlobalOptions, [
    "model",
    "lifecycle",
    "set",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(server, options);
    const response = await requestServerResponse<ModelLifecycleSetResponse>(
      { server, token },
      {
        type: "model.lifecycle.set",
        payload: { modelIdOrName, state },
      },
      ModelLifecycleSetReplySchema,
    );
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as ModelLifecycleSetData,
        };
      })(),
      createModelLifecycleSetRenderer(cliCtx.outputMode).handlers(),
    );
    return;
  }

  const {
    repoDir,
    repoContext,
    datastoreConfig,
    syncService,
  } = await requireInitializedRepoUnlocked({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  });

  const found = await findDefinitionByIdOrName(
    repoContext.definitionRepo,
    modelIdOrName,
  );
  if (!found) {
    throw new UserError(`Behavior not found: ${modelIdOrName}`);
  }

  // the gate reads state under this lock, so a repair never races a run
  const lockResult = await acquireModelLocks(
    datastoreConfig,
    [{
      modelType: found.type.normalized,
      modelId: found.definition.id,
    }],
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
      await consumeStream(
        modelLifecycleSet(
          ctx,
          createModelLifecycleSetDeps(
            repoContext.definitionRepo,
            repoContext.unifiedDataRepo,
          ),
          {
            modelType: found.type,
            modelId: found.definition.id,
            state,
          },
        ),
        createModelLifecycleSetRenderer(cliCtx.outputMode).handlers(),
      );
    },
  );
}

const PREFERRED = "swamp behavior lifecycle set my-change in_review";

function createLifecycleSetCommand(surface: CommandSurface): AnyCommand {
  const command = withRemoteOptions(
    new Command()
      .name("set")
      .description(
        "Set a behavior's lifecycle state by hand, clearing a lost transition",
      )
      .example(
        "Repair a behavior's state",
        `swamp ${surface} lifecycle set my-change in_review`,
      )
      .arguments("<behavior_id_or_name:string> <state:string>")
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      ),
  );
  if (surface === "model") {
    withPreferredExample(command, { preferred: PREFERRED });
  }
  return recordDefiningModule(
    command.action(lifecycleSetAction),
    import.meta.url,
  );
}

export function createModelLifecycleCommand(
  surface: CommandSurface,
): AnyCommand {
  const group: AnyCommand = new Command()
    .name("lifecycle")
    .description("Inspect and repair a behavior's lifecycle state")
    // shown once lifecycles leave SWAMP_EXPERIMENTAL_LIFECYCLES
    .hidden()
    .error(unknownCommandErrorHandler)
    .action(groupCommandAction)
    .command("set", createLifecycleSetCommand(surface));
  return recordDefiningModule(group, import.meta.url);
}
