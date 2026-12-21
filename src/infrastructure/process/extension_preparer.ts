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

import { basename } from "@std/path";

const DESCRIBE_TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 180_000;

async function succeeds(
  execPath: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    const out = await new Deno.Command(execPath, {
      args,
      cwd,
      stdin: "null",
      stdout: "null",
      stderr: "null",
      signal: AbortSignal.timeout(timeoutMs),
    }).output();
    return out.success;
  } catch {
    return false;
  }
}

/**
 * Makes an extension's type available in a workspace with this binary's own
 * commands, pulling it only when the type does not load, so a local source
 * stays in place. Under `deno run` there is no swamp binary; nothing runs.
 */
export function createExtensionPreparer(
  execPath: string = Deno.execPath(),
): (workspacePath: string, extension: string) => Promise<boolean> {
  return async (workspacePath, extension) => {
    if (basename(execPath).startsWith("deno")) return false;
    if (
      await succeeds(
        execPath,
        ["behavior", "type", "describe", extension, "--json", "--no-telemetry"],
        workspacePath,
        DESCRIBE_TIMEOUT_MS,
      )
    ) return true;
    return await succeeds(
      execPath,
      [
        "extension",
        "pull",
        extension,
        "--yes",
        "--no-telemetry",
        "--repo-dir",
        workspacePath,
      ],
      workspacePath,
      PULL_TIMEOUT_MS,
    );
  };
}
