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
  createModelLifecycleHistoryDeps,
  LIFECYCLE_HISTORY_DEFAULT_LIMIT,
  modelLifecycleHistory,
  type ModelLifecycleHistoryData,
} from "../../libswamp/models/lifecycle_history.ts";
import { createModelLifecycleHistoryRenderer } from "../../presentation/renderers/model_lifecycle_history.ts";
import {
  createModelLifecycleCheckDeps,
  modelLifecycleCheck,
} from "../../libswamp/models/lifecycle_check.ts";
import { createModelLifecycleCheckRenderer } from "../../presentation/renderers/model_lifecycle_check.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireModelLocks,
  libSwampContextForRepo,
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type {
  ModelLifecycleHistoryResponse,
  ModelLifecycleSetResponse,
} from "../../serve/protocol.ts";
import {
  ModelLifecycleHistoryReplySchema,
  ModelLifecycleSetReplySchema,
} from "../../serve/reply_schemas.ts";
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

/** shared by both spellings; reads only, and takes no lock */
async function lifecycleCheckAction(
  // deno-lint-ignore no-explicit-any
  options: any,
  modelIdOrName: string,
  method: string,
): Promise<void> {
  const cliCtx = createContext(options as GlobalOptions, [
    "model",
    "lifecycle",
    "check",
  ]);
  const { repoContext } = await requireInitializedRepoReadOnly({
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
  await consumeStream(
    modelLifecycleCheck(
      createLibSwampContext({ logger: cliCtx.logger }),
      createModelLifecycleCheckDeps(
        repoContext.definitionRepo,
        repoContext.unifiedDataRepo,
      ),
      { modelType: found.type, modelId: found.definition.id, method },
    ),
    createModelLifecycleCheckRenderer(cliCtx.outputMode).handlers(),
  );
}

const PREFERRED_CHECK = "swamp behavior lifecycle check my-change approve";

function createLifecycleCheckCommand(surface: CommandSurface): AnyCommand {
  const command = new Command()
    .name("check")
    .description(
      "Say whether a method would pass its lifecycle state check and condition now, without running it",
    )
    .example(
      "Check whether approve would run",
      `swamp ${surface} lifecycle check my-change approve`,
    )
    .arguments("<behavior_id_or_name:string> <method_name:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    );
  if (surface === "model") {
    withPreferredExample(command, { preferred: PREFERRED_CHECK });
  }
  return recordDefiningModule(
    command.action(lifecycleCheckAction),
    import.meta.url,
  );
}

/** shared by both spellings; reads take no lock, as versions are append-only */
async function lifecycleHistoryAction(
  // deno-lint-ignore no-explicit-any
  options: any,
  modelIdOrName: string,
): Promise<void> {
  const cliCtx = createContext(options as GlobalOptions, [
    "model",
    "lifecycle",
    "history",
  ]);
  const limit = options.limit as number | undefined;
  const before = options.before as number | undefined;
  const renderer = createModelLifecycleHistoryRenderer(cliCtx.outputMode);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(server, options);
    const response = await requestServerResponse<
      ModelLifecycleHistoryResponse
    >(
      { server, token },
      {
        type: "model.lifecycle.history",
        payload: {
          modelIdOrName,
          ...(limit !== undefined ? { limit } : {}),
          ...(before !== undefined ? { before } : {}),
        },
      },
      ModelLifecycleHistoryReplySchema,
    );
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as ModelLifecycleHistoryData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  const { repoContext } = await requireInitializedRepoReadOnly({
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
  await consumeStream(
    modelLifecycleHistory(
      libSwampContextForRepo(repoContext, { logger: cliCtx.logger }),
      createModelLifecycleHistoryDeps(
        repoContext.definitionRepo,
        repoContext.unifiedDataRepo,
      ),
      {
        modelType: found.type,
        modelId: found.definition.id,
        ...(limit !== undefined ? { limit } : {}),
        ...(before !== undefined ? { before } : {}),
      },
    ),
    renderer.handlers(),
  );
}

function createLifecycleHistoryCommand(surface: CommandSurface): AnyCommand {
  const command = withRemoteOptions(
    new Command()
      .name("history")
      .description(
        "Show a behavior's lifecycle transitions, newest first",
      )
      .example(
        "Show the latest transitions",
        `swamp ${surface} lifecycle history my-change`,
      )
      .example(
        "Page back from a version",
        `swamp ${surface} lifecycle history my-change --before 40 --json`,
      )
      .arguments("<behavior_id_or_name:string>")
      .option(
        "--limit <limit:integer>",
        `How many transitions to show (default ${LIFECYCLE_HISTORY_DEFAULT_LIMIT})`,
      )
      .option(
        "--before <version:integer>",
        "Show only transitions older than this version",
      )
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      ),
  );
  if (surface === "model") {
    withPreferredExample(command, {
      preferred: "swamp behavior lifecycle history my-change",
    });
  }
  return recordDefiningModule(
    command.action(lifecycleHistoryAction),
    import.meta.url,
  );
}

const PREFERRED = "swamp behavior lifecycle set my-change in_review";

function createLifecycleSetCommand(surface: CommandSurface): AnyCommand {
  const command = withRemoteOptions(
    new Command()
      .name("set")
      .description(
        "Set a behavior's lifecycle state by hand, clearing a lost transition and resetting limit counts",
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
    .error(unknownCommandErrorHandler)
    .action(groupCommandAction)
    .command("set", createLifecycleSetCommand(surface))
    .command("check", createLifecycleCheckCommand(surface))
    .command("history", createLifecycleHistoryCommand(surface));
  return recordDefiningModule(group, import.meta.url);
}
