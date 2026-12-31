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
import { renderLocalDownEvent } from "../../presentation/output/serve_local_output.ts";
import { runLocalDown } from "../../serve/host/local_down_runner.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { createLocalDownDeps } from "../local_serve_state.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const serveLocalDownCommand = new Command()
  .name("down")
  .description(
    "Stop serving this repo, so its commands run here again. Work in progress is interrupted and named. The serve host keeps running for other repos.",
  )
  .example("Stop serving this repo", "swamp serve local down")
  .example("Let running work finish first", "swamp serve local down --wait")
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option("--wait", "Wait for running work to finish before stopping")
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "local",
      "down",
    ]);
    const deps = createLocalDownDeps(
      resolveRepoDir(options.repoDir as string | undefined),
    );
    for await (
      const event of runLocalDown(deps, { wait: options.wait === true })
    ) {
      renderLocalDownEvent(event, ctx.outputMode);
    }
  });
