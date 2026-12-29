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

import { ownSkillPaths } from "../repo/skill_dirs.ts";

/** where one checkout keeps what a shared lockfile entry lists, repo-relative */
export interface CheckoutInstallDirs {
  readonly skillsDirs: readonly string[];
  readonly pulledRoot: string;
}

const PULLED_ROOTS = [
  ".swamp/config/pulled-extensions/",
  ".swamp/pulled-extensions/",
];

/**
 * where this checkout keeps a path recorded under another tool's skill dir, or
 * under the other pulled-extensions root by a checkout that pulled before it
 * turned managedConfig on. Repo-controlled, so callers contain each result
 */
export function ownCopyPaths(file: string, own: CheckoutInstallDirs): string[] {
  const path = file.replaceAll("\\", "/");
  // the roots differ in depth, so moving such a path could bring one that leaves
  // the repo back inside it, past the checks that refuse it
  if (path.split("/").includes("..")) return [];
  const ownRoot = `${own.pulledRoot.replaceAll("\\", "/")}/`;
  const root = PULLED_ROOTS.find((prefix) => path.startsWith(`${prefix}@`));
  if (root === undefined) return ownSkillPaths(file, own.skillsDirs);
  return root === ownRoot ? [] : [`${ownRoot}${path.slice(root.length)}`];
}
