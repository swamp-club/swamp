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

import { RunGcReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createRunGcDeps,
  DEFAULT_WORKFLOW_RUN_RETENTION_DAYS,
  runGc,
  type RunGcData,
  runGcInputFromPolicy,
  runGcPreview,
  runGcWorkflowNotFoundMessage,
} from "../../libswamp/data/run_gc.ts";
import { findWorkflowByIdOrName } from "../../domain/workflows/workflow_lookup.ts";
import { UserError } from "../../domain/errors.ts";
import { parseDuration } from "../../libswamp/data/search.ts";
import {
  createRunGcRenderer,
  renderRunGcCancelled,
  renderRunGcPreview,
} from "../../presentation/renderers/run_gc.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  libSwampContextForRepo,
  requireInitializedRepo,
  requireInitializedRepoReadOnly,
} from "../repo_context.ts";
import { runInCoordinatorRoot } from "../coordinator_root.ts";
import { promptConfirmation } from "../prompt_helpers.ts";
import {
  requestServerResponse,
  requireRunGcWorkflowScope,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { RunGcResponse } from "../../serve/protocol.ts";
import { autoDefinitionRetentionSourcesOf } from "../../libswamp/retention/auto_definitions.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const runGcCommand = withRemoteOptions(
  new Command()
    .name("gc")
    .description(
      "Garbage-collect old workflow runs, their evaluated-workflow snapshots, and method outputs. Orphaned snapshots are removed once past retention. Running and suspended runs are never deleted regardless of age. When .swamp.yaml sets garbageCollection.autoDefinitions, idle auto-definitions (no data, no outputs) older than it are removed too.",
    )
    .example("Preview what would be collected", "swamp run gc --dry-run")
    .example("Run GC with default 30-day retention", "swamp run gc --force")
    .example("Delete runs older than 7 days", "swamp run gc --older-than 7d")
    .example(
      "Preview one workflow's runs past its retention",
      "swamp run gc --workflow ups-reconcile --dry-run",
    )
    .example(
      "Run non-interactively in JSON mode (no prompt, structured output)",
      "swamp run gc --json --older-than 14d",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("--dry-run", "Show what would be deleted without deleting")
    .option("-y, --yes", "Skip confirmation prompt")
    .option("-f, --force", "Skip confirmation prompt (alias for --yes)")
    .option(
      "--older-than <duration:string>",
      `Retention period for runs and outputs. Units: m=minutes, h=hours, d=days, w=weeks, mo=months, y=years (e.g. 7d, 2w, 1mo). Overrides .swamp.yaml garbageCollection and each workflow's own garbageCollection, except autoDefinitions, which only .swamp.yaml sets; default: ${DEFAULT_WORKFLOW_RUN_RETENTION_DAYS}d`,
    )
    .option(
      "--workflow <workflow:string>",
      "Collect only this workflow's runs, run logs, snapshots and wait records (name or ID); outputs and auto-definitions are left alone",
    ),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, ["run", "gc"]);

  const retentionDays = options.olderThan
    ? parseDuration(options.olderThan) / (24 * 60 * 60 * 1000)
    : undefined;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const workflow = options.workflow as string | undefined;
    if (workflow !== undefined) {
      await requireRunGcWorkflowScope({ server, token });
    }
    const response = await requestServerResponse<RunGcResponse>(
      { server, token },
      {
        type: "run.gc",
        payload: {
          dryRun: !!options.dryRun,
          ...(retentionDays === undefined ? {} : {
            workflowRunRetentionDays: retentionDays,
            outputRetentionDays: retentionDays,
          }),
          ...(workflow === undefined ? {} : { workflow }),
        },
      },
      RunGcReplySchema,
    );
    const renderer = createRunGcRenderer(cliCtx.outputMode);
    renderer.handlers().completed({
      kind: "completed",
      data: runGcDataFromServer(response.data),
    });
    return;
  }

  const repoOpts = {
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  };
  const { repoDir, repoContext, datastoreResolver, marker } = options.dryRun
    ? await requireInitializedRepoReadOnly(repoOpts)
    : await requireInitializedRepo(repoOpts);

  await runInCoordinatorRoot(repoContext, async () => {
    const ctx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });
    // a removing gc holds the datastore lock, which keeps runs from taking a
    // model lock, so none is tried
    const deps = createRunGcDeps(
      repoDir,
      datastoreResolver,
      repoContext.markDirty,
      repoContext.signalWaits,
      repoContext.continuationClaims?.store,
      autoDefinitionRetentionSourcesOf(repoContext),
      repoContext.workflowRepo,
    );

    const workflowArg = options.workflow as string | undefined;
    const workflow = workflowArg === undefined
      ? undefined
      : await findWorkflowByIdOrName(repoContext.workflowRepo, workflowArg);
    if (workflowArg !== undefined && !workflow) {
      throw new UserError(
        runGcWorkflowNotFoundMessage(workflowArg),
        "workflow_not_found",
      );
    }
    const gcInput = {
      ...runGcInputFromPolicy(
        !!options.dryRun,
        marker?.garbageCollection,
        retentionDays,
      ),
      ...(workflow
        ? { workflow: { id: workflow.id, name: workflow.name } }
        : {}),
    };

    if (
      cliCtx.outputMode === "log" && !options.yes && !options.force &&
      !options.dryRun
    ) {
      const preview = await runGcPreview(ctx, deps, gcInput);
      if (
        preview.workflowRunsToDelete === 0 && preview.outputsToDelete === 0 &&
        preview.evaluatedSnapshotsToDelete === 0 &&
        preview.autoDefinitionsToDelete === 0
      ) {
        cliCtx.logger.info("Nothing to clean up.");
        return;
      }

      renderRunGcPreview(preview, cliCtx.outputMode);
      const confirmed = await promptConfirmation(
        "Proceed with run garbage collection?",
      );
      if (!confirmed) {
        renderRunGcCancelled(cliCtx.outputMode);
        return;
      }
    }

    const renderer = createRunGcRenderer(cliCtx.outputMode);
    await consumeStream(
      runGc(ctx, deps, gcInput),
      renderer.handlers(),
    );
  });
});

/**
 * a server older than the CLI omits newer fields; they default to 0 so the
 * renderer never prints undefined or NaN.
 */
export function runGcDataFromServer(data: Record<string, unknown>): RunGcData {
  const { workflow, ...result } = data as unknown as RunGcData;
  return {
    ...result,
    ...(typeof workflow === "string" ? { workflow } : {}),
    evaluatedSnapshotsDeleted: result.evaluatedSnapshotsDeleted ?? 0,
    evaluatedSnapshotBytesReclaimed: result.evaluatedSnapshotBytesReclaimed ??
      0,
    autoDefinitionsDeleted: result.autoDefinitionsDeleted ?? 0,
    autoDefinitions: result.autoDefinitions ?? [],
  };
}
