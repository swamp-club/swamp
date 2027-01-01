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
import { resolve } from "@std/path";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import { profileOptsOutOfTelemetry } from "../../infrastructure/profile/active_profile_state.ts";
import { renderLocalUpEvent } from "../../presentation/output/serve_local_output.ts";
import { runLocalDown } from "../../serve/host/local_down_runner.ts";
import { runLocalUp } from "../../serve/host/local_up_runner.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { createLocalUpDeps } from "../local_serve_deps.ts";
import {
  createLocalDownDeps,
  localServeProblems,
} from "../local_serve_state.ts";
import { isTelemetryDisabled } from "../telemetry_integration.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const serveLocalUpCommand = new Command()
  .name("up")
  .description(
    "Serve this repo in the background on this computer, so its lifecycles react without a terminal kept open. " +
      "Registers the repo as a workspace if it is not one, starts the serve host if none runs, and prints the address. Safe to run again.",
  )
  .example("Serve this repo", "swamp serve local up")
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "--no-service",
    "Start the serve host as a background process, not as a login service that comes back after a restart",
  )
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "local",
      "up",
    ]);
    const abort = new AbortController();
    const onSignal = () => abort.abort();
    Deno.addSignalListener("SIGINT", onSignal);
    try {
      const repoDir = resolveRepoDir(options.repoDir as string | undefined);
      const deps = createLocalUpDeps({
        repoDir,
        problems: () => localServeProblems(repoDir),
        undo: async ({ installedService }) => {
          const down = runLocalDown(createLocalDownDeps(repoDir), {
            force: true,
            leaveService: !installedService,
          });
          for await (const _event of down);
        },
        swampHome: resolve(getSwampDataDir()),
        configDir: resolve(getSwampConfigDir()),
        noService: options.service === false,
        signal: abort.signal,
        logger: ctx.logger,
        telemetryOff: isTelemetryDisabled(Deno.args) ||
          profileOptsOutOfTelemetry(),
      });
      for await (const event of runLocalUp(deps)) {
        renderLocalUpEvent(event, ctx.outputMode);
      }
    } finally {
      Deno.removeSignalListener("SIGINT", onSignal);
    }
  });
