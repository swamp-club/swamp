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

import { DataVersionsReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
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
import { refuseIgnoredBehaviorType } from "../behavior_type_option.ts";
import type { DataVersionsResponse } from "../../serve/protocol.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDataVersionsDeps,
  dataVersions,
  type DataVersionsData,
} from "../../libswamp/data/versions.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createDataVersionsRenderer } from "../../presentation/renderers/data_versions.ts";
import { UserError } from "../../domain/errors.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const dataVersionsCommand = withRemoteOptions(
  new Command()
    .name("versions")
    .description("List all versions of specific data")
    .example("List all versions", "swamp data versions my-server system-info")
    .example(
      "List using flags",
      "swamp data versions --behavior my-server --name system-info",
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

    if (!modelIdOrName || !dataName) {
      throw new UserError(
        "Both behavior and data name are required. Use positional arguments (swamp data versions <behavior> <name>) or flags (--behavior <behavior> --name <name>).",
      );
    }

    const cliCtx = createContext(options as GlobalOptions, [
      "data",
      "versions",
    ]);

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      const response = await requestServerResponse<DataVersionsResponse>(
        { server, token },
        {
          type: "data.versions",
          payload: {
            modelIdOrName,
            dataName,
            modelType: options.behaviorType as string | undefined,
          },
        },
        DataVersionsReplySchema,
      );
      refuseIgnoredBehaviorType(
        options.behaviorType as string | undefined,
        response.data as { modelType?: string },
      );
      const renderer = createDataVersionsRenderer(cliCtx.outputMode);
      await consumeStream(
        (async function* () {
          yield {
            kind: "completed" as const,
            data: response.data as unknown as DataVersionsData,
          };
        })(),
        renderer.handlers(),
      );
      return;
    }

    cliCtx.logger
      .debug`Listing versions: model=${modelIdOrName}, name=${dataName}`;

    const { repoDir, repoContext, datastoreResolver } =
      await requireInitializedRepoReadOnly({
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: cliCtx.outputMode,
      });

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const deps = createDataVersionsDeps(
      repoDir,
      datastoreResolver,
      repoContext.unifiedDataRepo,
      repoContext.definitionRepo,
      repoContext.catalogStore,
    );

    const renderer = createDataVersionsRenderer(cliCtx.outputMode);
    await consumeStream(
      dataVersions(ctx, deps, {
        modelIdOrName,
        dataName,
        modelType: options.behaviorType as string | undefined,
      }),
      renderer.handlers(),
    );

    cliCtx.logger.debug("Data versions command completed");
  },
);
