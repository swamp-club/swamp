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
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type { WorkspaceRegistryRepository } from "../../domain/workspace/workspace_registry.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { realPathOrSelf } from "./workspace_store.ts";

/** the registry entry for `repoDir`, or undefined when it is not registered */
export async function findCurrentWorkspace(
  registry: Pick<WorkspaceRegistryRepository, "load">,
  repoDir: string,
): Promise<BehaviorWorkspace | undefined> {
  const loaded = await registry.load();
  if (!loaded) return undefined;
  // Imports are registered by their real path (/tmp vs /private/tmp).
  const real = await realPathOrSelf(resolve(repoDir));
  for (const entry of loaded.list()) {
    if (entry.path === real || await realPathOrSelf(entry.path) === real) {
      return { name: entry.name, folder: real };
    }
  }
  return undefined;
}

export function createCurrentWorkspaceLookup(
  repoDir: string,
): () => Promise<BehaviorWorkspace | undefined> {
  return () =>
    findCurrentWorkspace(new WorkspaceRegistryFileRepository(), repoDir);
}
