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

import { dirname, join, relative, SEPARATOR } from "@std/path";
import { CorruptLockfileError } from "../../domain/extensions/corrupt_lockfile_error.ts";
import type { UnreadableConfigFile } from "../../domain/unreadable_config_file.ts";
import {
  type ExtensionWorkflowDir,
  type ExtensionWorkflowOwners,
  type ExtensionWorkflowRepository,
  scanExtensionWorkflowOwners,
} from "../../infrastructure/persistence/extension_workflow_repository.ts";
import {
  findMissingPulledWorkflowFiles,
  type InstalledEntries,
  readInstalledEntriesWithRetry,
} from "../../infrastructure/persistence/installed_entries.ts";
import {
  isPreScanExcluded,
  resolveRepoSources,
} from "../../infrastructure/persistence/swamp_sources_repository.ts";
import { enumeratePulledExtensionDirs } from "../extensions/enumerate_pulled.ts";

export interface ExtensionWorkflowSources {
  extensionWorkflowRepo:
    | Pick<ExtensionWorkflowRepository, "getWorkflowDirs">
    | null;
  /** the resolved lockfile, which the repository's pulled workflows come from */
  lockfilePath: string;
}

interface ListedDirs {
  dirs: ExtensionWorkflowDir[];
  unreadable: UnreadableConfigFile[];
}

interface PulledDirs extends ListedDirs {
  installed?: InstalledEntries;
}

/**
 * lists pulled and source directories from disk, since serve's repository
 * learns of an extension installed beside it only on its next reload
 */
export async function findExtensionWorkflowOwners(
  repoDir: string,
  sources: ExtensionWorkflowSources,
): Promise<ExtensionWorkflowOwners> {
  const source = await sourceWorkflowDirs(repoDir);
  const pulled = await pulledWorkflowDirs(repoDir, sources.lockfilePath);
  const byDir = new Map<string, ExtensionWorkflowDir>();
  for (
    const entry of [
      ...source.dirs,
      ...pulled.dirs,
      ...(sources.extensionWorkflowRepo?.getWorkflowDirs() ?? []).map((
        dir,
      ) => ({ dir, root: dir })),
    ]
  ) {
    if (!byDir.has(entry.dir)) byDir.set(entry.dir, entry);
  }
  const scanned = await scanExtensionWorkflowOwners([...byDir.values()]);
  const missing = pulled.installed === undefined
    ? []
    : await findMissingPulledWorkflowFiles(
      repoDir,
      pulled.installed,
      scanned.walked,
    );
  return {
    ids: scanned.ids,
    withoutJobs: scanned.withoutJobs,
    unreadable: [
      ...scanned.unreadable,
      ...missing.map((file): UnreadableConfigFile => ({
        path: join(repoDir, file),
        root: repoDir,
        reason: "missing",
      })),
      ...pulled.unreadable,
      ...source.unreadable,
    ],
  };
}

function isRepoTooling(sourcePath: string, path: string): boolean {
  return isPreScanExcluded(sourcePath, path) ||
    relative(sourcePath, path).split(SEPARATOR).some((s) => s.startsWith("."));
}

async function sourceWorkflowDirs(repoDir: string): Promise<ListedDirs> {
  const { resolved, warnings } = await resolveRepoSources(repoDir, {
    quiet: true,
    kind: "workflows",
  });
  return {
    dirs: resolved.flatMap(({ workflowsDir, sourcePath }) =>
      workflowsDir === undefined ? [] : [{
        dir: workflowsDir,
        root: sourcePath,
        listedNow: true,
        // a source loaded whole also holds CI files and the like
        ...(workflowsDir === sourcePath
          ? { isIgnored: (path) => isRepoTooling(sourcePath, path) }
          : {}),
      }]
    ),
    unreadable: warnings.map(({ sourcePath, reason }) => ({
      path: sourcePath,
      root: sourcePath,
      reason: reason === "not_found" ? "missing" : "broken",
    })),
  };
}

async function pulledWorkflowDirs(
  repoDir: string,
  lockfilePath: string,
): Promise<PulledDirs> {
  try {
    const installed = await readInstalledEntriesWithRetry(lockfilePath);
    const dirs = await enumeratePulledExtensionDirs(
      lockfilePath,
      repoDir,
      "workflows",
    );
    return {
      dirs: dirs.map((dir) => ({ dir, root: dir, listedNow: true })),
      unreadable: [],
      installed,
    };
  } catch (error) {
    if (!(error instanceof CorruptLockfileError)) throw error;
    return {
      dirs: [],
      unreadable: [{
        path: lockfilePath,
        root: dirname(lockfilePath),
        reason: "broken",
      }],
    };
  }
}
