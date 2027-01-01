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
import { localServeHealth } from "../../domain/serve/local_serve.ts";
import { renderLocalServeStatus } from "../../presentation/output/serve_local_output.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { readLocalServe } from "../local_serve_state.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const serveLocalStatusCommand = new Command()
  .name("status")
  .description(
    "Say whether this repo's local serve is up and reacts to its lifecycles. Exits non-zero unless it is healthy.",
  )
  .example("Check this repo's serve", "swamp serve local status")
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "local",
      "status",
    ]);
    const report = await readLocalServe(
      resolveRepoDir(options.repoDir as string | undefined),
    );
    const health = localServeHealth(report.facts, new Date());
    renderLocalServeStatus(report, health, ctx.outputMode);
    if (health.kind !== "healthy") Deno.exitCode = 1;
  });
