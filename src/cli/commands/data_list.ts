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

import { DataListReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDataListDeps,
  dataList,
  type DataListData,
} from "../../libswamp/data/list.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import { refuseRunOfBehavior } from "../../libswamp/data/run_selector.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createDataListRenderer } from "../../presentation/renderers/data_list.ts";
import {
  type RequestResponseOptions,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import { refuseIgnoredBehaviorType } from "../behavior_type_option.ts";
import type {
  DataListPayload,
  DataListResponse,
} from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export async function requestRemoteDataList(
  target: RequestResponseOptions,
  payload: DataListPayload,
): Promise<DataListData> {
  // a serve that predates the refusal lists the newest versions
  const runRefused = refuseRunOfBehavior(payload);
  if (runRefused) throw userErrorFromSwampError(runRefused);
  const response = await requestServerResponse<DataListResponse>(
    target,
    { type: "data.list", payload },
    DataListReplySchema,
  );
  const data = response.data as unknown as DataListData;
  refuseIgnoredBehaviorType(payload.modelType, data);
  return data;
}

export const dataListCommand = withRemoteOptions(
  new Command()
    .name("list")
    .description("List all data for a behavior or workflow, grouped by type")
    .example("List all data for a behavior", "swamp data list my-server")
    .example("List using flag", "swamp data list --behavior my-server")
    .example("Filter by type", "swamp data list my-server --type output")
    .example("List workflow run data", "swamp data list --workflow deploy")
    .arguments("[behavior_id_or_name:behavior_name]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--behavior, --model <behavior:string>",
      "Behavior name or ID (alternative to positional argument; --model is the kept legacy spelling)",
    )
    .option(
      "--type <type:string>",
      "Filter by data type tag (log, file, resource, data, output)",
    )
    .option(
      "--behavior-type <type:string>",
      "The behavior's own type, when behaviors of several types share the name (not the data type tag --type filters by)",
    )
    .option(
      "--workflow <name:string>",
      "List data produced by a workflow",
    )
    .option(
      "--run <run_id:string>",
      "With --workflow, the ID of the run to read (defaults to the latest)",
    ),
).action(
  // @ts-expect-error - Cliffy custom type returns unknown instead of string
  async function (options: AnyOptions, positionalModel?: string) {
    const modelIdOrName = (options.behavior as string | undefined) ??
      positionalModel;
    const cliCtx = createContext(options as GlobalOptions, ["data", "list"]);

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      const data = await requestRemoteDataList({ server, token }, {
        modelIdOrName,
        modelType: options.behaviorType as string | undefined,
        workflowName: options.workflow as string | undefined,
        runId: options.run as string | undefined,
        typeFilter: options.type as string | undefined,
      });
      const renderer = createDataListRenderer(cliCtx.outputMode, false);
      renderer.handlers().completed({
        kind: "completed",
        data,
      });
      return;
    }

    const { repoDir, repoContext, datastoreResolver } =
      await requireInitializedRepoReadOnly(
        {
          repoDir: resolveRepoDir(options.repoDir),
          outputMode: cliCtx.outputMode,
        },
      );

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const namespace = datastoreResolver.config().namespace;
    const deps = createDataListDeps(
      repoDir,
      datastoreResolver,
      repoContext.unifiedDataRepo,
      namespace,
      repoContext.workflowRepo,
      undefined,
      repoContext.catalogStore,
    );

    const renderer = createDataListRenderer(cliCtx.outputMode, !!namespace);
    await consumeStream(
      dataList(ctx, deps, {
        modelIdOrName,
        modelType: options.behaviorType as string | undefined,
        workflowName: options.workflow as string | undefined,
        runId: options.run as string | undefined,
        typeFilter: options.type as string | undefined,
      }),
      renderer.handlers(),
    );

    cliCtx.logger.debug("Data list command completed");
  },
);
