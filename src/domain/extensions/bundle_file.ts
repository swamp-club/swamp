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

import { dirname, join } from "@std/path";

const WINDOWS_RENAME_ATTEMPTS = 10;
const WINDOWS_RENAME_RETRY_MS = 20;

/** injectable so tests can observe the rename; production passes nothing */
export interface BundleFileIo {
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly isWindows?: boolean;
}

/**
 * other processes import this path while it is written, so it is replaced whole;
 * the temp name must not end in .js, which the cached vault bundle scan imports
 */
export async function writeBundleFile(
  bundlePath: string,
  js: string,
  io: BundleFileIo = {},
): Promise<void> {
  const rename = io.rename ?? Deno.rename;
  const isWindows = io.isWindows ?? Deno.build.os === "windows";
  const tmpPath = join(dirname(bundlePath), `.${crypto.randomUUID()}.tmp`);
  try {
    await Deno.writeTextFile(tmpPath, js);
    for (let attempt = 1;; attempt++) {
      try {
        await rename(tmpPath, bundlePath);
        return;
      } catch (error) {
        // Windows refuses the rename while another process replaces the target
        if (
          !isWindows || attempt >= WINDOWS_RENAME_ATTEMPTS ||
          !(error instanceof Deno.errors.PermissionDenied)
        ) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, WINDOWS_RENAME_RETRY_MS)
        );
      }
    }
  } catch (error) {
    await Deno.remove(tmpPath).catch(() => {});
    throw error;
  }
}

/** undefined for a blank file, which an interrupted write leaves behind */
export async function readUsableBundle(
  bundlePath: string,
): Promise<string | undefined> {
  const js = await Deno.readTextFile(bundlePath);
  return js.trim() === "" ? undefined : js;
}
