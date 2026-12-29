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

import { resolve } from "@std/path";
import type { LibSwampContext } from "../context.ts";
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type { WorkspaceRegistryRepository } from "../../domain/workspace/workspace_registry.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { realPathOrSelf } from "./workspace_store.ts";

const FOLDER_LOOKUPS_AT_ONCE = 32;

/** the registry entry for `repoDir`, or undefined when it is not registered */
export async function findCurrentWorkspace(
  registry: Pick<WorkspaceRegistryRepository, "load">,
  repoDir: string,
  realPath: (path: string) => Promise<string> = realPathOrSelf,
): Promise<BehaviorWorkspace | undefined> {
  const loaded = await registry.load();
  if (!loaded) return undefined;
  // Imports are registered by their real path (/tmp vs /private/tmp).
  const real = await realPath(resolve(repoDir));
  const exact = loaded.getByPath(real);
  if (exact) return { name: exact.name, folder: real };
  const entries = loaded.list();
  // no stored path matches, so only an entry stored as a link still can
  for (let i = 0; i < entries.length; i += FOLDER_LOOKUPS_AT_ONCE) {
    const batch = entries.slice(i, i + FOLDER_LOOKUPS_AT_ONCE);
    const folders = await Promise.all(batch.map((e) => realPath(e.path)));
    const found = batch.find((_, at) => folders[at] === real);
    if (found) return { name: found.name, folder: real };
  }
  return undefined;
}

export function createCurrentWorkspaceLookup(
  repoDir: string,
): () => Promise<BehaviorWorkspace | undefined> {
  return () =>
    findCurrentWorkspace(new WorkspaceRegistryFileRepository(), repoDir);
}

/** a lookup that throws reads as an unregistered repo, so a search never fails on it */
export async function lookUpCurrentWorkspace(
  ctx: LibSwampContext,
  lookup: (() => Promise<BehaviorWorkspace | undefined>) | undefined,
): Promise<BehaviorWorkspace | undefined> {
  if (!lookup) return undefined;
  try {
    return await lookup();
  } catch (error) {
    ctx.logger.debug`Workspace lookup failed: ${String(error)}`;
    return undefined;
  }
}

export function createRegisteredWorkspaceNamesLookup(): () => Promise<
  readonly string[]
> {
  return async () => {
    const loaded = await new WorkspaceRegistryFileRepository().load();
    return loaded?.list().map((entry) => entry.name) ?? [];
  };
}

/** undefined when absent or failing: warnings then never call a name unknown */
export async function lookUpRegisteredWorkspaceNames(
  ctx: LibSwampContext,
  lookup: (() => Promise<readonly string[]>) | undefined,
): Promise<readonly string[] | undefined> {
  if (!lookup) return undefined;
  try {
    return await lookup();
  } catch (error) {
    ctx.logger.debug`Workspace registry lookup failed: ${String(error)}`;
    return undefined;
  }
}
