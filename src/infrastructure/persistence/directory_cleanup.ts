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

import { dirname, join, SEPARATOR } from "@std/path";
import {
  assertContainedPath,
  type EscapingLink,
  findEscapingLink,
} from "./safe_path.ts";

/** macOS can answer EINVAL for a create in a directory that is being removed */
export function isDirectoryGone(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    (error as { code?: unknown } | null)?.code === "EINVAL";
}

export async function pruneOrphanFiles(
  orphanPaths: string[],
  repoDir: string,
  onEscaping?: (file: string, escape: EscapingLink) => void,
): Promise<string[]> {
  const removed: string[] = [];
  for (const file of orphanPaths) {
    // a lexical escape is a corrupt list and throws; a link is filesystem
    // state, skipped so a prune after commit never half-fails
    assertContainedPath(file, repoDir);
    const absolutePath = join(repoDir, file);
    const escape = await findEscapingLink(dirname(absolutePath), repoDir);
    if (escape) {
      onEscaping?.(file, escape);
      continue;
    }
    try {
      await Deno.remove(absolutePath, { recursive: true });
      removed.push(file);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        continue;
      }
      throw error;
    }
    await cleanupEmptyParentDirs(absolutePath, repoDir);
  }
  return removed;
}

export interface DirectoryCleanupFs {
  lstat(path: string): Promise<Deno.FileInfo>;
  remove(path: string): Promise<void>;
  readDir(path: string): AsyncIterable<Deno.DirEntry>;
}

const denoCleanupFs: DirectoryCleanupFs = {
  lstat: (path) => Deno.lstat(path),
  remove: (path) => Deno.remove(path),
  readDir: (path) => Deno.readDir(path),
};

async function hasEntries(
  fs: DirectoryCleanupFs,
  dir: string,
): Promise<boolean> {
  for await (const _entry of fs.readDir(dir)) return true;
  return false;
}

export interface EmptyDirsCleaned {
  /** deepest first */
  readonly removed: readonly string[];
  /** a symlinked directory was among them */
  readonly linked: boolean;
}

/**
 * each directory is removed without listing: a non-recursive remove fails on a
 * non-empty one, so cost does not grow with sibling count; that failure or any
 * other ends the cleanup quietly
 */
export async function cleanupEmptyParentDirs(
  filePath: string,
  stopAtDir: string,
  fs: DirectoryCleanupFs = denoCleanupFs,
): Promise<EmptyDirsCleaned> {
  const removed: string[] = [];
  let linked = false;
  let currentDir = dirname(filePath);

  while (currentDir !== stopAtDir && currentDir.startsWith(stopAtDir)) {
    try {
      // A remove unlinks a symlink whatever its target holds, so a linked
      // directory goes only once its target is empty.
      const info = await fs.lstat(currentDir);
      if (info.isSymlink && await hasEntries(fs, currentDir)) break;

      await fs.remove(currentDir);
      removed.push(currentDir);
      if (info.isSymlink) linked = true;
      currentDir = dirname(currentDir);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        currentDir = dirname(currentDir);
      } else {
        // Not empty (each OS words it differently), or another error: stop
        break;
      }
    }
  }
  return { removed, linked };
}

/**
 * cleans up from many directories at once, a level at a time, deepest first:
 * a level's directories go together, and a parent is tried only after every
 * directory below it, so the end state is that of cleaning each in turn
 */
export async function cleanupEmptyDirsTogether(
  dirs: Iterable<string>,
  stopAtDir: string,
  concurrency: number,
  fs: DirectoryCleanupFs = denoCleanupFs,
): Promise<EmptyDirsCleaned> {
  const removed: string[] = [];
  let linked = false;
  const levels = new Map<number, Set<string>>();
  const add = (dir: string) => {
    if (!dir.startsWith(stopAtDir + SEPARATOR)) return;
    const depth = dir.split(SEPARATOR).length;
    let level = levels.get(depth);
    if (level === undefined) levels.set(depth, level = new Set());
    level.add(dir);
  };
  for (const dir of dirs) add(dir);
  const clean = async (dir: string) => {
    try {
      const info = await fs.lstat(dir);
      if (info.isSymlink && await hasEntries(fs, dir)) return;
      await fs.remove(dir);
      removed.push(dir);
      if (info.isSymlink) linked = true;
      add(dirname(dir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) add(dirname(dir));
      // Not empty (each OS words it differently), or another error: stop
    }
  };
  while (levels.size > 0) {
    let deepest = 0;
    for (const depth of levels.keys()) deepest = Math.max(deepest, depth);
    const level = [...levels.get(deepest)!];
    levels.delete(deepest);
    let next = 0;
    const worker = async () => {
      while (next < level.length) await clean(level[next++]);
    };
    await Promise.all(
      Array.from({ length: Math.max(1, concurrency) }, worker),
    );
  }
  return { removed, linked };
}
