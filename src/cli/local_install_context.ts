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

import { join } from "@std/path";
import type { Logger } from "@logtape/logtape";
import { recordedSkillsDirs } from "../domain/repo/skill_dirs.ts";
import type { ExtensionArchiveCache } from "../domain/extensions/extension_archive_cache.ts";
import type { LockfileRepository } from "../infrastructure/persistence/lockfile_repository.ts";
import {
  SWAMP_SUBDIRS,
  swampPath,
} from "../infrastructure/persistence/paths.ts";
import type { UpstreamExtensionEntry } from "../infrastructure/persistence/upstream_extensions.ts";
import type {
  ExtensionRef,
  ExtensionRegistryInfo,
  InstallContext,
} from "../libswamp/extensions/pull.ts";

export function localSkillsDirs(
  repoDir: string,
  pinnedEntry: UpstreamExtensionEntry | null,
): {
  skillsDirs: string[];
  pulledSkillsDirs: string[];
  recordedDirs: string[];
} {
  const pinnedFiles = (pinnedEntry?.files ?? []).map((f) =>
    f.replaceAll("\\", "/")
  );
  // skills return to the dirs the entry records, so a reinstall prunes none of them
  const recordedDirs = recordedSkillsDirs(pinnedFiles);
  const pulledSkillsDirs = [swampPath(repoDir, SWAMP_SUBDIRS.pulledSkills)];
  return {
    skillsDirs: recordedDirs.length > 0
      ? recordedDirs.map((dir) => join(repoDir, dir))
      : pulledSkillsDirs,
    pulledSkillsDirs,
    recordedDirs,
  };
}

export interface LocalInstallInputs {
  name: string;
  repoDir: string;
  /** the entry this checkout's own lockfile records, or the team pin */
  pinnedEntry: UpstreamExtensionEntry | null;
  /** names the team's lockfile records, never reinstalled as dependencies */
  teamInstalled: readonly string[];
  lockfileRepository: LockfileRepository;
  force: boolean;
  getExtension: (name: string) => Promise<ExtensionRegistryInfo | null>;
  downloadArchive: (
    name: string,
    version: string,
    channel?: string,
  ) => Promise<Uint8Array>;
  getChecksum: (
    name: string,
    version: string,
    channel?: string,
  ) => Promise<string | null>;
  logger: Logger;
  archiveCache?: ExtensionArchiveCache;
  installPolicy: InstallContext["installPolicy"];
  getVersionDependencies?: InstallContext["getVersionDependencies"];
}

/** the install the auto-resolver makes: into this checkout's own lockfile */
export function buildLocalInstallContext(
  inputs: LocalInstallInputs,
): { ref: ExtensionRef; ctx: InstallContext } {
  const { name, repoDir, pinnedEntry } = inputs;
  const { skillsDirs, pulledSkillsDirs } = localSkillsDirs(
    repoDir,
    pinnedEntry,
  );
  return {
    ref: { name, version: pinnedEntry?.version ?? null },
    ctx: {
      getExtension: inputs.getExtension,
      downloadArchive: inputs.downloadArchive,
      getChecksum: inputs.getChecksum,
      logger: inputs.logger,
      lockfileRepository: inputs.lockfileRepository,
      skillsDirs,
      // Dependencies merge into existing skill dirs without a conflict,
      // so they stay out of the user's tool dirs.
      dependencySkillsDirs: pulledSkillsDirs,
      repoDir,
      force: inputs.force,
      alreadyPulled: new Set<string>(
        inputs.teamInstalled.filter((n) => n !== name),
      ),
      depth: 0,
      ...(pinnedEntry?.checksum
        ? { expectedChecksum: pinnedEntry.checksum }
        : {}),
      ...(pinnedEntry?.channel ? { channel: pinnedEntry.channel } : {}),
      ...(inputs.archiveCache ? { archiveCache: inputs.archiveCache } : {}),
      installPolicy: inputs.installPolicy,
      ...(inputs.getVersionDependencies
        ? { getVersionDependencies: inputs.getVersionDependencies }
        : {}),
    },
  };
}
