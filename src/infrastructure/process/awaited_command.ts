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

import type { LockHolderMarker } from "../../domain/datastore/lock_holder_marker.ts";

/**
 * output and outputSync wait for the child, so it is told which locks wait on
 * it; spawn says nothing about waiting, and a child refused on a lock nobody is
 * waiting under would lose its work unseen
 */
export function awaitedCommand(
  Native: typeof Deno.Command,
  marker: Pick<LockHolderMarker, "awaitedChildEnv">,
  // replaces the process env for children of method code; caller env still wins
  withheld: () => Record<string, string> | undefined = () => undefined,
): typeof Deno.Command {
  return class Command extends Native {
    readonly #command: string | URL;
    readonly #options: Deno.CommandOptions | undefined;

    constructor(command: string | URL, options?: Deno.CommandOptions) {
      super(command, options);
      this.#command = command;
      this.#options = options;
    }

    override output(): Promise<Deno.CommandOutput> {
      return this.#adjusted(marker.awaitedChildEnv())?.output() ??
        super.output();
    }

    override outputSync(): Deno.CommandOutput {
      return this.#adjusted(marker.awaitedChildEnv())?.outputSync() ??
        super.outputSync();
    }

    override spawn(): Deno.ChildProcess {
      return this.#adjusted({})?.spawn() ?? super.spawn();
    }

    /** read when the child starts: the command may be built in another run */
    #adjusted(lockEnv: Record<string, string>): Deno.Command | undefined {
      if (this.#options?.clearEnv) return undefined;
      const base = withheld();
      if (base === undefined && Object.keys(lockEnv).length === 0) {
        return undefined;
      }
      return new Native(this.#command, {
        ...this.#options,
        env: { ...base, ...lockEnv, ...this.#options?.env },
        ...(base !== undefined && { clearEnv: true }),
      });
    }
  };
}
