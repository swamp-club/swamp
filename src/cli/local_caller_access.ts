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

import type { CallerAccessPort } from "../domain/vaults/run_scope_ports.ts";
import { runWithCallerAccessPort } from "../domain/models/caller_access.ts";
import type { LocalRepo } from "../serve/agent/local_caller_access.ts";

/**
 * runs fn so that its methods may act as whoever runs swamp here. Serve's
 * handlers load only when a method first asks, so no other run pays for them
 */
export function runAsLocalCaller<T>(repo: LocalRepo, fn: () => T): T {
  let port: Promise<CallerAccessPort> | undefined;
  return runWithCallerAccessPort({
    open: async (options) => {
      port ??= import("../serve/agent/local_caller_access.ts").then(
        ({ localCallerAccessPort }) => localCallerAccessPort(repo),
      );
      return await (await port).open(options);
    },
  }, fn);
}
