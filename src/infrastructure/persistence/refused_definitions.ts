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

import { wordedText, wordedUserError } from "../../domain/behavior_wording.ts";
import type { UserError } from "../../domain/errors.ts";
import { resolve, SEPARATOR } from "@std/path";
import { SWAMP_OWNED_DIR_NAMES } from "../../domain/datastore/datastore_config.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import { SWAMP_SUBDIRS, swampPath } from "./paths.ts";

/** what a checkout keeps of creates that were refused for good */
export interface RefusedDefinitions {
  /** their definition files are not found by any lookup */
  readonly ids: ReadonlySet<string>;
  /** those with no data in the datastore, whose own data is not found either */
  readonly withoutData: ReadonlySet<string>;
  /** creates that cannot land for a reason other than the name: still found */
  readonly stopped?: ReadonlyMap<string, StoppedCreate>;
}

export interface StoppedCreate {
  readonly name?: string;
  readonly reason?: string;
}

type ByNamespace = ReadonlyMap<string, RefusedDefinitions>;

// by checkout, so a repository built anywhere in this process finds it, then by
// namespace, since one checkout holds several and one's refresh says nothing
// of another's
const processState = processRuntimeSlot(() => ({
  byRepoDir: new Map<string, Map<string, RefusedDefinitions>>(),
  realDirs: new Map<string, string>(),
}));

export function setRefusedDefinitions(
  repoDir: string,
  namespace: string,
  refused: RefusedDefinitions,
): void {
  const { byRepoDir } = processState();
  const key = realDir(repoDir);
  const held = byRepoDir.get(key) ?? new Map<string, RefusedDefinitions>();
  if (refused.ids.size === 0 && (refused.stopped?.size ?? 0) === 0) {
    held.delete(namespace);
  } else held.set(namespace, refused);
  if (held.size === 0) byRepoDir.delete(key);
  else byRepoDir.set(key, held);
}

/** a datastore opens its checkout by its real path, a repository as given */
function realDir(repoDir: string): string {
  const { realDirs } = processState();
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
  namespace: string,
): RefusedDefinitions | undefined {
  return refusedByNamespace(repoDir)?.get(namespace);
}

/** for a reader of every namespace at once, as the checkout's catalog is */
export function refusedByNamespace(repoDir: string): ByNamespace | undefined {
  const { byRepoDir } = processState();
  return byRepoDir.size === 0 ? undefined : byRepoDir.get(realDir(repoDir));
}

const OWNED = new Set(SWAMP_OWNED_DIR_NAMES);

/** whose records a path in the checkout's .swamp/ holds; undefined elsewhere */
export function namespaceOfCachePath(
  repoDir: string,
  path: string,
): string | undefined {
  const file = resolve(path);
  for (const dir of [resolve(repoDir), realDir(repoDir)]) {
    const root = swampPath(dir) + SEPARATOR;
    if (!file.startsWith(root)) continue;
    const first = file.slice(root.length).split(SEPARATOR)[0];
    return OWNED.has(first) ? "" : first;
  }
  return undefined;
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
  const held = refusedByNamespace(repoDir);
  if (held === undefined || typeof id !== "string") return false;
  const namespace = namespaceOfCachePath(repoDir, path);
  return namespace !== undefined &&
    held.get(namespace)?.ids.has(id) === true &&
    resolve(path).includes(
      `${SEPARATOR}${SWAMP_SUBDIRS.autoDefinitions}${SEPARATOR}`,
    );
}

export const CREATE_NOT_SAVED_CODE = "definition_create_refused";

/**
 * why nothing may run or be recorded under a behavior whose create the
 * datastore will never take: its data would belong to an id no name leads to
 */
export function runRefusalOf(
  repoDir: string,
  namespace: string,
  id: string,
): UserError | undefined {
  const refused = refusedDefinitionsOf(repoDir, namespace);
  if (refused === undefined) return undefined;
  const stopped = refused.stopped?.get(id);
  if (stopped !== undefined) {
    const { name, reason } = stopped;
    return wordedUserError(
      wordedText((w) =>
        `Nothing was run: the ${w.noun} ${name ?? id} exists only in this ` +
        `checkout. The datastore refused it` +
        (reason === undefined ? "" : ` ("${reason}")`) +
        ` and it is not sent again. Ask an admin of the datastore about that ` +
        `reason, or run the method under another name. What was recorded here ` +
        `is kept: see 'swamp datastore status'`
      ),
      CREATE_NOT_SAVED_CODE,
    );
  }
  if (!refused.ids.has(id)) return undefined;
  return wordedUserError(
    wordedText((w) =>
      `Nothing was recorded: the ${w.noun} ${id} was refused because its name ` +
      `was taken. Run the command again to use the ${w.noun} that has the name`
    ),
    CREATE_NOT_SAVED_CODE,
  );
}
