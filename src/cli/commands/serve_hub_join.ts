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
import { isAbsolute, join, relative, resolve, SEPARATOR } from "@std/path";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { UserError } from "../../domain/errors.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { hubJoin, type HubJoinEvent } from "../../libswamp/serve/hub_join.ts";
import { renderHubJoin } from "../../presentation/output/serve_hub_output.ts";
import {
  resolveServePath,
  SERVE_CONFIG_PATH,
  serveConfigTextVersion2Readiness,
} from "../../serve/serve_config.ts";
import { writeServeConfig } from "../../serve/serve_config_upgrade.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

function realPath(path: string): string {
  try {
    return Deno.realPathSync(path);
  } catch {
    return path;
  }
}

/** a token file inside the repository is named relative to it, as serve.yaml paths resolve */
function tokenFileAsWritten(repoDir: string, absolute: string): string {
  const inRepo = relative(realPath(repoDir), realPath(absolute));
  return inRepo === ".." || inRepo.startsWith(`..${SEPARATOR}`) ||
      isAbsolute(inRepo)
    ? absolute
    : inRepo.replaceAll("\\", "/");
}

export const serveHubJoinCommand = new Command()
  .name("join")
  .description(
    "Make this serve a member of a federation hub: writes the federation block into serve.yaml, " +
      "creating the file or moving it to version 2 first, and never starts serve " +
      "(serve federation is a preview feature)",
  )
  .example(
    "Join a hub with a token saved to a file",
    "swamp serve hub join https://hub.example.com --token-file join-token.txt",
  )
  .arguments("<hub-url:string>")
  .option(
    "--token-file <path:string>",
    "File holding the join token from swamp serve member token create on the hub (never read here; serve reads it once to join); a relative path resolves against the current directory",
    { required: true },
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "--config <path:string>",
    "Path to the serve config file to write (default: .swamp/serve.yaml; a relative path resolves against the repository)",
  )
  .action(async function (options: AnyOptions, hubUrl: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "serve",
      "hub",
      "join",
    ]);
    const repoDir = resolveRepoDir(options.repoDir);
    const config = options.config as string | undefined;
    const configPath = config === undefined
      ? join(repoDir, SERVE_CONFIG_PATH)
      : resolveServePath(repoDir, config);
    const tokenFileAbsolute = resolve(options.tokenFile as string);
    await consumeStream(
      hubJoin(
        createLibSwampContext({ logger: cliCtx.logger }),
        {
          readConfig: () =>
            Deno.readTextFile(configPath).catch((error) => {
              if (error instanceof Deno.errors.NotFound) return null;
              throw error;
            }),
          readiness: (text) =>
            serveConfigTextVersion2Readiness(text, configPath, repoDir),
          writeConfig: (text) => writeServeConfig(configPath, text),
          tokenFileExists: () =>
            Deno.stat(tokenFileAbsolute).then(
              (info) => info.isFile,
              () => false,
            ),
        },
        {
          configPath,
          defaultConfig: config === undefined,
          hubUrl,
          tokenFile: tokenFileAsWritten(repoDir, tokenFileAbsolute),
        },
      ),
      withDefaults<HubJoinEvent>({
        completed: (event) => {
          renderHubJoin(event.data, cliCtx.outputMode);
        },
        error: (event) => {
          throw new UserError(event.error.message, event.error.code);
        },
      }),
    );
  });
