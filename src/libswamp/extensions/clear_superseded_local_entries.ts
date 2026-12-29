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

import { dirname, join, relative, resolve, SEPARATOR } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { findRetainingClaimants } from "../../domain/extensions/extension_path_claims.ts";
import { datastoreExtensionCandidates } from "../../domain/datastore/datastore_extension_candidates.ts";
import { blockingLeftJournals } from "../../infrastructure/persistence/extension_install_transaction.ts";
import { readInstalledEntriesWithRetry } from "../../infrastructure/persistence/installed_entries.ts";
import { transitionalLocalLockfilePath } from "../../infrastructure/persistence/installed_entries.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { effectiveDatastoreType } from "../../infrastructure/persistence/managed_config_lockfile.ts";
import {
  extensionInstallRoots,
  resolvePulledExtensionsRoot,
  SWAMP_SUBDIRS,
  swampPath,
} from "../../infrastructure/persistence/paths.ts";
import { pulledExtensionsLock } from "../../infrastructure/persistence/pulled_extensions_lock.ts";
import type { RepoMarkerData } from "../../infrastructure/persistence/repo_marker_repository.ts";
import {
  assertContainedPath,
  PathTraversalError,
} from "../../infrastructure/persistence/safe_path.ts";
import {
  readUpstreamExtensions,
  type UpstreamExtensionsMap,
} from "../../infrastructure/persistence/upstream_extensions.ts";
import { enumeratePulledDatastoreExtensionsOnDisk } from "./enumerate_pulled.ts";
import { detectLocalEditsForExtension } from "./local_edits.ts";
import {
  flattenInstallResults,
  type InstallResult,
  parseExtensionRef,
} from "./pull.ts";
import { recoverPulledExtensionStagingLocked } from "./recover_staging.ts";

export interface ClearAfterPullInput {
  repoDir: string;
  marker: RepoMarkerData | null;
  /** undefined when the pull was cancelled or refused */
  result: InstallResult | undefined;
  /** where the pull recorded, and whether that record was published */
  lockfileWrite: { lockfilePath: string; publish: boolean };
}

export interface ClearedVersionChange {
  name: string;
  localVersion: string;
  sharedVersion: string;
}

export interface ClearAfterPullResult {
  cleared: string[];
  versionChanges: ClearedVersionChange[];
  swept: string[];
  warnings: string[];
}

const EMPTY: ClearAfterPullResult = {
  cleared: [],
  versionChanges: [],
  swept: [],
  warnings: [],
};

/** call only after the pull's transaction returned, so the shared entries are published */
export async function clearAfterPull(
  input: ClearAfterPullInput,
): Promise<ClearAfterPullResult> {
  const { repoDir, marker, result, lockfileWrite } = input;
  if (result === undefined || !lockfileWrite.publish) return EMPTY;
  const inRepoPath = transitionalLocalLockfilePath(
    repoDir,
    marker,
    lockfileWrite.lockfilePath,
  );
  if (inRepoPath === undefined) return EMPTY;
  const names = [...new Set(flattenInstallResults(result).map((r) => r.name))];

  return await pulledExtensionsLock.withLock(repoDir, async () => {
    const warnings: string[] = [];
    const recovery = await recoverPulledExtensionStagingLocked(repoDir, {
      lockfilePaths: [inRepoPath, lockfileWrite.lockfilePath],
    });
    const shared = (await readInstalledEntriesWithRetry(
      lockfileWrite.lockfilePath,
    )).entries;
    const local = await readUpstreamExtensions(inRepoPath);
    const kept = await datastoreKeepSet(repoDir, marker, local);
    if (kept === null) {
      return {
        ...EMPTY,
        warnings: [
          "Kept this checkout's own lockfile entries: the datastore " +
          "extension's dependencies could not be read, so it is not safe to " +
          "remove any of them.",
        ],
      };
    }

    const toClear: string[] = [];
    for (const name of names) {
      if (!Object.hasOwn(local, name) || !Object.hasOwn(shared, name)) {
        continue;
      }
      if (kept.has(name)) continue;
      if (blockingLeftJournals(recovery, name).length > 0) {
        warnings.push(
          `Kept ${name} in this checkout's own lockfile: an interrupted ` +
            `install of it has not been recovered.`,
        );
        continue;
      }
      toClear.push(name);
    }
    if (toClear.length === 0) return { ...EMPTY, warnings };

    const removed: UpstreamExtensionsMap = {};
    for (const name of toClear) removed[name] = local[name];
    const lockfile = await LockfileRepository.create(inRepoPath);
    await lockfile.restoreEntries(
      Object.fromEntries(toClear.map((name) => [name, null])),
    );
    const remaining = await readUpstreamExtensions(inRepoPath);

    const swept: string[] = [];
    for (const name of toClear) {
      for (const path of removed[name].files ?? []) {
        const outcome = await sweepPath(repoDir, name, path, remaining, shared);
        if (outcome === "swept") swept.push(path);
        else if (outcome !== "skipped") warnings.push(outcome);
      }
    }

    const versionChanges: ClearedVersionChange[] = [];
    for (const name of toClear) {
      const localVersion = removed[name].version;
      const sharedVersion = shared[name].version;
      if (localVersion !== sharedVersion) {
        versionChanges.push({ name, localVersion, sharedVersion });
      }
    }
    return { cleared: toClear, versionChanges, swept, warnings };
  });
}

/** strictly inside root, by path text */
function isUnder(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(SEPARATOR) &&
    resolve(root, rel) === path;
}

/** the swamp-owned dirs a cleared entry's own files may live in */
function ownRoots(repoDir: string, name: string): string[] {
  const roots = extensionInstallRoots(repoDir, name);
  return [
    resolve(join(resolvePulledExtensionsRoot(repoDir), name)),
    resolve(swampPath(repoDir, SWAMP_SUBDIRS.pulledSkills)),
    ...roots.bundleRoots.map((b) => resolve(b.live)),
  ];
}

