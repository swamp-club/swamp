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
  definitionNameType,
  recordDefiningModule,
  withPreferredExample,
} from "./command_syntax.ts";
import {
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../../domain/datastore/datastore_config.ts";
import { UserError } from "../../domain/errors.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import { runBoundedSync } from "../../infrastructure/persistence/datastore_sync_coordinator.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { isSwampError } from "../../libswamp/errors.ts";
import {
  createModelReconnectDeps,
  modelReconnect,
  modelReconnectPlan,
} from "../../libswamp/models/reconnect.ts";
import {
  createModelReconnectRenderer,
  logReconnectPlan,
  renderModelReconnectCancelled,
} from "../../presentation/renderers/model_reconnect.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireModelLocks,
  libSwampContextForRepo,
  peekRepoDatastoreEngine,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { promptConfirmation } from "../prompt_helpers.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const BEHAVIOR_RECONNECT_SYNTAX: CommandSyntax = {
  invocation: "swamp behavior reconnect",
  surface: "behavior",
};

export const MODEL_RECONNECT_SYNTAX: CommandSyntax = {
  invocation: "swamp model reconnect",
  surface: "model",
  preferred: `${BEHAVIOR_RECONNECT_SYNTAX.invocation} my-item`,
};

export function createModelReconnectCommand(syntax: CommandSyntax) {
  const command = withPreferredExample(
    new Command()
      .name("reconnect")
      .description(
        `Bind a ${syntax.surface} name back to the id its data is recorded under, after a run created a new definition for it\n\n` +
          `Shows what it would change first; writes only with --yes or after confirmation. On a datastore that syncs, the binding is pushed so other checkouts pick it up. Not available on a format 3 (v3) datastore.\n\n` +
          `Error codes (match on "code"):\n\n` +
          `    reconnect_nothing_to_do  No other id holds data recorded under the name\n` +
          `    reconnect_refused        The id holds no data for the name, another definition holds it, the name is an authored definition, or the datastore is format 3\n` +
          `    validation_failed        Several ids hold data for the name; pass --id`,
      )
      .example(
        `Preview a reconnect`,
        `${syntax.invocation} my-item`,
      )
      .example(
        `Reconnect to a chosen id`,
        `${syntax.invocation} my-item --id 46407732-d828-4573-a35b-d95c86faa7ef --yes`,
      )
      .arguments(
        `<${definitionArgument(syntax.surface)}:${
          definitionNameType(syntax.surface)
        }>`,
      )
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      )
      .option(
        "--id <id:string>",
        "The id to bind the name to (needed when several ids hold its data)",
      )
      .option("-y, --yes", "Write without asking"),
    syntax,
  ).action(
    // @ts-expect-error - Cliffy custom type returns unknown instead of string
    async function (options: AnyOptions, name: string) {
      const cliCtx = createContext(options as GlobalOptions, [
        "model",
        "reconnect",
      ]);
      // refused before the open, so a v3 datastore never grants this command
      // its writer lease
      const requestedDir = resolveRepoDir(options.repoDir);
      if (await peekRepoDatastoreEngine(requestedDir) === "v3") {
        throw new UserError(
          `reconnect is not available on a format 3 (v3) datastore: a v3 ` +
            `datastore never binds a name to a new id on a lookup, and a ` +
            `definition there may not take an id records are stored under.`,
          "reconnect_refused",
        );
      }
      const {
        repoDir,
        repoContext,
        datastoreConfig,
        syncService,
      } = await requireInitializedRepoUnlocked({
        repoDir: requestedDir,
        outputMode: cliCtx.outputMode,
      });
      // candidates come from the catalog, so it must know every clone's data
      if (
        syncService && isCustomDatastoreConfig(datastoreConfig) &&
        datastoreConfig.cachePath
      ) {
        const namespace = datastoreConfig.namespace;
        cliCtx.logger
          .debug`Pulling ${datastoreConfig.type} so the catalog knows every checkout's data`;
        const pulled = await runBoundedSync(
          datastoreConfig.type,
          "pull",
          resolveSyncTimeoutMs(datastoreConfig),
          (signal) =>
            syncService.pullChanged({
              signal,
              ...(namespace ? { namespace } : {}),
            }),
        );
        if (pulled !== 0) repoContext.catalogStore.invalidate();
      }

      const ctx = libSwampContextForRepo(repoContext, {
        logger: cliCtx.logger,
      });
      const deps = await createModelReconnectDeps({
        definitionRepo: repoContext.definitionRepo,
        autoDefinitionRepo: repoContext.autoDefinitionRepo,
        dataRepo: repoContext.unifiedDataRepo,
        dataQueryService: repoContext.dataQueryService,
      });
      const input = {
        name,
        ...(options.id === undefined ? {} : { id: options.id as string }),
      };

      let planned;
      try {
        planned = await modelReconnectPlan(ctx, deps, input);
      } catch (error) {
        if (isSwampError(error)) {
          throw carryModelWording(
            error,
            new UserError(error.message, error.code),
          );
        }
        throw error;
      }
      const { plan } = planned;

      let write = options.yes === true;
      let shownPlan: typeof plan | undefined;
      if (!write && !plan.alreadyConnected && cliCtx.outputMode === "log") {
        logReconnectPlan(plan, syntax.surface);
        shownPlan = plan;
        write = await promptConfirmation(
          `Bind ${name} to ${plan.target.id}?`,
        );
        if (!write) {
          renderModelReconnectCancelled(cliCtx.outputMode);
          return;
        }
      }

      const renderer = createModelReconnectRenderer(
        cliCtx.outputMode,
        syntax.surface,
        shownPlan,
      );
      if (!write || plan.alreadyConnected) {
        await consumeStream(
          modelReconnect(ctx, deps, { ...input, write: false }),
          renderer.handlers(),
        );
        return;
      }

      const lockResult = await acquireModelLocks(
        datastoreConfig,
        // the shadow's too: a run holding it could push the old binding back
        [
          { modelType: plan.type, modelId: plan.target.id },
          ...(plan.current
            ? [{ modelType: plan.type, modelId: plan.current.id }]
            : []),
        ],
        repoDir,
        syncService,
        repoContext.catalogStore,
      );
      if (lockResult.synced) repoContext.catalogStore.invalidate();
      await runCommandInRootUnit(
        repoContext,
        {
          push: () => lockResult.push(),
          release: lockResult.release,
          onCleanupError: (releaseError) => {
            cliCtx.logger.warn("Failed to release locks: {error}", {
              error: releaseError instanceof Error
                ? releaseError.message
                : String(releaseError),
            });
          },
        },
        async () => {
          // planned again under the lock: another checkout may have moved it
          await consumeStream(
            modelReconnect(ctx, deps, {
              name,
              id: plan.target.id,
              write: true,
              expectedCurrentId: plan.current?.id ?? null,
            }),
            renderer.handlers(),
          );
        },
      );
    },
  );
  return recordDefiningModule(command, import.meta.url);
}
