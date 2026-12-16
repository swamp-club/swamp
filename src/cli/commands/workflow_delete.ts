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
import { assertConfigEditCurrent } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { runAsUserConfigEdit } from "../../infrastructure/datastore_v3/config_edit_scope.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createWorkflowDeleteDeps,
  workflowDelete,
  type WorkflowDeleteData,
  workflowDeletePreview,
} from "../../libswamp/workflows/delete.ts";
import {
  createWorkflowDeleteRenderer,
  renderWorkflowDeleteCancelled,
} from "../../presentation/renderers/workflow_delete.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  libSwampContextForRepo,
  requireInitializedRepo,
} from "../repo_context.ts";
import { runInCoordinatorRoot } from "../coordinator_root.ts";
import { UserError } from "../../domain/errors.ts";
import { promptConfirmation } from "../prompt_helpers.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowDeleteResponse } from "../../serve/protocol.ts";
import {
  WorkflowDeletePartSchema,
  WorkflowDeleteReplySchema,
} from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workflowDeleteCommand = withRemoteOptions(
  new Command()
    .name("delete")
    .description("Delete a workflow and its run history")
    .example("Delete a workflow", "swamp workflow delete deploy-pipeline")
    .example("Force delete", "swamp workflow delete deploy-pipeline --force")
    .arguments("<workflow_id_or_name:workflow_name>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("-y, --yes", "Skip confirmation prompt")
    .option("-f, --force", "Skip confirmation prompt (alias for --yes)"),
).action(
  // @ts-expect-error - Cliffy custom type returns unknown instead of string
  async function (options: AnyOptions, workflowIdOrName: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "workflow",
      "delete",
    ]);
    cliCtx.logger.debug`Deleting workflow: ${workflowIdOrName}`;

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      const renderer = createWorkflowDeleteRenderer(cliCtx.outputMode);
      const handlers = renderer.handlers();
      const response = await requestServerResponse<WorkflowDeleteResponse>(
        {
          server,
          token,
          onPart: (part) => {
            const progress = WorkflowDeletePartSchema.safeParse(part);
            if (!progress.success) return;
            handlers.runs_deleted({
              kind: "runs_deleted",
              deleted: progress.data.deleted,
              total: progress.data.total,
            });
          },
        },
        {
          type: "workflow.delete",
          payload: { workflowIdOrName },
        },
        WorkflowDeleteReplySchema,
      );
      handlers.completed({
        kind: "completed",
        data: response.data as unknown as WorkflowDeleteData,
      });
      return;
    }

    const { repoDir, repoContext, datastoreResolver } =
      await requireInitializedRepo({
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: cliCtx.outputMode,
      });

    // pushes and releases the global lock when the command ends; the delete
    // stages and commits as a user's config edit
    await runAsUserConfigEdit(
      () =>
        runInCoordinatorRoot(repoContext, async () => {
          const ctx = libSwampContextForRepo(repoContext, {
            logger: cliCtx.logger,
          });
          const deps = createWorkflowDeleteDeps(
            repoDir,
            datastoreResolver,
            repoContext.markDirty,
            undefined,
            repoContext.signalWaits,
            repoContext.continuationClaims?.store,
          );

          let preview;
          try {
            preview = await workflowDeletePreview(ctx, deps, {
              workflowIdOrName,
            });
          } catch (error) {
            if ("code" in (error as Record<string, unknown>)) {
              throw new UserError((error as { message: string }).message);
            }
            throw error;
          }

          await assertConfigEditCurrent(repoContext, "workflow", preview.name);

          if (cliCtx.outputMode === "log" && !options.yes && !options.force) {
            const runWarning = preview.runCount > 0
              ? ` This will also delete ${preview.runCount} run${
                preview.runCount === 1 ? "" : "s"
              }.`
              : "";
            const confirmed = await promptConfirmation(
              `Delete workflow '${preview.name}' (${preview.id})?${runWarning}`,
            );
            if (!confirmed) {
              renderWorkflowDeleteCancelled(cliCtx.outputMode);
              return;
            }
          }

          const renderer = createWorkflowDeleteRenderer(cliCtx.outputMode);
          await consumeStream(
            workflowDelete(ctx, deps, { workflowIdOrName }),
            renderer.handlers(),
          );

          cliCtx.logger.debug("Workflow delete command completed");
        }),
      `the workflow definition "${workflowIdOrName}"`,
      "deleted",
    );
  },
);
