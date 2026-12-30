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
  createServerTokenListDeps,
  serverTokenList,
  type ServerTokenListData,
  type ServerTokenListEvent,
} from "../../libswamp/access/token_list.ts";
import { renderServerTokenList } from "../../presentation/output/access_token_output.ts";
import {
  commandTargetOf,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { AccessTokenListResponse } from "../../serve/protocol.ts";
import { AccessTokenListReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const accessTokenListCommand = withRemoteOptions(
  new Command()
    .name("list")
    .description(
      "List server tokens: state, principal, expiry, and last use",
    )
    .example("List all tokens", "swamp access token list")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "access",
    "token",
    "list",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<AccessTokenListResponse>(
      { server, token },
      { type: "access.token.list", payload: {} },
      AccessTokenListReplySchema,
    );
    renderServerTokenList(
      response.data as unknown as ServerTokenListData,
      cliCtx.outputMode,
      commandTargetOf(options),
    );
    return;
  }

  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  });

  const libCtx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = createServerTokenListDeps(repoContext);

  await consumeStream(
    serverTokenList(libCtx, deps),
    withDefaults<ServerTokenListEvent>({
      completed: (event) => {
        renderServerTokenList(
          event.data,
          cliCtx.outputMode,
          commandTargetOf(options),
        );
      },
      error: (event) => {
        throw new UserError(event.error.message);
      },
    }),
  );

  cliCtx.logger.debug("Server token list command completed");
});
