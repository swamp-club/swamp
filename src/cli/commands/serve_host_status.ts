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
import { createContext, type GlobalOptions } from "../context.ts";
import { probeHostProcess } from "../../infrastructure/persistence/host_record_file.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import {
  renderHostStatus,
  toHostStatusData,
} from "../../presentation/output/serve_host_output.ts";
import { hostLayout } from "../../serve/host/host_layout.ts";
import { readHostStatus } from "../../serve/host/host_status.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/** the state folder, found without creating host.yaml or the folder itself */
export function hostStateDir(): string {
  return hostLayout({
    configDir: resolve(getSwampConfigDir()),
    dataDir: resolve(getSwampDataDir()),
  }).stateDir;
}

export const serveHostStatusCommand = new Command()
  .name("status")
  .description(
    "Show whether a swamp serve host runs on this machine's state folder, its address, version and who started it, and each workspace's state",
  )
  .example("Show the host's status", "swamp serve host status")
  .example("Show the host's status as JSON", "swamp serve host status --json")
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "host",
      "status",
    ]);
    const status = await readHostStatus(hostStateDir(), probeHostProcess);
    renderHostStatus(toHostStatusData(status), ctx.outputMode);
  });
