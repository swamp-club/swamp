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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import type { HostConfig } from "./host_config.ts";
import { LOCAL_UP_COMMAND } from "./local_up_runner.ts";

/** the sign-in is this user's alone, and only a listener on this computer keeps the serve so */
export function refuseHostConfig(config: HostConfig): void {
  if (config.root !== null) {
    throw markErrorPaths(
      new UserError(
        `${config.source} sets root: ${config.root}, and a host with a root of its own takes no repo from ${LOCAL_UP_COMMAND}. Remove root: from it and restart the host, or use that host's own swamp serve workspace commands.`,
      ),
      [config.root],
    );
  }
  if (
    config.offLoopback || config.trustProxy ||
    config.allowUnauthenticatedBehindProxy || config.noAuthRefusal() !== null
  ) {
    throw new UserError(
      `${config.source} makes the serve host reachable from outside this computer (its listen.host, address or trust-proxy), and ${LOCAL_UP_COMMAND} is for this computer alone. Use that host's swamp serve workspace commands instead.`,
    );
  }
}
