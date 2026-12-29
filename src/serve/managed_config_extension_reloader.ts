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

import {
  type ExtensionReloadResult,
  withExtensionMutation,
} from "./extension_reload.ts";

export interface ManagedConfigExtensionReloaderDeps {
  /** returns one message per extension it could not fetch */
  restore: (signal: AbortSignal) => Promise<{ failures: readonly string[] }>;
  reload: () => Promise<ExtensionReloadResult>;
}

/**
 * the config poller's reloader: a lockfile change made on another node names
 * sources this node may not have, so they are fetched before the reload
 */
export function createManagedConfigExtensionReloader(
  deps: ManagedConfigExtensionReloaderDeps,
): (signal: AbortSignal) => Promise<ExtensionReloadResult> {
  return async (signal) => {
    let failures: readonly string[];
    try {
      // its own turn on the mutation chain, which is not re-entrant: the
      // reload below takes turns of its own
      ({ failures } = await withExtensionMutation(() => deps.restore(signal)));
    } catch (error) {
      failures = [
        `Could not restore pinned extensions: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ];
    }
    // stopping: a re-bundle would only hold up shutdown, and busy keeps the
    // change pending without warning about a failure nobody can act on
    if (signal.aborted) return { status: "busy", errors: [] };
    // what did restore, and what was already on disk, loads now either way
    const result = await deps.reload();
    if (failures.length === 0 || result.status === "busy") return result;
    return { status: "failed", errors: [...failures, ...result.errors] };
  };
}
