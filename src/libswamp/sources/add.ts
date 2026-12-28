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
import { alreadyExists, validationFailed } from "../errors.ts";
import type { SourceModifyEvent } from "./source_events.ts";
import {
  EXTENSION_KINDS,
  type ExtensionKind,
  isGlobPattern,
  type SwampSource,
  type SwampSourcesConfig,
} from "../../domain/repo/swamp_sources.ts";
import {
  expandSourcePaths,
  readSwampSources,
  resolveExtensionKindsForSource,
  writeSwampSources,
} from "../../infrastructure/persistence/swamp_sources_repository.ts";
import { realCanonicalPath } from "../../infrastructure/persistence/canonicalize_path.ts";
import { expandEnvVars } from "../../infrastructure/persistence/env_path.ts";
import { resolveSourceBaseDirs } from "../../infrastructure/persistence/git_worktree.ts";
import {
  copySourceSkills,
  removeSourceSkills,
  type ResolvedSkill,
  resolveSourceSkills,
} from "./source_skills.ts";
import { resolveSourceHasApps } from "./source_apps.ts";

export interface SourceAddDeps {
  readSources: () => Promise<SwampSourcesConfig | null>;
  writeSources: (config: SwampSourcesConfig) => Promise<void>;
  resolveKinds: (source: SwampSource) => Promise<ExtensionKind[]>;
  hasApps: (source: SwampSource) => Promise<boolean>;
  expandSource: (source: SwampSource) => Promise<SwampSource[]>;
  resolveSkills: (sourcePath: string) => Promise<ResolvedSkill[]>;
  copySkills: (skills: ResolvedSkill[]) => Promise<string[]>;
  cleanupSkills: (skillNames: string[]) => Promise<void>;
  /**
   * directories already scanned by default; a source resolving to one is
   * rejected, as every file would be processed twice, producing
   * nondeterministic BundleBuildFailed errors
   */
  defaultKindDirs: readonly string[];
  /** the directory a source path names, spelled as defaultKindDirs are */
  resolveDir: (path: string) => string;
}

export async function createSourceAddDeps(
  repoDir: string,
  tools?: string[],
  skillsDirs?: string[],
  defaultKindDirs?: readonly string[],
): Promise<SourceAddDeps> {
  const resolvedTools = tools?.length ? tools : ["claude"];
  const dirs = skillsDirs?.length ? skillsDirs : [];
  // new entries resolve from the repository only, never the git-root fallback,
  // so the legacy form is not recorded again
  const { baseDir: sourceBaseDir, workingTree } = await resolveSourceBaseDirs(
    repoDir,
  );
  return {
    readSources: () => readSwampSources(repoDir),
    writeSources: (config) => writeSwampSources(repoDir, config),
    resolveKinds: (source) =>
      resolveExtensionKindsForSource(
        source,
        sourceBaseDir,
        undefined,
        workingTree,
      ),
    hasApps: (source) =>
      resolveSourceHasApps(source, sourceBaseDir, undefined, workingTree),
    expandSource: (source) =>
      expandSourcePaths(
        { sources: [source] },
        repoDir,
        sourceBaseDir,
        undefined,
        workingTree,
      ),
    resolveSkills: (sourcePath) =>
      resolveSourceSkills(sourcePath, resolvedTools),
    copySkills: async (skills) => {
      const allCopied: string[] = [];
      for (const dir of dirs) {
        const copied = await copySourceSkills(skills, dir);
        allCopied.push(...copied);
      }
      return allCopied;
    },
    cleanupSkills: async (skillNames) => {
      for (const dir of dirs) {
        await removeSourceSkills(skillNames, dir);
      }
    },
    defaultKindDirs: (defaultKindDirs ?? []).map((dir) =>
      realCanonicalPath(resolve(repoDir, dir))
    ),
    resolveDir: (path) =>
      realCanonicalPath(resolve(repoDir, expandEnvVars(path))),
  };
}

