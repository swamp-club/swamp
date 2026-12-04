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

import { dirname } from "@std/path";
import { exists } from "@std/fs";

/** v3's copy measured about twice v2's bytes, and a rehearsal's compare once more */
export const SPACE_FACTOR = 3;
const DF_TIMEOUT_MS = 10_000;

/** free bytes on the filesystem holding path, or undefined when df cannot say */
export async function freeBytesAt(
  path: string,
  run: (
    cmd: string,
    args: string[],
  ) => Promise<{ code: number; stdout: string }> = defaultRun,
): Promise<number | undefined> {
  let dir = path;
  while (!(await exists(dir)) && dirname(dir) !== dir) dir = dirname(dir);
  try {
    const result = await run("df", ["-Pk", dir]);
    if (result.code !== 0) return undefined;
    // the filesystem name and the mount point may hold spaces: the available
    // column is the one before the capacity percentage
    const fields = result.stdout.trim().split("\n").at(-1)?.split(/\s+/) ?? [];
    const capacity = fields.findIndex((field) => /^\d+%$/.test(field));
    const kb = capacity > 0 ? Number(fields[capacity - 1]) : NaN;
    return Number.isFinite(kb) ? kb * 1024 : undefined;
  } catch {
    return undefined;
  }
}

async function defaultRun(cmd: string, args: string[]) {
  // a stale network mount can hang df; the check is then skipped, not stuck
  const output = await new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "null",
    signal: AbortSignal.timeout(DF_TIMEOUT_MS),
  }).output();
  return { code: output.code, stdout: new TextDecoder().decode(output.stdout) };
}
