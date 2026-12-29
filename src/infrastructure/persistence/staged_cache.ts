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

import { basename, dirname, join } from "@std/path";

export interface CacheSwap {
  rollback(): Promise<void>;
  /** deletes the replaced cache; resolves to its path when it could not */
  commit(): Promise<string | undefined>;
}

/**
 * a second cache built beside the live one, because a cache's sync bookkeeping
 * belongs to one remote: read against another, it takes records for a peer's
 * deletions and removes them
 */
export interface StagedCache {
  readonly path: string;
  /** the replaced cache, from swapIn until its commit */
  readonly outgoingPath: string;
  /** a replaced cache an interrupted move left behind, kept under this name */
  readonly strandedPath?: string;
  /** throws with the live cache back in place */
  swapIn(): Promise<CacheSwap>;
  discard(): Promise<void>;
}

export async function stageCache(cachePath: string): Promise<StagedCache> {
  // a cache linked to another disk is replaced there, never the link
  const live = await Deno.realPath(cachePath).catch(() => cachePath);
  const beside = (suffix: string) =>
    join(dirname(live), `${basename(live)}.${suffix}`);
  const path = beside("incoming");
  const outgoingPath = beside("outgoing");

  await removeTree(path);
  let strandedPath: string | undefined;
  if (await exists(outgoingPath)) {
    if (await exists(live)) {
      strandedPath = beside(`outgoing-${crypto.randomUUID()}`);
      await Deno.rename(outgoingPath, strandedPath);
    } else {
      await Deno.rename(outgoingPath, live);
    }
  }

  return {
    path,
    outgoingPath,
    ...(strandedPath ? { strandedPath } : {}),
    discard: () => removeTree(path),
    swapIn: async () => {
      const replaced = await exists(live);
      if (replaced) await Deno.rename(live, outgoingPath);
      const restore = async () => {
        if (replaced) await Deno.rename(outgoingPath, live);
      };
      try {
        await Deno.rename(path, live);
      } catch (error) {
        await restore();
        throw error;
      }
      return {
        rollback: async () => {
          await Deno.rename(live, path);
          await restore();
        },
        commit: async () => {
          try {
            await removeTree(outgoingPath);
            return undefined;
          } catch {
            return outgoingPath;
          }
        },
      };
    },
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function removeTree(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
