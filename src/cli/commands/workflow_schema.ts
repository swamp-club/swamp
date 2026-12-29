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
import { groupCommandAction } from "../group_action.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  workflowSchema,
  type WorkflowSchemaData,
} from "../../libswamp/workflows/schema.ts";
import { createWorkflowSchemaRenderer } from "../../presentation/renderers/workflow_schema.ts";
import { createContext, type GlobalOptions } from "../context.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowSchemaResponse } from "../../serve/protocol.ts";
import { WorkflowSchemaReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workflowSchemaGetCommand = withRemoteOptions(
  new Command()
    .description("Get the schema for workflow files")
    .example("Get workflow schema", "swamp workflow schema get"),
).action(async function (options: AnyOptions) {
  const ctx = createContext(options as GlobalOptions, [
    "workflow",
    "schema",
    "get",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<WorkflowSchemaResponse>(
      { server, token },
      {
        type: "workflow.schema",
        payload: {},
      },
      WorkflowSchemaReplySchema,
    );
    const renderer = createWorkflowSchemaRenderer(ctx.outputMode);
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as WorkflowSchemaData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  const lctx = createLibSwampContext({ logger: ctx.logger });
  const renderer = createWorkflowSchemaRenderer(ctx.outputMode);
  await consumeStream(workflowSchema(lctx), renderer.handlers());

  ctx.logger.debug("Workflow schema get command completed");
});

export const workflowSchemaCommand = new Command()
  .name("schema")
  .description("Workflow schema commands")
  .action(groupCommandAction)
  .command("get", workflowSchemaGetCommand);
