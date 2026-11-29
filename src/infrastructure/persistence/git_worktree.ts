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

import { dirname, isAbsolute, join, relative, resolve } from "@std/path";

export interface SourceBaseDirs {
  /** The swamp repository directory as it sits under the git common dir's
   * parent: in a linked worktree, its counterpart in the main checkout. */
  baseDir: string;
  /**
   * the git main working tree root, set only when it differs from baseDir (a
   * repository nested below the git root), so sources recorded relative to the
   * git root by earlier releases still resolve
   */
  legacyBaseDir?: string;
  /**
   * set only when the checkout holding the repository is not the git common
   * dir's parent (a linked worktree, a submodule, a separate git dir)
   */
  workingTree?: WorkingTree;
}

export interface WorkingTree {
  /** the git toplevel of the checkout the repository is in */
  treeRoot: string;
  /** the parent of the git common dir, which baseDir is resolved under */
  root: string;
}

const cache = new Map<string, SourceBaseDirs>();

/**
 * in a linked worktree baseDir is the repository's counterpart in the main
 * checkout; falls back to dir when git is unavailable or dir is not in a git
 * working tree
 */
export async function resolveSourceBaseDirs(
  dir: string,
): Promise<SourceBaseDirs> {
  const cached = cache.get(dir);
  if (cached !== undefined) return cached;

  const result = await probeSourceBaseDirs(dir);
  cache.set(dir, result);
  return result;
}

async function probeSourceBaseDirs(dir: string): Promise<SourceBaseDirs> {
  try {
    const command = new Deno.Command("git", {
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--show-toplevel",
      ],
      cwd: dir,
      stdout: "piped",
      stderr: "null",
    });
    const { code, stdout } = await command.output();
    if (code !== 0) return { baseDir: dir };
    const [gitCommonDir, topLevel] = new TextDecoder().decode(stdout)
      .split("\n").map((line) => line.trim());
    if (!gitCommonDir || !topLevel) return { baseDir: dir };
    const mainRoot = dirname(gitCommonDir);
    // git prints real paths, so compare against the real path of dir.
    const below = relative(resolve(topLevel), await Deno.realPath(dir));
    if (
      below === "" || below.split(/[\\/]/)[0] === ".." ||
      isAbsolute(below)
    ) {
      return await withWorkingTree({ baseDir: mainRoot }, below, topLevel);
    }
    return await withWorkingTree(
      { baseDir: join(mainRoot, below), legacyBaseDir: mainRoot },
      below,
      topLevel,
    );
  } catch {
    return { baseDir: dir };
  }
}

async function withWorkingTree(
  dirs: SourceBaseDirs,
  below: string,
  topLevel: string,
): Promise<SourceBaseDirs> {
  if (below.split(/[\\/]/)[0] === ".." || isAbsolute(below)) return dirs;
  const mainRoot = dirs.legacyBaseDir ?? dirs.baseDir;
  // an unreadable path, or one place spelled two ways, keeps resolution as is
  try {
    if (await Deno.realPath(mainRoot) === await Deno.realPath(topLevel)) {
      return dirs;
    }
  } catch {
    return dirs;
  }
  return { ...dirs, workingTree: { treeRoot: topLevel, root: mainRoot } };
}

/** undefined for a path outside root, which has no copy in the checkout */
export function workingTreeCounterpart(
  path: string,
  tree: WorkingTree,
): string | undefined {
  const rel = relative(resolve(tree.root), resolve(path));
  if (rel.split(/[\\/]/)[0] === ".." || isAbsolute(rel)) return undefined;
  return join(tree.treeRoot, rel);
}

export function clearGitWorktreeCache(): void {
  cache.clear();
}
