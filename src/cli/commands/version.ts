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

import { ServerVersionReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createVersionDeps,
  version,
  type VersionData,
} from "../../libswamp/version.ts";
import { createVersionRenderer } from "../../presentation/renderers/version.ts";
import { createContext, type GlobalOptions } from "../context.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import { GIT_SHA, VERSION } from "../../infrastructure/runtime/build_info.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";

export function getVersionData(): VersionData {
  return { version: VERSION };
}

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const versionCommand = withRemoteOptions(
  new Command()
    .description("Display the version of swamp"),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, ["version"]);
  cliCtx.logger.debug("Executing version command");

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<
      { version: string; gitSha: string }
    >(
      { server, token },
      { type: "server.version" },
      ServerVersionReplySchema,
    );
    if (cliCtx.outputMode === "json") {
      console.log(JSON.stringify({
        server: { version: response.version, gitSha: response.gitSha },
        client: { version: VERSION, gitSha: GIT_SHA },
      }));
    } else {
      console.log(
        `server: ${escapeControlCharacters(String(response.version))} (${
          escapeControlCharacters(String(response.gitSha))
        })`,
      );
      console.log(`client: ${VERSION} (${GIT_SHA})`);
    }
    return;
  }

  cliCtx.logger
    .debug`Output mode: ${cliCtx.outputMode}, verbosity: ${cliCtx.verbosity}`;

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = createVersionDeps();
  const renderer = createVersionRenderer(cliCtx.outputMode);
  await consumeStream(
    version(ctx, deps, { version: VERSION }),
    renderer.handlers(),
  );

  cliCtx.logger.debug("Version command completed");
});
