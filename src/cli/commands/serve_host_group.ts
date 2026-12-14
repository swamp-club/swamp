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
import type { AnyCommand } from "../cli_schema.ts";
import {
  loadGroupRoutes,
  selectSubcommandWithRest,
} from "../command_routes.ts";
import { SERVE_HOST_GATED_ROUTES, serveHostRoutes } from "./serve_routes.ts";

/** a named subcommand does not import ./serve_host.ts */
export async function createServeHostCommand(
  rest: readonly string[] = [],
): Promise<AnyCommand> {
  const routes = serveHostRoutes((name) => Deno.env.get(name));
  const group: AnyCommand = selectSubcommandWithRest(routes, rest)
    ? new Command().name("host")
    : (await import("./serve_host.ts")).serveHostCommand;
  const loaded = await loadGroupRoutes("serve host", routes, rest);
  // a later build of the tree re-registers on the shared serveHostCommand,
  // and drops what an earlier build registered behind a gate now off
  for (const { name } of SERVE_HOST_GATED_ROUTES) {
    if (!routes.some((route) => route.name === name)) group.removeCommand(name);
  }
  for (const { name, command } of loaded) {
    group.command(name, command, { override: true });
  }
  return group;
}
