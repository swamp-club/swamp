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

import { resolve, SEPARATOR } from "@std/path";
import { SWAMP_SUBDIRS, swampPath } from "./paths.ts";

/** what a checkout keeps of creates that were refused for good */
export interface RefusedDefinitions {
  /** their definition files are not found by any lookup */
  readonly ids: ReadonlySet<string>;
  /** those with no data in the datastore, whose own data is not found either */
  readonly withoutData: ReadonlySet<string>;
}

// by checkout, so a repository built anywhere in the process finds it
const byRepoDir = new Map<string, RefusedDefinitions>();

export function setRefusedDefinitions(
  repoDir: string,
  refused: RefusedDefinitions,
): void {
  const key = realDir(repoDir);
  if (refused.ids.size === 0) byRepoDir.delete(key);
  else byRepoDir.set(key, refused);
}

const realDirs = new Map<string, string>();

/** a datastore opens its checkout by its real path, a repository as given */
function realDir(repoDir: string): string {
  const given = resolve(repoDir);
  let real = realDirs.get(given);
  if (real === undefined) {
    try {
      real = Deno.realPathSync(given);
    } catch {
      return given;
    }
    realDirs.set(given, real);
  }
  return real;
}

/** undefined for nearly every checkout, which then does nothing more */
export function refusedDefinitionsOf(
  repoDir: string,
): RefusedDefinitions | undefined {
  return byRepoDir.size === 0 ? undefined : byRepoDir.get(realDir(repoDir));
}

/**
 * whether a file is what a refused create left; one under models/ was written by
 * a person, whatever id it declares
 */
export function isRefusedLeftover(
  repoDir: string,
  path: string,
  id: unknown,
): boolean {
  const refused = refusedDefinitionsOf(repoDir);
  if (
    refused === undefined || typeof id !== "string" || !refused.ids.has(id)
  ) return false;
  const file = resolve(path);
  // a namespace's are one directory further down
  return file.includes(
    `${SEPARATOR}${SWAMP_SUBDIRS.autoDefinitions}${SEPARATOR}`,
  ) && [resolve(repoDir), realDir(repoDir)].some((dir) =>
    file.startsWith(swampPath(dir) + SEPARATOR)
  );
}
