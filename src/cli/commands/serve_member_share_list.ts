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

import { ShareListReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { UserError } from "../../domain/errors.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  shareList,
  type ShareListEvent,
} from "../../libswamp/serve/share_list.ts";
import { renderShareList } from "../../presentation/output/serve_member_output.ts";
import type { FederationShareListResponse } from "../../serve/protocol.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import { openLocalHubForShares } from "./serve_member_local.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const serveMemberShareListCommand = withRemoteOptions(
  new Command()
    .name("list")
    .description(
      "List the shares this hub stores, every member's or one member's (experimental)",
    )
    .example("List every stored share", "swamp serve member share list")
    .example(
      "List the shares of edge-1",
      "swamp serve member share list edge-1",
    )
    .arguments("[member:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--config <path:string>",
      "Path to the serve config file that makes this repository a hub (default: .swamp/serve.yaml)",
    ),
).action(async function (options: AnyOptions, member?: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "serve",
    "member",
    "share",
    "list",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(server, options);
    const response = await requestServerResponse<FederationShareListResponse>(
      { server, token },
      {
        type: "federation.share.list",
        payload: member === undefined ? {} : { member },
      },
      ShareListReplySchema,
    );
    renderShareList(response, cliCtx.outputMode);
    return;
  }

  const hub = await openLocalHubForShares({
    repoDir: resolveRepoDir(options.repoDir),
    config: options.config as string | undefined,
    outputMode: cliCtx.outputMode,
  });
  await consumeStream(
    shareList(createLibSwampContext({ logger: cliCtx.logger }), {
      shares: hub,
    }, { member }),
    withDefaults<ShareListEvent>({
      completed: (event) => {
        renderShareList(event.data, cliCtx.outputMode);
      },
      error: (event) => {
        throw new UserError(event.error.message, event.error.code);
      },
    }),
  );
});
