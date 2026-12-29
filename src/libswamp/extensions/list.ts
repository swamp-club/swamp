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

import type { ExtensionPackageInventory } from "../../domain/extensions/extension_packages.ts";
import { join } from "@std/path";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import {
  findMissingPulledExtensions,
  isAbsentFromDisk,
  type MissingPulledExtensionState,
  pathsToRemoveForReinstall,
  readInstalledEntriesWithRetry,
} from "../../infrastructure/persistence/installed_entries.ts";
import { resolvePulledExtensionsRoot } from "../../infrastructure/persistence/paths.ts";
import {
  readInstalledExtensionInventory,
  readLocalExtensionInventory,
} from "../../infrastructure/persistence/installed_extension_packages.ts";
import type { ExtensionKind } from "../../domain/repo/swamp_sources.ts";
import { readManifestIdentityAt } from "../../infrastructure/persistence/local_manifest_reader.ts";
import { readPublishedChannel } from "../../infrastructure/persistence/upstream_extensions.ts";
import { isVersionConstraint } from "./pull.ts";
import { detectLocalEditsForExtension } from "./local_edits.ts";
import { typeCollective } from "../../domain/extensions/extension_auto_resolver.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface ExtensionListEntry {
  name: string;
  version: string;
  pulledAt: string;
  files: string[];
  channel?: string;
  /** differs from channel when an exact version was pulled from another channel */
  publishedChannel?: string;
  /**
   * present only when it differs from the lockfile's pinned version: the loaded
   * code is not what the lockfile pins
   */
  onDiskVersion?: string;
  /**
   * present when the entry comes only from the transitional in-repo
   * auto-resolve lockfile, not the team's lockfile
   */
  autoResolved?: true;
  /** set on auto-resolved rows when the caller passed the repository's trust */
  trust?: "repo" | "login";
  /** an auto-resolved row whose files differ from what was recorded */
  localEdits?: true;
  removeToReinstall?: string[];
  /** present when tracked source files are not on disk */
  missing?: MissingPulledExtensionState;
  missingFiles?: string[];
  /** the auto-resolver reinstalls it when one of its types is needed */
  installsOnNextUse?: true;
  /** present when packages were asked for; null when its name leaves the install root */
  packages?: ExtensionPackageInventory | null;
}

export interface ExtensionListData {
  extensions: ExtensionListEntry[];
  /** the repository's own extension code; present when packages were asked for */
  local?: ExtensionPackageInventory;
}

export type ExtensionListEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: ExtensionListData }
  | { kind: "error"; error: SwampError };

export interface ExtensionListDeps {
  lockfileRepository: LockfileRepository;
  /** set to report each extension's packages, read from disk only */
  readPackages?: (name: string) => Promise<ExtensionPackageInventory | null>;
  readLocalPackages?: () => Promise<ExtensionPackageInventory>;
  readOnDiskVersion?: (name: string) => string | null;
  autoResolvedNames?: ReadonlySet<string>;
  trustOf?: (name: string) => "repo" | "login";
  locallyEdited?: ReadonlySet<string>;
  removeToReinstall?: (name: string) => string[];
  missingOnDisk?: ReadonlyMap<
    string,
    {
      state: MissingPulledExtensionState;
      missingFiles: string[];
      installsOnNextUse: boolean;
    }
  >;
}

/**
 * the resolved entry wins on a clash, and an auto-resolved entry gone from disk
 * that awaits reinstall is not listed
 */
