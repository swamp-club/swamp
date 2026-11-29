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

import type { LibSwampContext } from "../context.ts";
import { notFound, validationFailed } from "../errors.ts";
import type { SourceModifyEvent } from "./source_events.ts";
import type { SwampSourcesConfig } from "../../domain/repo/swamp_sources.ts";
import {
  expandSourcePaths,
  readSwampSources,
  removeSwampSources,
  writeSwampSources,
} from "../../infrastructure/persistence/swamp_sources_repository.ts";
import { resolveSourceBaseDirs } from "../../infrastructure/persistence/git_worktree.ts";
import { existsSync } from "@std/fs/exists";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { canonicalizePathFor } from "../../infrastructure/persistence/canonicalize_path.ts";
import { removeSourceSkills } from "./source_skills.ts";

export interface SourceRemoveDeps {
  readSources: () => Promise<SwampSourcesConfig | null>;
  writeSources: (config: SwampSourcesConfig) => Promise<void>;
  removeSources: () => Promise<void>;
  purgeCatalogByPrefix: (prefix: string) => number;
  expandPath: (path: string) => Promise<string[]>;
  removeSkills: (skillNames: string[]) => Promise<void>;
}

/**
 * the catalog keys rows by canonical path and matches a prefix with LIKE, so
 * without the trailing slash source ext would also take rows under extensions
 */
export function catalogPrefixFor(path: string, isWindows: boolean): string {
  const canonical = canonicalizePathFor(path, isWindows);
  return canonical.endsWith("/") ? canonical : `${canonical}/`;
}

export async function createSourceRemoveDeps(
  repoDir: string,
  skillsDirs?: string[],
): Promise<SourceRemoveDeps> {
  const dirs = skillsDirs?.length ? skillsDirs : [];
  const { baseDir, legacyBaseDir, workingTree } = await resolveSourceBaseDirs(
    repoDir,
  );
  return {
    readSources: () => readSwampSources(repoDir),
    writeSources: (config) => writeSwampSources(repoDir, config),
    removeSources: () => removeSwampSources(repoDir),
    purgeCatalogByPrefix: (prefix: string) => {
      const dbPath = swampPath(repoDir, "_extension_catalog.db");
      if (!existsSync(dbPath)) return 0;
      const catalog = new ExtensionCatalogStore(dbPath);
      try {
        return catalog.removeBySourcePrefix(
          catalogPrefixFor(prefix, Deno.build.os === "windows"),
        );
      } finally {
        catalog.close();
      }
    },
    expandPath: async (path: string) => {
      const paths = (await expandSourcePaths(
        { sources: [{ path }] },
        repoDir,
        baseDir,
        legacyBaseDir,
      )).map((s) => s.path);
      if (workingTree === undefined) return paths;
      // rows may be keyed under either resolution, so both are purged
      const own = await expandSourcePaths(
        { sources: [{ path }] },
        repoDir,
        baseDir,
        legacyBaseDir,
        workingTree,
      );
      for (const source of own) {
        if (!paths.includes(source.path)) paths.push(source.path);
      }
      return paths;
    },
    removeSkills: async (skillNames) => {
      for (const dir of dirs) {
        await removeSourceSkills(skillNames, dir);
      }
    },
  };
}

export async function* sourceRemove(
  _ctx: LibSwampContext,
  deps: SourceRemoveDeps,
  path: string,
): AsyncIterable<SourceModifyEvent> {
  yield { kind: "resolving" };

  const existing = await deps.readSources();
  if (!existing || existing.sources.length === 0) {
    yield {
      kind: "error",
      error: validationFailed(
        "No extension sources configured. Nothing to remove.",
      ),
    };
    return;
  }

  const idx = existing.sources.findIndex((s) => s.path === path);
  if (idx === -1) {
    yield {
      kind: "error",
      error: notFound("Extension source", path),
    };
    return;
  }

  const removed = existing.sources[idx];
  const updated = existing.sources.filter((_, i) => i !== idx);

  if (removed.installedSkills && removed.installedSkills.length > 0) {
    await deps.removeSkills(removed.installedSkills);
  }

  if (updated.length === 0) {
    await deps.removeSources();
  } else {
    await deps.writeSources({ sources: updated });
  }

  const expandedPaths = await deps.expandPath(removed.path);
  for (const expandedPath of expandedPaths) {
    deps.purgeCatalogByPrefix(expandedPath);
  }

  const removedSkills = removed.installedSkills;
  yield {
    kind: "completed",
    data: {
      action: "removed",
      path,
      only: removed.only,
      totalSources: updated.length,
      ...(removedSkills?.length ? { installedSkills: removedSkills } : {}),
    },
  };
}