/** "swept", "skipped" when not this entry's to remove, else a refusal warning */
async function sweepPath(
  repoDir: string,
  name: string,
  path: string,
  remaining: UpstreamExtensionsMap,
  shared: UpstreamExtensionsMap,
): Promise<string> {
  if (findRetainingClaimants(path, name, remaining).length > 0) {
    return "skipped";
  }
  if (findRetainingClaimants(path, "", shared).length > 0) return "skipped";
  try {
    assertContainedPath(path, repoDir);
  } catch (error) {
    if (error instanceof PathTraversalError) {
      return `Did not remove ${path}: it is outside the repository.`;
    }
    throw error;
  }
  const absRepo = resolve(repoDir);
  const absolute = resolve(absRepo, path);
  const root = ownRoots(absRepo, name).find((r) => isUnder(absolute, r));
  if (root === undefined) return "skipped";

  // a swamp-owned dir is never legitimately a link, even one inside the repo:
  // following it could reach a tool's skills or the user's own source
  let current = absRepo;
  for (const part of relative(absRepo, dirname(absolute)).split(SEPARATOR)) {
    if (part === "" || part === ".") continue;
    current = join(current, part);
    try {
      if ((await Deno.lstat(current)).isSymlink) {
        return `Did not remove ${path}: ${
          relative(absRepo, current)
        } is a link.`;
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return "skipped";
      throw error;
    }
  }
  let realPath: string;
  let realRoot: string;
  try {
    realPath = await Deno.realPath(dirname(absolute));
    realRoot = await Deno.realPath(root);
  } catch {
    return "skipped";
  }
  if (realPath !== realRoot && !isUnder(realPath, realRoot)) {
    return `Did not remove ${path}: it resolves outside ${
      relative(absRepo, root)
    }.`;
  }
  try {
    const stat = await Deno.lstat(absolute);
    await Deno.remove(absolute, { recursive: stat.isDirectory });
    return "swept";
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return "skipped";
    return `Did not remove ${path}: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
}

/** null when anything needed to decide is unreadable, so the caller keeps everything */
async function datastoreKeepSet(
  repoDir: string,
  marker: RepoMarkerData | null,
  local: UpstreamExtensionsMap,
): Promise<Set<string> | null> {
  let unreadable = false;
  const roots = new Map<string, string>();
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  for (
    const found of await enumeratePulledDatastoreExtensionsOnDisk(
      repoDir,
      true,
      {
        onUnreadable: () => {
          unreadable = true;
        },
      },
    )
  ) {
    roots.set(found.name, found.pulledRoot);
  }
  if (unreadable) return null;
  const type = effectiveDatastoreType(marker);
  for (const name of await datastoreExtensionCandidates(type)) {
    if (!roots.has(name) && Object.hasOwn(local, name)) {
      roots.set(name, pulledRoot);
    }
  }

  const keep = new Set<string>();
  const queue = [...roots.entries()];
  while (queue.length > 0) {
    const [name, root] = queue.shift()!;
    if (keep.has(name)) continue;
    keep.add(name);
    const deps = await readDependencies(root, name);
    if (deps === null) return null;
    for (const dep of deps) {
      if (!keep.has(dep)) queue.push([dep, pulledRoot]);
    }
  }
  return keep;
}

/** dependency names from the installed manifest; null on any doubt */
async function readDependencies(
  pulledRoot: string,
  name: string,
): Promise<string[] | null> {
  try {
    assertContainedPath(name, pulledRoot);
    const content = await Deno.readTextFile(
      join(pulledRoot, name, "manifest.yaml"),
    );
    const parsed = parseYaml(content);
    if (
      parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
    ) {
      return null;
    }
    const deps = (parsed as Record<string, unknown>).dependencies;
    if (deps === undefined) return [];
    if (!Array.isArray(deps)) return null;
    const names: string[] = [];
    for (const dep of deps) {
      if (typeof dep !== "string") return null;
      const depName = parseExtensionRef(dep).name;
      assertContainedPath(depName, pulledRoot);
      names.push(depName);
    }
    return names;
  } catch {
    return null;
  }
}

/** with no shared entry a pull keeps none of these extensions' local edits */
export async function findLocalEditsBeforePull(input: {
  repoDir: string;
  marker: RepoMarkerData | null;
  target: string;
  lockfileWrite: { lockfilePath: string; publish: boolean };
}): Promise<string[]> {
  const { repoDir, marker, target, lockfileWrite } = input;
  if (!lockfileWrite.publish) return [];
  const inRepoPath = transitionalLocalLockfilePath(
    repoDir,
    marker,
    lockfileWrite.lockfilePath,
  );
  if (inRepoPath === undefined) return [];
  try {
    const shared = await readUpstreamExtensions(lockfileWrite.lockfilePath);
    const local = await readUpstreamExtensions(inRepoPath);
    const pulledRoot = resolvePulledExtensionsRoot(repoDir);
    const names = [...new Set([...Object.keys(local), ...Object.keys(shared)])];

    const edited: string[] = [];
    const seen = new Set<string>();
    const queue = [target];
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      if (Object.hasOwn(shared, name) || !local[name]?.filesChecksum) continue;
      const status = await detectLocalEditsForExtension(
        repoDir,
        name,
        inRepoPath,
        pulledRoot,
        names,
      );
      if (status === "mismatch") edited.push(name);
      for (const dep of await readDependencies(pulledRoot, name) ?? []) {
        queue.push(dep);
      }
    }
    return edited;
  } catch {
    // a warning only: an unreadable lockfile must not block the pull
    return [];
  }
}
