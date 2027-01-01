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
    "Stop serving this repo, so its commands run here again. Waits for running work to finish first. The serve host keeps running for other repos.",
  )
  .example("Stop serving this repo", "swamp serve local down")
  .example("Cut off running work", "swamp serve local down --force")
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "--force",
    "Stop now and cut off work that does not end within a short while. A stage that is cut off can do its paid work again (not an alias for --yes)",
  )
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
      const event of runLocalDown(deps, { force: options.force === true })
    ) {
      renderLocalDownEvent(event, ctx.outputMode);
    }
  });
