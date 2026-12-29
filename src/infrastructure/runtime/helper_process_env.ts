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

/** the temp variables a helper was moved off, as JSON, for the swamp it starts */
export const HELPER_PARENT_TEMP_ENV = "SWAMP_HELPER_PARENT_TEMP";

const TEMP_VARIABLES = ["TMPDIR", "TMP", "TEMP"] as const;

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

/**
 * a helper dir under the swamp data dir, for when the temp dir's is unusable:
 * one another user can squat, or a relative temp dir. Read from parentEnv as
 * getSwampDataDir reads the live env, so a test's env never reaches a real home
 */
function dataDirHelperTempDir(
  parentEnv: Readonly<Record<string, string | undefined>>,
  os: Os,
  uid: number | null,
): string | undefined {
  const home = present(parentEnv.HOME) ?? present(parentEnv.USERPROFILE);
  const dataDir = present(parentEnv.SWAMP_HOME) ??
    (home === undefined
      ? undefined
      : os === "windows"
      ? windowsJoin(home, ".swamp")
      : posixJoin(home, ".swamp"));
  if (dataDir === undefined) return undefined;
  return helperTempDir({ TMPDIR: dataDir, TMP: dataDir }, os, uid);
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
 * env plus TMPDIR, TMP and TEMP pointing at the helper temp dir, or else at one
 * under the swamp data dir; env unchanged, so the helper shares the parent's
 * temp dir and can leave the CLI a partial code cache, when neither can be made ours
 */
export function helperProcessEnv(
  env: Readonly<Record<string, string>>,
  deps: HelperProcessEnvDeps = {},
): Record<string, string> {
  try {
    const os = deps.os ?? Deno.build.os;
    const uid = deps.uid !== undefined ? deps.uid : Deno.uid();
    const parentEnv = deps.parentEnv ?? Deno.env.toObject();
    for (
      const dir of [
        helperTempDir(parentEnv, os, uid),
        dataDirHelperTempDir(parentEnv, os, uid),
      ]
    ) {
      if (dir !== undefined && ownPrivateDir(dir, uid)) {
        return { ...env, TMPDIR: dir, TMP: dir, TEMP: dir };
      }
    }
    return { ...env };
  } catch {
    return { ...env };
  }
}

/**
 * helperProcessEnv for a helper that starts swamp itself, as the host log relay
 * starts the serve host: parentTempEnv gives that swamp env's own temp dir back
 */
export function helperProcessEnvKeepingParentTemp(
  env: Readonly<Record<string, string>>,
  deps: HelperProcessEnvDeps = {},
): Record<string, string> {
  const helper = helperProcessEnv(env, deps);
  if (TEMP_VARIABLES.every((name) => helper[name] === env[name])) return helper;
  const saved: Record<string, string> = {};
  for (const name of TEMP_VARIABLES) {
    if (env[name] !== undefined) saved[name] = env[name];
  }
  return { ...helper, [HELPER_PARENT_TEMP_ENV]: JSON.stringify(saved) };
}

/**
 * env with the temp variables helperProcessEnvKeepingParentTemp saved, an absent
 * one unset; unreadable saved values leave the helper's own in place
 */
export function parentTempEnv(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const restored = { ...env };
  const raw = restored[HELPER_PARENT_TEMP_ENV];
  delete restored[HELPER_PARENT_TEMP_ENV];
  if (raw === undefined) return restored;
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {
    return restored;
  }
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) {
    return restored;
  }
  for (const name of TEMP_VARIABLES) {
    const value = (saved as Record<string, unknown>)[name];
    if (typeof value === "string") restored[name] = value;
    else delete restored[name];
  }
  return restored;
}
