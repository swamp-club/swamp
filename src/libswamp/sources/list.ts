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
import type { SourceListEntry, SourceListEvent } from "./source_events.ts";
import { isGlobPattern } from "../../domain/repo/swamp_sources.ts";
import type {
  ExtensionKind,
  SwampSource,
  SwampSourcesConfig,
} from "../../domain/repo/swamp_sources.ts";
import {
  expandSourcePaths,
  readSwampSources,
  resolveExtensionKindsForSource,
} from "../../infrastructure/persistence/swamp_sources_repository.ts";
import {
  resolveSourceBaseDirs,
  type WorkingTree,
} from "../../infrastructure/persistence/git_worktree.ts";
import { resolveSourceHasApps } from "./source_apps.ts";

export interface SourceListDeps {
  readSources: () => Promise<SwampSourcesConfig | null>;
  repoDir: string;
  sourceBaseDir: string;
  /**
   * git root fallback for relative paths recorded before sources resolved from
   * the repository; see resolveSourceBaseDirs
   */
  legacyBaseDir?: string;
  workingTree?: WorkingTree;
  resolveKinds: (source: SwampSource) => Promise<ExtensionKind[]>;
  hasApps: (source: SwampSource) => Promise<boolean>;
}

export async function createSourceListDeps(
  repoDir: string,
): Promise<SourceListDeps> {
  const { baseDir, legacyBaseDir, workingTree } = await resolveSourceBaseDirs(
    repoDir,
  );
  return {
    readSources: () => readSwampSources(repoDir),
    repoDir,
    sourceBaseDir: baseDir,
    legacyBaseDir,
    workingTree,
    resolveKinds: (source) =>
      resolveExtensionKindsForSource(
        source,
        baseDir,
        legacyBaseDir,
        workingTree,
      ),
    hasApps: (source) =>
      resolveSourceHasApps(source, baseDir, legacyBaseDir, workingTree),
  };
}

export async function* sourceList(
  _ctx: LibSwampContext,
  deps: SourceListDeps,
): AsyncIterable<SourceListEvent> {
  yield { kind: "resolving" };

  const config = await deps.readSources();
  if (!config || config.sources.length === 0) {
    yield {
      kind: "completed",
      data: { sources: [] },
    };
    return;
  }

  const entries: SourceListEntry[] = [];

  for (const source of config.sources) {
    const entry: SourceListEntry = {
      path: source.path,
      only: source.only,
      expandedPaths: [],
      status: "valid",
    };

    try {
      if (isGlobPattern(source.path)) {
        const expanded = await expandSourcePaths(
          { sources: [source] },
          deps.repoDir,
          deps.sourceBaseDir,
          deps.legacyBaseDir,
          deps.workingTree,
        );
        entry.expandedPaths = expanded.map((s) => s.path);
        if (expanded.length === 0) {
          entry.status = "path_not_found";
        } else {
          await resolveContributions(deps, source, entry);
        }
      } else {
        // A path that becomes a glob only after env expansion can expand
        // to nothing.
        const expanded = await expandSourcePaths(
          { sources: [source] },
          deps.repoDir,
          deps.sourceBaseDir,
          deps.legacyBaseDir,
          deps.workingTree,
        );
        const [first] = expanded;
        // in a working tree a source mounts its checkout copy and the main one
        entry.expandedPaths = deps.workingTree !== undefined
          ? expanded.map((s) => s.path)
          : first
          ? [first.path]
          : [];

        let exists = false;
        if (first) {
          try {
            const stat = await Deno.stat(first.path);
            exists = stat.isDirectory;
          } catch {
            exists = false;
          }
        }

        if (!exists) {
          entry.status = "path_not_found";
        } else {
          await resolveContributions(deps, source, entry);
        }
      }
    } catch {
      // Expansion or resolver threw (e.g., unset env var, unreadable
      // marker) — surface the source but mark it missing so the user
      // sees something went wrong without aborting the rest of the list.
      entry.status = "path_not_found";
    }

    entries.push(entry);
  }

  yield {
    kind: "completed",
    data: { sources: entries },
  };
}

async function resolveContributions(
  deps: SourceListDeps,
  source: SwampSource,
  entry: SourceListEntry,
): Promise<void> {
  const kinds = await deps.resolveKinds(source);
  const hasApps = await deps.hasApps(source);
  if (kinds.length > 0) entry.resolvedKinds = kinds;
  if (hasApps) entry.hasApps = true;
  if (kinds.length === 0 && !hasApps) entry.status = "no_extensions";
}
