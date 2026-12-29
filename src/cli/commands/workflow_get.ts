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
import { markConfigLoaded } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createWorkflowGetDeps,
  workflowGet,
  type WorkflowGetData,
} from "../../libswamp/workflows/get.ts";
import { createWorkflowGetRenderer } from "../../presentation/renderers/workflow_get.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowGetResponse } from "../../serve/protocol.ts";
import { WorkflowGetReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workflowGetCommand = withRemoteOptions(
  new Command()
    .name("get")
    .description("Show details of a workflow")
    .example("Show workflow details", "swamp workflow get deploy-pipeline")
    .example("Show workflow DAG", "swamp workflow get deploy-pipeline --graph")
    .arguments("<workflow_id_or_name:workflow_name>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--graph",
      "Render the workflow as a dependency graph",
    ),
  // @ts-expect-error - Cliffy custom type returns unknown instead of string
).action(async function (options: AnyOptions, workflowIdOrName: string) {
  const cliCtx = createContext(options as GlobalOptions, ["workflow", "get"]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<WorkflowGetResponse>(
      { server, token },
      {
        type: "workflow.get",
        payload: { workflowIdOrName },
      },
      WorkflowGetReplySchema,
    );
    const graph = Boolean(options.graph);
    const renderer = createWorkflowGetRenderer(cliCtx.outputMode, { graph });
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as WorkflowGetData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  cliCtx.logger.debug`Getting workflow: ${workflowIdOrName}`;

  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  });

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = createWorkflowGetDeps(repoContext.workflowRepo);

  const graph = Boolean(options.graph);
  const renderer = createWorkflowGetRenderer(cliCtx.outputMode, { graph });
  const handlers = renderer.handlers();
  await consumeStream(
    workflowGet(ctx, deps, workflowIdOrName),
    {
      ...handlers,
      completed: (e) => {
        markConfigLoaded(repoContext, "workflow", e.data.name);
        return handlers.completed(e);
      },
    },
  );

  cliCtx.logger.debug("Workflow get command completed");
});
