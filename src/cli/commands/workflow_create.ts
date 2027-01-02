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
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createWorkflowCreateDeps,
  workflowCreate,
  type WorkflowCreateData,
} from "../../libswamp/workflows/create.ts";
import { createWorkflowCreateRenderer } from "../../presentation/renderers/workflow_create.ts";
import type { WorkflowDraft } from "../../domain/workflows/workflow_draft.ts";
import {
  type CommandContext,
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoUnlocked } from "../repo_context.ts";
import { runManagedConfigMutation } from "../managed_config_sync.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowCreateResponse } from "../../serve/protocol.ts";
import { WorkflowCreateReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/** undefined without --from, and "shown" when there is nothing to save */
async function draftOf(
  cliCtx: CommandContext,
  options: AnyOptions,
  name: string,
  target?: { server: string; token?: string },
): Promise<WorkflowDraft | "shown" | undefined> {
  if (options.from === undefined) return undefined;
  const { draftWorkflow } = await import("./workflow_create_from.ts");
  return await draftWorkflow(cliCtx, options, name, target) ?? "shown";
}

export const workflowCreateCommand = withRemoteOptions(
  new Command()
    .description("Create a new workflow")
    .example("Create a workflow", "swamp workflow create deploy-pipeline")
    .example(
      "Review a workflow that a method drafts, then save it",
      "swamp workflow create low-disk --from my-agent.draft",
    )
    .arguments("<name:string>")
    .option(
      "--from <method:string>",
      "Create it from what a read-only method drafts (<behavior>.<method>). Shows the draft and asks before it saves",
    )
    .option(
      "--input <value:string>",
      "Input for the method in --from (key=value or JSON)",
      { collect: true, depends: ["from"] },
    )
    .option(
      "--digest <digest:string>",
      "Save without a question if the draft still has this digest, which --json shows",
      { depends: ["from"] },
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions, name: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "workflow",
    "create",
  ]);
  cliCtx.logger.debug`Creating workflow: name=${name}`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const draft = await draftOf(cliCtx, options, name, { server, token });
    if (draft === "shown") return;
    const response = await requestServerResponse<WorkflowCreateResponse>(
      { server, token },
      draft
        ? {
          type: "workflow.create_from_draft",
          payload: { name, workflow: draft.content },
        }
        : { type: "workflow.create", payload: { name } },
      WorkflowCreateReplySchema,
    );
    const renderer = createWorkflowCreateRenderer(cliCtx.outputMode);
    renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as WorkflowCreateData,
    });
    return;
  }

  const draft = await draftOf(cliCtx, options, name);
  if (draft === "shown") return;

  const { repoDir, repoContext, syncService, datastoreConfig } =
    await requireInitializedRepoUnlocked({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

  const markerRepo = new RepoMarkerRepository();
  const marker = await markerRepo.read(RepoPath.create(repoDir));

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = createWorkflowCreateDeps(repoDir);
  const renderer = createWorkflowCreateRenderer(cliCtx.outputMode);
  await runManagedConfigMutation(
    repoContext,
    syncService,
    datastoreConfig,
    marker,
    "workflow create",
    () =>
      consumeStream(
        workflowCreate(ctx, deps, {
          name,
          ...(draft ? { drafted: draft.workflow } : {}),
        }),
        renderer.handlers(),
      ),
  );

  cliCtx.logger.debug("Workflow create command completed");
});
