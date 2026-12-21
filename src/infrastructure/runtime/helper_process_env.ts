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
  basename as posixBasename,
  isAbsolute as posixIsAbsolute,
  join as posixJoin,
} from "@std/path/posix";
import {
  basename as windowsBasename,
  isAbsolute as windowsIsAbsolute,
  join as windowsJoin,
} from "@std/path/windows";

export const HELPER_TEMP_DIR_PREFIX = "swamp-helper";

type Os = typeof Deno.build.os;

function present(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/**
 * the temp dir a helper swamp starts itself as should use, so the compiled
 * binary's V8 code cache in the temp dir stays the CLI's; undefined when the
 * parent's temp dir cannot be told
 */
export function helperTempDir(
  parentEnv: Readonly<Record<string, string | undefined>>,
  os: Os,
  uid: number | null,
): string | undefined {
  // The runtime's own lookup, which places the code cache: node:os tmpdir()
  // also reads TMP and TEMP on Unix, so it could name another dir.
  if (os === "windows") {
    const parent = present(parentEnv.TMP) ?? present(parentEnv.TEMP);
    // A relative temp dir would be made under the caller's cwd.
    if (parent === undefined || !windowsIsAbsolute(parent)) return undefined;
    return windowsBasename(parent).toLowerCase() === HELPER_TEMP_DIR_PREFIX
      ? parent
      : windowsJoin(parent, HELPER_TEMP_DIR_PREFIX);
  }
  const parent = present(parentEnv.TMPDIR) ?? "/tmp";
  if (!posixIsAbsolute(parent)) return undefined;
  // /tmp is shared between users, so one user's dir must not stand in another's way
  const name = uid === null
    ? HELPER_TEMP_DIR_PREFIX
    : `${HELPER_TEMP_DIR_PREFIX}-${uid}`;
  return posixBasename(parent) === name ? parent : posixJoin(parent, name);
}

function ownPrivateDir(dir: string, uid: number | null): boolean {
  try {
    // Not recursive: a TMPDIR that does not exist is not swamp's to create.
    try {
      Deno.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
    const info = Deno.lstatSync(dir);
    if (!info.isDirectory) return false;
    if (uid !== null && info.uid !== null && info.uid !== uid) return false;
    return info.mode === null || (info.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

export interface HelperProcessEnvDeps {
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  readonly os?: Os;
  readonly uid?: number | null;
}

/**
 * env plus TMPDIR, TMP and TEMP pointing at the helper temp dir; env unchanged,
 * so the helper shares the parent's temp dir, when that dir cannot be made ours
 */
export function helperProcessEnv(
  env: Readonly<Record<string, string>>,
  deps: HelperProcessEnvDeps = {},
): Record<string, string> {
  try {
    const os = deps.os ?? Deno.build.os;
    const uid = deps.uid !== undefined ? deps.uid : Deno.uid();
    const dir = helperTempDir(deps.parentEnv ?? Deno.env.toObject(), os, uid);
    if (dir === undefined || !ownPrivateDir(dir, uid)) return { ...env };
    return { ...env, TMPDIR: dir, TMP: dir, TEMP: dir };
  } catch {
    return { ...env };
  }
}
