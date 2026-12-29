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

import { join, relative, resolve } from "@std/path";
import {
  type CheckoutInstallDirs,
  ownCopyPaths,
} from "../../domain/extensions/own_copy_paths.ts";
import { resolveUniqueLocalSkillsDirs } from "../../domain/repo/skill_dirs.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { resolvePulledExtensionsRoot } from "./paths.ts";
import {
  type RepoMarkerData,
  RepoMarkerRepository,
} from "./repo_marker_repository.ts";
import { assertContainedPath } from "./safe_path.ts";

export function installDirsOf(
  repoDir: string,
  skillsDirs: readonly string[],
  pulledRoot = resolvePulledExtensionsRoot(repoDir),
): CheckoutInstallDirs {
  const root = resolve(repoDir);
  const rel = (dir: string) => relative(root, resolve(root, dir));
  return { skillsDirs: skillsDirs.map(rel), pulledRoot: rel(pulledRoot) };
}

/**
 * undefined unless checkouts share the lockfile through managedConfig, or when
 * the marker cannot be read
 */
export async function sharedLockfileInstallDirs(
  repoDir: string,
): Promise<CheckoutInstallDirs | undefined> {
  const root = resolve(repoDir);
  let marker: RepoMarkerData | null;
  try {
    marker = await new RepoMarkerRepository().read(RepoPath.create(root));
  } catch {
    return undefined;
  }
  if (marker?.datastore?.managedConfig !== true) return undefined;
  const tools = marker.tools?.length ? marker.tools : ["claude"];
  return installDirsOf(root, resolveUniqueLocalSkillsDirs(root, tools));
}

/**
 * true when this checkout holds the recorded path in every place it installs
 * it; a copy outside the repo is never read, and an unreadable one is no copy
 */
export async function hasOwnCopies(
  repoDir: string,
  file: string,
  own: CheckoutInstallDirs | undefined,
): Promise<boolean> {
  if (own === undefined) return false;
  const copies = ownCopyPaths(file, own);
  for (const copy of copies) {
    try {
      assertContainedPath(copy, repoDir);
      await Deno.stat(join(repoDir, copy));
    } catch {
      return false;
    }
  }
  return copies.length > 0;
}
