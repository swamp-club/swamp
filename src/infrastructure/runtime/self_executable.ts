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

export interface SelfExecutableRuntime {
  readonly execPath: string;
  readonly os: typeof Deno.build.os;
}

/**
 * on Linux /proc/self/exe names the running image even after an update
 * replaced its file, where Deno.execPath() names "<path> (deleted)", and it
 * keeps every child on the version of the process that spawns it
 */
export function selfExecutable(
  runtime: SelfExecutableRuntime = {
    execPath: Deno.execPath(),
    os: Deno.build.os,
  },
): string {
  // not checked for: reading it needs --allow-all, and Deno.execPath() reads it too
  return runtime.os === "linux" ? "/proc/self/exe" : runtime.execPath;
}
