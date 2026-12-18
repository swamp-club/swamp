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

import {
  DataGetPartReplySchema,
  DataGetReplySchema,
} from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDataGetDeps,
  dataGet,
  type DataGetData,
} from "../../libswamp/data/get.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createDataGetRenderer,
  renderDataGet,
} from "../../presentation/renderers/data_get.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  formatCommandTarget,
  type RequestResponseOptions,
  requestServerParts,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type {
  DataGetInPartsPayload,
  DataGetPayload,
  DataGetResponse,
} from "../../serve/protocol.ts";
import { assembleDataGetContent } from "../../serve/data_get_parts.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { UserError } from "../../domain/errors.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/** content in parts, so no reply is one string; a serve that predates them replies whole */
export async function requestRemoteDataGet(
  target: RequestResponseOptions,
  payload: DataGetPayload,
): Promise<DataGetData> {
  const inParts: DataGetInPartsPayload = { ...payload, inParts: true };
  const { payload: reply, parts } = await requestServerParts<DataGetResponse>(
    target,
    { type: "data.get", payload: inParts },
    { reply: DataGetReplySchema, part: DataGetPartReplySchema },
  );
  const data = reply.data as unknown as DataGetData;
  // a serve that predates modelType drops it and reads the first owner of the name
  if (
    payload.modelType !== undefined &&
    !sameModelType(data.modelType, payload.modelType)
  ) {
    throw new UserError(
      `The server read a ${data.modelType} behavior instead of ${payload.modelType}; ` +
        "it predates --behavior-type, so upgrade it or read with swamp data query.",
    );
  }
  if (reply.contentParts === undefined) return data;
  data.content = assembleDataGetContent(
    parts,
    reply.contentParts,
    reply.contentLength,
  );
  return data;
}

function sameModelType(read: string, asked: string): boolean {
  try {
    return ModelType.create(read).equals(ModelType.create(asked));
  } catch {
    return false;
  }
}

export const dataGetCommand = withRemoteOptions(
  new Command()
    .name("get")
    .description(
      "(Deprecated) Get data by behavior and name, or by workflow. Use 'swamp data query' instead; each read prints the equivalent query.",
    )
    .example(
      "Preferred: read the same data with data query",
      `swamp data query 'model("my-server") && name == "system-info"' --select content`,
    )
    .example("Get latest data", "swamp data get my-server system-info")
    .example(
      "Get using flags",
      "swamp data get --behavior my-server --name system-info",
    )
    .example(
      "Choose among behaviors of several types that share a name",
      "swamp data get edge-1 <data_name> --behavior-type swamp/serve-share",
    )
    .example(
      "Get a specific version",
      "swamp data get my-server system-info --version 2",
    )
    .example(
      "Get workflow data from the latest run",
      "swamp data get --workflow deploy <data-name>",
    )
    .example(
      "Metadata only",
      "swamp data get my-server system-info --no-content",
    )
    .example(
      "From a remote server",
      "swamp data get my-server system-info --server wss://demo.swamp-club.ai",
    )
    .arguments("[behavior_id_or_name:behavior_name] [data_name:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--behavior, --model <behavior:string>",
      "Behavior name or ID (alternative to positional argument; --model is the kept legacy spelling)",
    )
    .option(
      "--behavior-type <type:string>",
      "Read the behavior of this type, when behaviors of several types share the name",
    )
    .option(
      "--name <name:string>",
      "Data name (alternative to positional argument)",
    )
    .option(
      "--version <version:number>",
      "Specific version (defaults to latest)",
    )
    .option(
      "--workflow <name:string>",
      "Get data produced by a workflow",
    )
    .option(
      "--run <run_id:string>",
      "Specific workflow run ID (defaults to latest)",
    )
    .option(
      "--no-content",
      "Show metadata only, without content",
    ),
).action(
  // @ts-expect-error - Cliffy custom type returns unknown instead of string
  async function (
    options: AnyOptions,
    positionalModel?: string,
    positionalName?: string,
  ) {
    const modelIdOrName = (options.behavior as string | undefined) ??
      positionalModel;
    const dataName = (options.name as string | undefined) ?? positionalName;

    const cliCtx = createContext(options as GlobalOptions, ["data", "get"]);

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      const data = await requestRemoteDataGet({ server, token }, {
        modelIdOrName,
        modelType: options.behaviorType as string | undefined,
        dataName,
        workflowName: options.workflow as string | undefined,
        runId: options.run as string | undefined,
        version: options.version as number | undefined,
        includeContent: options.content !== false,
      });
      await renderDataGet(
        data,
        cliCtx.outputMode,
        {
          commandTarget: formatCommandTarget({
            server: options.server as string | undefined,
          }),
        },
      );
      return;
    }

    const { repoDir, repoContext, datastoreResolver } =
      await requireInitializedRepoReadOnly({
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: cliCtx.outputMode,
      });

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const deps = {
      ...createDataGetDeps(
        repoDir,
        datastoreResolver,
        repoContext.unifiedDataRepo,
        repoContext.workflowRepo,
        undefined,
        repoContext.catalogStore,
      ),
      retentionWatermarks: repoContext.retentionWatermarks,
    };

    const renderer = createDataGetRenderer(cliCtx.outputMode, {
      commandTarget: formatCommandTarget({
        repoDir: options.repoDir as string | undefined,
      }),
    });
    await consumeStream(
      dataGet(ctx, deps, {
        modelIdOrName,
        modelType: options.behaviorType as string | undefined,
        dataName,
        workflowName: options.workflow as string | undefined,
        runId: options.run as string | undefined,
        version: options.version as number | undefined,
        includeContent: options.content !== false,
        repoDir,
      }),
      renderer.handlers(),
    );

    cliCtx.logger.debug("Data get command completed");
  },
);