export async function createExtensionListDeps(
  repoDir: string,
  lockfilePath: string,
  localLockfilePath?: string,
  options?: {
    waitBeforeRetry?: () => Promise<void>;
    /** the repository's own trusted collectives; omit to report no trust */
    repoTrustedCollectives?: readonly string[];
    /** report packages, with the repository's own extension dirs as the loader resolves them */
    packages?: { ownDirs: ReadonlyMap<ExtensionKind, readonly string[]> };
  },
): Promise<ExtensionListDeps> {
  const installed = await readInstalledEntriesWithRetry(
    lockfilePath,
    localLockfilePath,
    options?.waitBeforeRetry,
  );
  const { entries, localOnly } = installed;
  // An auto-resolved extension gone from disk is not installed: the
  // auto-resolver reinstalls it the next time one of its types is needed.
  const listed = { ...entries };
  for (const name of localOnly) {
    if (await isAbsentFromDisk(repoDir, name, entries[name])) {
      delete listed[name];
    }
  }
  const missing = await findMissingPulledExtensions(
    repoDir,
    installed,
    localLockfilePath,
  );
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  const trusted = options?.repoTrustedCollectives;
  const locallyEdited = new Set<string>();
  if (trusted !== undefined && localLockfilePath !== undefined) {
    const allNames = Object.keys(entries);
    for (const name of localOnly) {
      const status = await detectLocalEditsForExtension(
        repoDir,
        name,
        localLockfilePath,
        pulledRoot,
        allNames,
      );
      if (status === "mismatch") locallyEdited.add(name);
    }
  }
  const packages = options?.packages;
  return {
    ...(packages === undefined ? {} : {
      readPackages: (name: string) =>
        readInstalledExtensionInventory(repoDir, name),
      readLocalPackages: () =>
        readLocalExtensionInventory(repoDir, packages.ownDirs),
    }),
    ...(trusted === undefined ? {} : {
      trustOf: (name: string) => {
        const bare = name.startsWith("@") ? name.slice(1) : name;
        const collective = typeCollective(bare);
        return collective !== undefined && trusted.includes(collective)
          ? "repo"
          : "login";
      },
      locallyEdited,
    }),
    lockfileRepository: new LockfileRepository(lockfilePath, listed),
    readOnDiskVersion: (name) =>
      readManifestIdentityAt(join(pulledRoot, name, "manifest.yaml"))
        ?.version ?? null,
    autoResolvedNames: localOnly,
    removeToReinstall: (name) =>
      pathsToRemoveForReinstall(repoDir, name, entries),
    missingOnDisk: new Map(
      missing.map((m) => [m.name, {
        state: m.state,
        missingFiles: m.missingFiles,
        installsOnNextUse: m.installsOnNextUse,
      }]),
    ),
  };
}

export async function* extensionList(
  _ctx: LibSwampContext,
  deps: ExtensionListDeps,
): AsyncIterable<ExtensionListEvent> {
  yield* withGeneratorSpan(
    "swamp.extension.list",
    {},
    (async function* () {
      yield { kind: "resolving" };

      const upstreamData = deps.lockfileRepository.getAllEntries();

      const entries: ExtensionListEntry[] = Object.entries(upstreamData)
        .map(([name, entry]) => {
          // Entries without a pinned version have nothing to compare.
          const onDisk = !entry.version || isVersionConstraint(entry.version)
            ? null
            : deps.readOnDiskVersion?.(name) ?? null;
          const publishedChannel = readPublishedChannel(entry);
          const missing = deps.missingOnDisk?.get(name);
          return {
            name,
            version: entry.version,
            pulledAt: entry.pulledAt ?? "",
            files: entry.files ?? [],
            ...(entry.channel ? { channel: entry.channel } : {}),
            ...(publishedChannel ? { publishedChannel } : {}),
            ...(onDisk && onDisk !== entry.version
              ? { onDiskVersion: onDisk }
              : {}),
            ...(deps.autoResolvedNames?.has(name)
              ? {
                autoResolved: true as const,
                ...(deps.trustOf ? { trust: deps.trustOf(name) } : {}),
                ...(deps.locallyEdited?.has(name)
                  ? { localEdits: true as const }
                  : {}),
                ...(deps.removeToReinstall
                  ? { removeToReinstall: deps.removeToReinstall(name) }
                  : {}),
              }
              : {}),
            ...(missing
              ? {
                missing: missing.state,
                missingFiles: missing.missingFiles,
                ...(missing.installsOnNextUse
                  ? { installsOnNextUse: true as const }
                  : {}),
              }
              : {}),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      const readPackages = deps.readPackages;
      if (readPackages) {
        for (const entry of entries) {
          entry.packages = await readPackages(entry.name);
        }
      }
      const local = deps.readLocalPackages
        ? await deps.readLocalPackages()
        : undefined;

      yield {
        kind: "completed",
        data: { extensions: entries, ...(local ? { local } : {}) },
      };
    })(),
  );
}
