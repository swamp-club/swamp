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

import { DataPruneReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDataPruneDeps,
  dataPrune,
  type DataPruneData,
  type DataPrunePreview,
  dataPrunePreview,
} from "../../libswamp/data/prune.ts";
import {
  allLeftOutText,
  createDataPruneRenderer,
  prunedByOlderServe,
  renderDataPruneCancelled,
  renderDataPruneLeftOut,
  renderDataPrunePreview,
} from "../../presentation/renderers/data_prune.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  libSwampContextForRepo,
  requireInitializedRepo,
  requireInitializedRepoReadOnly,
  resolveManagedConfigPaths,
} from "../repo_context.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { beginOutcome, holdFromOutcome } from "../committed_output.ts";
import { runInCoordinatorRoot } from "../coordinator_root.ts";
import { promptConfirmation } from "../prompt_helpers.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { DataPruneResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const dataPruneCommand = withRemoteOptions(
  new Command()
    .name("prune")
    .description(
      "Reclaim orphaned data whose owning behavior definition no longer exists.\n" +
        "Unlike `data gc` (which enforces each behavior's declared lifetime and\n" +
        "version-cap), prune removes data left behind when a behavior definition is\n" +
        "deleted or migrated away. Deletion is irreversible; use --dry-run first.\n\n" +
        "Where a team shares the datastore, data that others recorded, or may have, is\n" +
        "left out and listed. --include-others reclaims it too, for everyone.\n" +
        '"Recorded by" names whoever last wrote each record that is still kept.\n\n' +
        "A serve without sign-in cannot tell its members apart. If the datastore is\n" +
        "claimed, what members sent through serve is left out. If it is not, that data\n" +
        "is reclaimed; only data recorded under a member's name is left out.\n\n" +
        "Errors follow the --json envelope and exit codes in 'swamp --help'. Error codes\n" +
        'this command reports (match on "code", not the message):\n\n' +
        "    definitions_unreadable  A definition or workflow file that may own the data is empty, missing from an installed extension, has lost its jobs section or cannot be read; nothing was deleted",
    )
    .example(
      "Preview orphaned data that would be reclaimed",
      "swamp data prune --dry-run",
    )
    .example("Reclaim orphaned data", "swamp data prune --force")
    .example(
      "Run non-interactively in JSON mode (no prompt, structured output)",
      "swamp data prune --json",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("--dry-run", "Show what would be reclaimed without deleting")
    .option(
      "--include-others",
      "Also reclaim data others recorded, or may have, and data in the datastore whose behavior this checkout had refused",
    )
    .option("-y, --yes", "Skip confirmation prompt")
    .option("-f, --force", "Skip confirmation prompt (alias for --yes)"),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, ["data", "prune"]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<DataPruneResponse>(
      { server, token },
      {
        type: "data.prune",
        payload: {
          dryRun: !!options.dryRun,
          ...(options.includeOthers ? { includeOthers: true } : {}),
        },
      },
      DataPruneReplySchema,
    );
    const renderer = createDataPruneRenderer(cliCtx.outputMode);
    renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as DataPruneData,
    });
    const warning = prunedByOlderServe(response.data as Partial<DataPruneData>);
    if (warning !== undefined) cliCtx.logger.warn(warning);
    return;
  }

  const repoOpts = {
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  };
  const { repoDir, repoContext, datastoreResolver } = options.dryRun
    ? await requireInitializedRepoReadOnly(repoOpts)
    : await requireInitializedRepo(repoOpts);

  await runInCoordinatorRoot(
    repoContext,
    async () => {
      const ctx = libSwampContextForRepo(repoContext, {
        logger: cliCtx.logger,
      });
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(repoDir),
      );
      const deps = createDataPruneDeps(
        repoDir,
        {
          extensionWorkflowRepo: repoContext.extensionWorkflowRepo,
          lockfilePath: resolveManagedConfigPaths(repoDir, marker).lockfilePath,
        },
        datastoreResolver,
        repoContext.unifiedDataRepo,
        repoContext.definitionRepo,
        repoContext.dataRecorders?.(),
      );
      const includeOthers = !!options.includeOthers;
      let shown: DataPrunePreview["leftOut"] | undefined;

      if (
        cliCtx.outputMode === "log" && !options.yes && !options.force &&
        !options.dryRun
      ) {
        const preview = await dataPrunePreview(ctx, deps, includeOthers);
        if (preview.items.length === 0) {
          beginOutcome();
          renderDataPruneLeftOut(preview.leftOut);
          console.log(
            preview.leftOut.length > 0
              ? `${allLeftOutText()}.`
              : "No orphaned data to reclaim.",
          );
          return;
        }

        renderDataPrunePreview(preview, cliCtx.outputMode);
        shown = preview.leftOut;
        const confirmed = await promptConfirmation(
          "Reclaim this orphaned data?",
        );
        if (!confirmed) {
          beginOutcome();
          renderDataPruneCancelled(cliCtx.outputMode);
          return;
        }
      }

      const renderer = createDataPruneRenderer(cliCtx.outputMode, shown);
      await consumeStream(
        dataPrune(ctx, deps, { dryRun: !!options.dryRun, includeOthers }),
        holdFromOutcome(renderer.handlers()),
      );
    },
    // status lines stream in log mode; the result waits for the commit.
    cliCtx.outputMode === "log" ? "live-until-outcome" : "held",
  );
});
