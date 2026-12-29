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

import { serveUpstreamAt } from "../../infrastructure/datastore_v3/serve_upstream_registry.ts";
import { preflightDeleteAtServe } from "../../infrastructure/datastore_v3/delete_preflight.ts";
import { Command } from "@cliffy/command";
import { assertConfigEditCurrent } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { runAsUserConfigEdit } from "../../infrastructure/datastore_v3/config_edit_scope.ts";
import {
  type CommandSyntax,
  definitionArgument,
  definitionNameType,
  recordDefiningModule,
  withPreferredExample,
} from "./command_syntax.ts";
import {
  surfaceNoun,
  surfaceNounCapitalized,
} from "../../presentation/command_surface.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createModelDeleteDeps,
  modelDelete,
  type ModelDeleteData,
  type ModelDeletePlan,
  modelDeletePreview,
} from "../../libswamp/models/delete.ts";
import {
  createModelDeleteRenderer,
  renderModelDeleteCancelled,
} from "../../presentation/renderers/model_delete.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireModelLocks,
  datastoreRootOf,
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import {
  managedConfigPushFailure,
  reportManagedConfigCleanupError,
} from "../managed_config_sync.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { UserError } from "../../domain/errors.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ModelDeleteResponse } from "../../serve/protocol.ts";
import { ModelDeleteReplySchema } from "../../serve/reply_schemas.ts";
import { promptConfirmation } from "../prompt_helpers.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const BEHAVIOR_DELETE_SYNTAX: CommandSyntax = {
  invocation: "swamp behavior delete",
  surface: "behavior",
};

export const MODEL_DELETE_SYNTAX: CommandSyntax = {
  invocation: "swamp model delete",
  surface: "model",
  preferred: `${BEHAVIOR_DELETE_SYNTAX.invocation} my-server`,
};

