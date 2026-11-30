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
import {
  type CommandSyntax,
  definitionArgument,
  recordDefiningModule,
  withPreferredExample,
} from "./command_syntax.ts";
import { surfaceNounCapitalized } from "../../presentation/command_surface.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireModelLocks,
  libSwampContextForRepo,
  requireInitializedRepo,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import { runInCoordinatorRoot } from "../coordinator_root.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createModelEvaluateDeps,
  modelEvaluate,
  type ModelEvaluateAllData,
  type ModelEvaluateItemData,
} from "../../libswamp/models/evaluate.ts";
import { createModelEvaluateRenderer } from "../../presentation/renderers/model_evaluate.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ModelEvaluateResponse } from "../../serve/protocol.ts";
import { ModelEvaluateReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const BEHAVIOR_EVALUATE_SYNTAX: CommandSyntax = {
  invocation: "swamp behavior evaluate",
  surface: "behavior",
};

export const MODEL_EVALUATE_SYNTAX: CommandSyntax = {
  invocation: "swamp model evaluate",
  surface: "model",
  preferred: `${BEHAVIOR_EVALUATE_SYNTAX.invocation} my-server`,
};

export function createModelEvaluateCommand(syntax: CommandSyntax) {
  const command = withRemoteOptions(withPreferredExample(
    new Command()
      .name("evaluate")
      .description(`Evaluate expressions in ${syntax.surface} definitions`)
      .example(`Evaluate a ${syntax.surface}`, `${syntax.invocation} my-server`)
      .example(
        `Evaluate all ${syntax.surface}s`,
        `${syntax.invocation} --all`,
      )
      .arguments(`[${definitionArgument(syntax.surface)}:string]`)
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      )
      .option("--all", `Evaluate all ${syntax.surface} definitions`),
    syntax,
  )).action(
    async function (options: AnyOptions, modelIdOrName?: string) {
      const cliCtx = createContext(options as GlobalOptions, [
        "model",
        "evaluate",
      ]);

      const server = resolveServeUrl(options.server as string | undefined);
      if (server) {
        const token = await resolveServerTokenFromOptions(
          server,
          options,
        );
        const response = await requestServerResponse<ModelEvaluateResponse>(
          { server, token },
          {
            type: "model.evaluate",
            payload: { modelIdOrName },
          },
          ModelEvaluateReplySchema,
        );
        const renderer = createModelEvaluateRenderer(
          cliCtx.outputMode,
          syntax.surface,
        );
        await consumeStream(
          (async function* () {
            yield {
              kind: "completed" as const,
              data: response
                .data as unknown as
                  | ModelEvaluateItemData
                  | ModelEvaluateAllData,
            };
          })(),
          renderer.handlers(),
        );
        return;
      }

      if (options.all || !modelIdOrName) {
        const { repoDir, repoContext, datastoreResolver } =
          await requireInitializedRepo({
            repoDir: resolveRepoDir(options.repoDir),
            outputMode: cliCtx.outputMode,
          });

        await runInCoordinatorRoot(repoContext, async () => {
          const ctx = createLibSwampContext({ logger: cliCtx.logger });
          const deps = createModelEvaluateDeps(
            repoDir,
            datastoreResolver,
            undefined,
            undefined,
            undefined,
            repoContext.unifiedDataRepo.fetchForeignContent,
            repoContext.unreadableContent,
          );
          const renderer = createModelEvaluateRenderer(
            cliCtx.outputMode,
            syntax.surface,
          );

          await consumeStream(
            modelEvaluate(ctx, deps, {}),
            renderer.handlers(),
          );
        });
        return;
      }

      const {
        repoDir,
        repoContext,
        datastoreConfig,
        datastoreResolver,
        syncService,
      } = await requireInitializedRepoUnlocked({
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: cliCtx.outputMode,
      });

      const lookupResult = await findDefinitionByIdOrName(
        repoContext.definitionRepo,
        modelIdOrName,
      );
      if (!lookupResult) {
        throw new UserError(
          `${
            surfaceNounCapitalized(syntax.surface)
          } not found: ${modelIdOrName}`,
        );
      }

      const { definition, type } = lookupResult;

      const lockResult = await acquireModelLocks(
        datastoreConfig,
        [
          { modelType: type.normalized, modelId: definition.id },
        ],
        repoDir,
        syncService,
        repoContext.catalogStore,
      );
      if (lockResult.synced) repoContext.catalogStore.invalidate();

      const ctx = libSwampContextForRepo(repoContext, {
        logger: cliCtx.logger,
      });
      const deps = createModelEvaluateDeps(
        repoDir,
        datastoreResolver,
        undefined,
        undefined,
        undefined,
        repoContext.unifiedDataRepo.fetchForeignContent,
        repoContext.unreadableContent,
      );
      const renderer = createModelEvaluateRenderer(
        cliCtx.outputMode,
        syntax.surface,
      );

      await runCommandInRootUnit(
        repoContext,
        {
          push: lockResult.push,
          release: lockResult.release,
          onCleanupError: (error) => {
            throw error;
          },
        },
        async () => {
          await consumeStream(
            modelEvaluate(ctx, deps, { modelIdOrName }),
            renderer.handlers(),
          );
        },
      );
    },
  );
  return recordDefiningModule(command, import.meta.url);
}

export const modelEvaluateCommand = createModelEvaluateCommand(
  MODEL_EVALUATE_SYNTAX,
);
