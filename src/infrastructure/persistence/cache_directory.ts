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
import { getSwampDataDir } from "./paths.ts";

const logger = getSwampLogger(["datastore", "cache"]);

export interface CacheDirectory {
  readonly path: string;
  /** the default directory, when another datastore's cache holds it */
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

/** every repository's cache lived here before a cache was tied to a datastore */
export function defaultCacheDirectory(repoId: string | undefined): string {
  return join(getSwampDataDir(), "repos", repoId ?? "unknown");
}

/** whether the directory's name carries the datastore it belongs to */
export function isNamedForDatastore(directory: string): boolean {
  return /-[0-9a-f]{16}$/.test(directory);
}

/** beside the cache, never in it: a bulk push uploads what the cache holds */
function ownerRecordPath(directory: string): string {
  return `${directory}.datastore.json`;
}

/**
 * the directory for this repository's cache of one datastore. Sync bookkeeping
 * read against another remote skips its records or takes local ones for a
 * peer's deletions, so two locations never share a directory. Writes nothing.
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
  if (owner === undefined || !await exists(shared)) return { path: shared };
  return { path: own, heldByAnother: shared };
}

/**
 * picks the directory, creates it and records whose it is. An existing cache
 * with no record is taken as this datastore's
 */
export async function claimCacheDirectory(
  repoId: string | undefined,
  location: string,
): Promise<CacheDirectory & { readonly created: boolean }> {
  let picked = await pickCacheDirectory(repoId, location);
  try {
    const shared = defaultCacheDirectory(repoId);
    if (
      picked.path === shared && await readOwner(shared) !== location &&
      !await recordOwner(shared, location)
    ) {
      picked = await pickCacheDirectory(repoId, location);
    }
    return { ...picked, created: await makeDirectory(picked.path) };
  } catch (error) {
    logger.debug`Could not claim the cache directory ${picked.path}: ${error}`;
    return { ...picked, created: false };
  }
}

/** other caches of the repository, for a caller that cannot tell which is meant */
export async function cacheDirectoriesOf(
  repoId: string,
): Promise<string[]> {
  const shared = defaultCacheDirectory(repoId);
  const found: string[] = [];
  try {
    for await (const entry of Deno.readDir(dirname(shared))) {
      if (entry.isFile) continue;
      const suffix = entry.name.startsWith(repoId)
        ? entry.name.slice(repoId.length)
        : undefined;
      if (suffix !== undefined && /^(-[0-9a-f]{16})?$/.test(suffix)) {
        found.push(join(dirname(shared), entry.name));
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return found.sort();
}

/** matches no datastore, so a move that dies half-way leaves no cache trusted */
const CHANGING_HANDS = "moving";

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

/** false when another process recorded a different datastore first */
async function recordOwner(
  directory: string,
  location: string,
): Promise<boolean> {
  const path = ownerRecordPath(directory);
  const content = ownerRecord(location);
  await ensureDir(dirname(path));
  const before = await readOwner(directory);
  if (before === undefined) {
    const temp = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      await Deno.writeTextFile(temp, content);
      // a link appears whole and never replaces another process's record
      await Deno.link(temp, path);
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) {
        const winner = await readOwner(directory);
        if (winner !== undefined) return winner === location;
      }
    } finally {
      await Deno.remove(temp).catch(() => {});
    }
  }
  await atomicWriteTextFile(path, content);
  return true;
}

/** a record that cannot be read as one counts as none */
async function readOwner(directory: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await Deno.readTextFile(ownerRecordPath(directory)),
    );
    return typeof parsed === "object" && parsed !== null &&
        "location" in parsed && typeof parsed.location === "string"
      ? parsed.location
      : undefined;
  } catch {
    return undefined;
  }
}

async function makeDirectory(path: string): Promise<boolean> {
  await ensureDir(dirname(path));
  try {
    await Deno.mkdir(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.AlreadyExists) return false;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