export function createModelDeleteCommand(syntax: CommandSyntax) {
  const command = withRemoteOptions(withPreferredExample(
    new Command()
      .name("delete")
      .description(`Delete a ${syntax.surface} and all related artifacts`)
      .example(`Delete a ${syntax.surface}`, `${syntax.invocation} my-server`)
      .example("Force delete", `${syntax.invocation} my-server --force`)
      .arguments(
        `<${definitionArgument(syntax.surface)}:${
          definitionNameType(syntax.surface)
        }>`,
      )
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      )
      .option("-y, --yes", "Skip confirmation prompt")
      .option(
        "-f, --force",
        "Skip confirmation prompt (alias for --yes) and allow deletion when data artifacts exist",
      ),
    syntax,
  )).action(
    // @ts-expect-error - Cliffy custom type returns unknown instead of string
    async function (options: AnyOptions, modelIdOrName: string) {
      const cliCtx = createContext(options as GlobalOptions, [
        "model",
        "delete",
      ]);

      const server = resolveServeUrl(options.server as string | undefined);
      if (server) {
        const token = await resolveServerTokenFromOptions(
          server,
          options,
        );
        const force = !!options.force;
        const response = await requestServerResponse<ModelDeleteResponse>(
          { server, token },
          {
            type: "model.delete",
            payload: { modelIdOrName, force },
          },
          ModelDeleteReplySchema,
        );
        const renderer = createModelDeleteRenderer(
          cliCtx.outputMode,
          syntax.surface,
        );
        await consumeStream(
          (async function* () {
            yield {
              kind: "completed" as const,
              data: response.data as unknown as ModelDeleteData,
            };
          })(),
          renderer.handlers(),
        );
        return;
      }

      cliCtx.logger.debug`Deleting model: ${modelIdOrName}`;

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

      const preResult = await findDefinitionByIdOrName(
        repoContext.definitionRepo,
        modelIdOrName,
      );
      if (!preResult) {
        throw new UserError(
          `${
            surfaceNounCapitalized(syntax.surface)
          } not found: ${modelIdOrName}`,
        );
      }
      // checked before outputs or data are touched.
      await assertConfigEditCurrent(
        repoContext,
        "model",
        preResult.definition.name,
      );

      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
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

      let deleted = false;
      await runAsUserConfigEdit(
        () =>
          runCommandInRootUnit(
            repoContext,
            {
              push: async () => {
                try {
                  await lockResult.push();
                } catch (error) {
                  throw managedConfigPushFailure(error, deleted, marker);
                }
              },
              release: lockResult.release,
              // before a completed delete a failure must not mask the original
              // error
              onCleanupError: (cleanupError) =>
                reportManagedConfigCleanupError(
                  cleanupError,
                  deleted,
                  marker,
                  (releaseError) => {
                    cliCtx.logger.warn(
                      "Failed to release locks during cleanup: {error}",
                      {
                        error: releaseError instanceof Error
                          ? releaseError.message
                          : String(releaseError),
                      },
                    );
                  },
                ),
            },
            async () => {
              const ctx = libSwampContextForRepo(repoContext, {
                logger: cliCtx.logger,
              });
              // The context's definition repo resolves auto-definitions in the
              // datastore, where a configured datastore keeps them.
              const baseDeps = createModelDeleteDeps(
                repoDir,
                datastoreResolver,
                undefined,
                repoContext.markDirty,
                repoContext.definitionRepo,
              );
              // through serve, every removal is asked about before the first
              // commits, so a refused one leaves nothing half deleted
              const datastoreRoot = datastoreRootOf(datastoreConfig);
              const upstream = datastoreRoot === undefined
                ? undefined
                : serveUpstreamAt(datastoreRoot);
              const deps = upstream === undefined ? baseDeps : {
                ...baseDeps,
                preflightDelete: async (plan: ModelDeletePlan) => {
                  const client = upstream.client();
                  try {
                    return await preflightDeleteAtServe(
                      client,
                      plan,
                      new AbortController().signal,
                    );
                  } finally {
                    client.close();
                  }
                },
              };
              const force = !!options.force;

              let preview;
              try {
                preview = await modelDeletePreview(ctx, deps, {
                  modelIdOrName,
                  force,
                });
              } catch (error) {
                if ("code" in (error as Record<string, unknown>)) {
                  throw carryModelWording(
                    error,
                    new UserError((error as { message: string }).message),
                  );
                }
                throw error;
              }

              if (preview.referencingWorkflows.length > 0) {
                throw new UserError(
                  `${
                    surfaceNounCapitalized(syntax.surface)
                  } '${preview.name}' is referenced by workflow(s): ${
                    preview.referencingWorkflows.join(", ")
                  }. ` +
                    `Remove the ${
                      surfaceNoun(syntax.surface)
                    } from these workflows before deleting.`,
                );
              }

              if (preview.dataArtifactCount > 0 && !force) {
                throw new UserError(
                  `${
                    surfaceNounCapitalized(syntax.surface)
                  } '${preview.name}' has ${preview.dataArtifactCount} associated data artifact(s). ` +
                    `Delete the data first, or use --force to delete all.`,
                );
              }

              if (cliCtx.outputMode === "log" && !force && !options.yes) {
                let deleteDetails = "";
                if (preview.outputCount > 0) {
                  deleteDetails += ` ${preview.outputCount} output(s),`;
                }
                if (preview.dataArtifactCount > 0) {
                  deleteDetails +=
                    ` ${preview.dataArtifactCount} data artifact(s),`;
                }
                if (deleteDetails) {
                  deleteDetails = ` This will also delete:${
                    deleteDetails.slice(0, -1)
                  }.`;
                }

                const confirmed = await promptConfirmation(
                  `Delete ${syntax.surface} '${preview.name}' (${preview.id})?${deleteDetails}`,
                );
                if (!confirmed) {
                  renderModelDeleteCancelled(cliCtx.outputMode);
                  return;
                }
              }

              const renderer = createModelDeleteRenderer(
                cliCtx.outputMode,
                syntax.surface,
              );
              await consumeStream(
                modelDelete(ctx, deps, { modelIdOrName, force }),
                renderer.handlers(),
              );

              cliCtx.logger.debug("Model delete command completed");
              deleted = true;
            },
          ),
        `the behavior definition "${preResult.definition.name}"`,
        "deleted",
      );
    },
  );
  return recordDefiningModule(command, import.meta.url);
}

export const modelDeleteCommand = createModelDeleteCommand(MODEL_DELETE_SYNTAX);
