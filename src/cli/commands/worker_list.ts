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

import { WorkerListReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { UserError } from "../../domain/errors.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createWorkerListDeps,
  workerList,
  type WorkerListData,
  type WorkerListEvent,
} from "../../libswamp/worker/list.ts";
import { renderWorkerList } from "../../presentation/output/worker_output.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkerListResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workerListCommand = withRemoteOptions(
  new Command()
    .name("list")
    .description(
      "List workers in the pool: status, event sources, labels, platform, and last seen",
    )
    .example("List connected workers", "swamp worker list")
    .example("Include disconnected workers", "swamp worker list --all")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("--all", "Include disconnected workers"),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "worker",
    "list",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const showAll = options.all ?? false;
    const response = await requestServerResponse<WorkerListResponse>(
      { server, token },
      {
        type: "worker.list",
        payload: { showAll },
      },
      WorkerListReplySchema,
    );
    renderWorkerList(
      response.data as unknown as WorkerListData,
      cliCtx.outputMode,
    );
    return;
  }

  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  });

  const libCtx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = createWorkerListDeps(
    repoContext.dataQueryService,
    repoContext.definitionRepo,
  );

  await consumeStream(
    workerList(libCtx, deps, {
      includeDisconnected: options.all ?? false,
    }),
    withDefaults<WorkerListEvent>({
      completed: (event) => {
        renderWorkerList(event.data, cliCtx.outputMode);
      },
      error: (event) => {
        throw new UserError(event.error.message);
      },
    }),
  );

  cliCtx.logger.debug("Worker list command completed");
});
