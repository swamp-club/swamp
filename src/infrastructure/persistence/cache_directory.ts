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
import { ensureDir } from "@std/fs";
import type { DatastoreTypeInfo } from "../../domain/datastore/datastore_type_registry.ts";
import { datastoreLocationKey } from "../../domain/datastore/datastore_target.ts";
import { redactSensitiveValues } from "../../domain/models/sensitive_field_extractor.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { dirHasFiles } from "./directory_merge.ts";
import { getSwampDataDir } from "./paths.ts";

const logger = getSwampLogger(["datastore", "cache"]);

export interface CacheDirectory {
  readonly path: string;
  /** this datastore had no cache here yet */
  readonly isNew?: true;
  /** the default directory, when it holds another datastore's cache */
  readonly heldByAnother?: string;
}

/** sensitive fields are masked, as a rotated credential is no other datastore */
export function cacheLocationOf(
  type: string,
  config: Record<string, unknown>,
  { configSchema }: Pick<DatastoreTypeInfo, "configSchema">,
): string {
  return datastoreLocationKey(
    type,
    configSchema ? redactSensitiveValues(configSchema, config) : config,
  );
}

export function defaultCacheDirectory(repoId: string | undefined): string {
  return join(getSwampDataDir(), "repos", repoId ?? "unknown");
}

export function isNamedForDatastore(directory: string): boolean {
  return /-[0-9a-f]{16}$/.test(directory);
}

/** beside the cache, never in it: a bulk push uploads what the cache holds */
function ownerRecordPath(directory: string): string {
  return `${directory}.datastore.json`;
}

/**
 * Sync bookkeeping read against another remote skips its records or takes local
 * ones for a peer's deletions, so two locations never share a directory: one
 * with an owner is no one else's, not even once deleted. Writes nothing.
 */
export async function pickCacheDirectory(
  repoId: string | undefined,
  location: string,
): Promise<CacheDirectory> {
  const shared = defaultCacheDirectory(repoId);
  const own = `${shared}-${location}`;
  const owner = await readOwner(shared);
  if (owner === location) return { path: shared };
  if (await exists(own)) return { path: own };
  if (owner === undefined) return { path: shared };
  return {
    path: own,
    isNew: true,
    ...(await holdsFiles(shared) ? { heldByAnother: shared } : {}),
  };
}

/**
 * picks the directory, creates it and records whose it is. An existing cache
 * with no record is taken as this datastore's
 */
export async function claimCacheDirectory(
  repoId: string | undefined,
  location: string,
): Promise<CacheDirectory> {
  const picked = await pickCacheDirectory(repoId, location);
  try {
    await ensureDir(picked.path);
    if (
      picked.path === defaultCacheDirectory(repoId) &&
      !await recordOwner(picked.path, location)
    ) {
      const own = await pickCacheDirectory(repoId, location);
      await ensureDir(own.path);
      return own;
    }
  } catch (error) {
    logger.debug`Could not claim the cache directory ${picked.path}: ${error}`;
  }
  return picked;
}

/** every cache directory of the repository that holds files */
export async function cacheDirectoriesOf(
  repoId: string,
): Promise<string[]> {
  const parent = dirname(defaultCacheDirectory(repoId));
  const found: string[] = [];
  try {
    for await (const entry of Deno.readDir(parent)) {
      if (entry.isFile || !entry.name.startsWith(repoId)) continue;
      const suffix = entry.name.slice(repoId.length);
      const path = join(parent, entry.name);
      if (/^(-[0-9a-f]{16})?$/.test(suffix) && await holdsFiles(path)) {
        found.push(path);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return found.sort();
}

/** a directory that cannot be read may hold something */
export async function holdsFiles(directory: string): Promise<boolean> {
  try {
    return await dirHasFiles(directory);
  } catch (error) {
    return !(error instanceof Deno.errors.NotFound);
  }
}

// neither matches a datastore, so a directory marked so is trusted by none
const CHANGING_HANDS = "moving";
const UNREADABLE = "unreadable";

export interface CacheHandOver {
  /** once the new datastore's cache is in place */
  settle(): Promise<void>;
  /** once the previous datastore's cache is back */
  restore(): Promise<void>;
}

/**
 * brackets replacing the content of the default directory with another
 * datastore's; a directory named for its datastore has nothing to change
 */
export async function handOverCacheDirectory(
  repoId: string | undefined,
  directory: string,
  location: string,
): Promise<CacheHandOver> {
  const shared = defaultCacheDirectory(repoId);
  if (directory !== shared) {
    return { settle: async () => {}, restore: async () => {} };
  }
  const path = ownerRecordPath(shared);
  const previous = await readOwner(shared);
  await atomicWriteTextFile(path, ownerRecord(CHANGING_HANDS));
  return {
    settle: () => atomicWriteTextFile(path, ownerRecord(location)),
    restore: () =>
      previous === undefined
        ? Deno.remove(path)
        : atomicWriteTextFile(path, ownerRecord(previous)),
  };
}

function ownerRecord(location: string): string {
  return JSON.stringify({ version: 1, location }) + "\n";
}

/** records the first owner only; false when the directory is another's */
async function recordOwner(
  directory: string,
  location: string,
): Promise<boolean> {
  const path = ownerRecordPath(directory);
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  if (await readOwner(directory) === undefined) {
    try {
      await Deno.writeTextFile(temp, ownerRecord(location));
      // a link appears whole and never replaces another process's record
      await Deno.link(temp, path);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) {
        // a filesystem without hard links
        await Deno.writeTextFile(path, ownerRecord(location), {
          createNew: true,
        }).catch((failure) => {
          if (!(failure instanceof Deno.errors.AlreadyExists)) throw failure;
        });
      }
    } finally {
      await Deno.remove(temp).catch(() => {});
    }
  }
  return await readOwner(directory) === location;
}

async function readOwner(directory: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await Deno.readTextFile(ownerRecordPath(directory)),
    );
    return typeof parsed === "object" && parsed !== null &&
        "location" in parsed && typeof parsed.location === "string"
      ? parsed.location
      : UNREADABLE;
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? undefined : UNREADABLE;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}