export async function* sourceAdd(
  _ctx: LibSwampContext,
  deps: SourceAddDeps,
  path: string,
  only?: ExtensionKind[],
): AsyncIterable<SourceModifyEvent> {
  yield { kind: "resolving" };

  if (!path || path.trim() === "") {
    yield {
      kind: "error",
      error: validationFailed("Source path must not be empty."),
    };
    return;
  }

  const existing = await deps.readSources();
  const sources = existing?.sources ?? [];

  if (sources.some((s) => s.path === path)) {
    yield {
      kind: "error",
      error: alreadyExists("Extension source", path),
    };
    return;
  }

  // Reject paths that overlap with a default extension scan directory.
  // These are already scanned as the primary dir in buildIndex(); adding
  // them as a source mount causes every file to be discovered twice.
  if (!isGlobPattern(path) && deps.defaultKindDirs.length > 0) {
    const resolvedPath = deps.resolveDir(path);
    for (const kindDir of deps.defaultKindDirs) {
      if (kindDir === resolvedPath) {
        yield {
          kind: "error",
          error: validationFailed(
            `'${path}' is already scanned as a default extension directory. ` +
              `Source mounts are for external directories — local extensions ` +
              `under this path are loaded automatically.`,
          ),
        };
        return;
      }
    }
  }

  // Validate that the source actually contributes extensions. Concrete
  // paths must resolve to ≥1 kind; unexpanded globs are allowed so users
  // can configure sources before the target dirs exist (pre-population).
  const tentative: SwampSource = only ? { path, only } : { path };
  const isGlob = isGlobPattern(path);
  let cachedExpansions: SwampSource[] | undefined;
  const resolvedKinds = await deps.resolveKinds(tentative);
  if (resolvedKinds.length === 0 && !(await deps.hasApps(tentative))) {
    if (isGlob) {
      cachedExpansions = await deps.expandSource(tentative);
      if (cachedExpansions.length > 0) {
        yield {
          kind: "error",
          error: validationFailed(
            `No extensions or apps found under glob '${path}'. ` +
              `All ${cachedExpansions.length} matched path(s) lack ` +
              `'extensions/<kind>/' subdirectories, files declaring ` +
              `extension exports (model, vault, datastore, report, ` +
              `webhook, auditSink, eventSource, or workflow), or an app at ` +
              `'extensions/apps/<folder>/app.yaml'. Check the target paths or remove ` +
              `the source.`,
          ),
        };
        return;
      }
    } else {
      const probed = only ?? EXTENSION_KINDS;
      yield {
        kind: "error",
        error: validationFailed(
          `No extensions or apps found at '${path}'. ` +
            `Expected one of: 'extensions/<kind>/' subdirectories (where ` +
            `<kind> is one of ${probed.join(", ")}), files declaring ` +
            `extension exports (model, vault, datastore, report, webhook, ` +
            `auditSink, eventSource) or workflow YAML directly in the path, or an app at ` +
            `'extensions/apps/<folder>/app.yaml'.`,
        ),
      };
      return;
    }
  }

  const newEntry: SwampSource = only ? { path, only } : { path };

  const sourcesToProbe = isGlob
    ? (cachedExpansions ?? await deps.expandSource(newEntry))
    : [newEntry];

  const allInstalledSkills: string[] = [];
  try {
    for (const source of sourcesToProbe) {
      const skills = await deps.resolveSkills(source.path);
      if (skills.length > 0) {
        const copied = await deps.copySkills(skills);
        allInstalledSkills.push(...copied);
      }
    }
  } catch (error) {
    if (allInstalledSkills.length > 0) {
      await deps.cleanupSkills(allInstalledSkills);
    }
    throw error;
  }

  if (allInstalledSkills.length > 0) {
    newEntry.installedSkills = allInstalledSkills;
  }

  const updated = [...sources, newEntry];
  await deps.writeSources({ sources: updated });

  yield {
    kind: "completed",
    data: {
      action: "added",
      path,
      only,
      totalSources: updated.length,
      ...(allInstalledSkills.length > 0
        ? { installedSkills: allInstalledSkills }
        : {}),
    },
  };
}
