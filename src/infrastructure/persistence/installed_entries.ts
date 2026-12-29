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

import {
  basename,
  isAbsolute,
  join,
  relative,
  resolve,
  SEPARATOR,
} from "@std/path";
import { getLogger } from "@logtape/logtape";
import {
  readUpstreamExtensions,
  type UpstreamExtensionEntry,
} from "./upstream_extensions.ts";
import {
  getManagedConfigBase,
  isBundleArtifactPath,
  isManagedConfigBaseResolved,
  managedConfigLockfilePath,
  pulledSkillDir,
  resolvePulledExtensionsRoot,
  SWAMP_DATA_DIR,
} from "./paths.ts";
import { LOCKFILE_NAME } from "./extension_lockfile_paths.ts";
import { readManifestIdentityAt } from "./local_manifest_reader.ts";
import { MANIFEST_FILENAMES } from "../../domain/extensions/manifest_cross_kind_discovery.ts";
import { isVersionConstraint } from "../../domain/extensions/extension_version_argument.ts";
import type { CheckoutInstallDirs } from "../../domain/extensions/own_copy_paths.ts";
import { hasOwnCopies, sharedLockfileInstallDirs } from "./own_copies.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { assertContainedPath } from "./safe_path.ts";
import {
  findClaimants,
  type PathClaimEntry,
} from "../../domain/extensions/extension_path_claims.ts";
import {
  type DatastoreEnvReader,
  isExtensionBackedDatastore,
} from "./managed_config_lockfile.ts";
import {
  type RepoMarkerData,
  RepoMarkerRepository,
} from "./repo_marker_repository.ts";

const logger = getLogger(["swamp", "extensions", "installed-entries"]);

/**
 * undefined when the repo is not a managedConfig repo on an extension-backed
 * datastore, or both paths name the same file; a transitional read input until
 * installs move to the managed lockfile
 */
export function transitionalLocalLockfilePath(
  repoDir: string,
  marker: RepoMarkerData | null,
  resolvedLockfilePath: string,
  readDatastoreEnv?: DatastoreEnvReader,
): string | undefined {
  if (!isExtensionBackedDatastore(marker, readDatastoreEnv)) return undefined;
  const localPath = managedConfigLockfilePath(repoDir);
  return resolve(localPath) === resolve(resolvedLockfilePath)
    ? undefined
    : localPath;
}

export interface InstalledEntries {
  entries: Record<string, UpstreamExtensionEntry>;
  localOnly: ReadonlySet<string>;
}

/**
 * merged by name with the resolved entry winning; a corrupt local file or
 * non-object local entry is skipped with a warning rather than failing the read
 */
export async function readInstalledEntries(
  resolvedLockfilePath: string,
  localLockfilePath?: string,
): Promise<InstalledEntries> {
  const resolvedEntries = await readUpstreamExtensions(resolvedLockfilePath);
  if (!localLockfilePath) {
    return { entries: resolvedEntries, localOnly: new Set() };
  }
  let localEntries: Record<string, UpstreamExtensionEntry> = {};
  try {
    localEntries = await readUpstreamExtensions(localLockfilePath);
  } catch (error) {
    logger.warn`Ignoring unreadable lockfile ${localLockfilePath}: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  const localOnly = new Set<string>();
  const entries = { ...resolvedEntries };
  for (const [name, entry] of Object.entries(localEntries)) {
    if (Object.hasOwn(entries, name)) continue;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    entries[name] = entry;
    localOnly.add(name);
  }
  return { entries, localOnly };
}

/**
 * names recorded only in the transitional lockfile, whose catalog rows
 * reconcile must not orphan
 */
export async function transitionalInstalledNames(
  repoDir: string,
  marker: RepoMarkerData | null,
  resolvedLockfilePath: string,
  readDatastoreEnv?: DatastoreEnvReader,
): Promise<string[]> {
  const localLockfilePath = transitionalLocalLockfilePath(
    repoDir,
    marker,
    resolvedLockfilePath,
    readDatastoreEnv,
  );
  if (!localLockfilePath) return [];
  const { localOnly } = await readInstalledEntries(
    resolvedLockfilePath,
    localLockfilePath,
  );
  return [...localOnly];
}

function isContained(path: string, boundary: string): boolean {
  try {
    assertContainedPath(path, boundary);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(path: string, directory = false): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return directory ? stat.isDirectory : true;
  } catch {
    return false;
  }
}

/**
 * mirrors the auto-resolver's missing inspection (it then reinstalls at the
 * recorded version); bundle output is regenerable and ignored; entries outside
 * the repo are never reported gone
 */
export async function isAbsentFromDisk(
  repoDir: string,
  name: string,
  entry: UpstreamExtensionEntry,
): Promise<boolean> {
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  if (!isContained(name, pulledRoot)) return false;
  if (await pathExists(join(pulledRoot, name), true)) return false;
  const files: unknown = entry.files;
  if (!Array.isArray(files)) return true;
  for (const file of files) {
    if (typeof file !== "string" || isBundleArtifactPath(file)) continue;
    if (!isContained(file, repoDir)) return false;
    if (await pathExists(join(repoDir, file))) return false;
  }
  return true;
}

const LOCKFILE_RETRY_DELAY_MS = 75;

const waitBeforeRetryDefault = () =>
  new Promise<void>((r) => setTimeout(r, LOCKFILE_RETRY_DELAY_MS));

export async function readInstalledEntriesWithRetry(
  resolvedLockfilePath: string,
  localLockfilePath?: string,
  waitBeforeRetry: () => Promise<void> = waitBeforeRetryDefault,
): Promise<InstalledEntries> {
  try {
    return await readInstalledEntries(resolvedLockfilePath, localLockfilePath);
  } catch (error) {
    // The managed lockfile is a datastore cache file that a sync pull can
    // rewrite non-atomically; one short retry rides that out.
    if (!(error instanceof SyntaxError)) throw error;
    await waitBeforeRetry();
    return await readInstalledEntries(resolvedLockfilePath, localLockfilePath);
  }
}

export const MISSING_FILES_SAMPLE_SIZE = 3;

export type MissingPulledExtensionState = "absent" | "truncated";

export interface MissingPulledExtension {
  name: string;
  state: MissingPulledExtensionState;
  /** repo-relative, forward slashes */
  expectedPath: string;
  missingFiles: string[];
  missingFileCount: number;
  autoResolved: boolean;
  /** reinstalled when one of its behavior types is next resolved; a workflow lookup never resolves one */
  installsOnNextUse: boolean;
}

function toForwardSlashes(path: string): string {
  return path.replaceAll("\\", "/");
}

async function isMissing(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return false;
  } catch (error) {
    return error instanceof Deno.errors.NotFound;
  }
}

/** reads the checkout's own install dirs at most once, on the first missing file */
function missingFilesLookup(
  repoDir: string,
): (files: readonly string[]) => Promise<string[]> {
  let own: Promise<CheckoutInstallDirs | undefined> | undefined;
  return async (files) => {
    const missing: string[] = [];
    for (const file of files) {
      if (isBundleArtifactPath(file) || !isContained(file, repoDir)) continue;
      if (await isMissing(join(repoDir, file))) {
        own ??= sharedLockfileInstallDirs(repoDir);
        if (await hasOwnCopies(repoDir, file, await own)) continue;
        missing.push(toForwardSlashes(file));
      }
    }
    return missing;
  };
}

// includes legacy layouts that older lockfile entries still record
function isPulledWorkflowFile(name: string, file: string): boolean {
  if (!/\.ya?ml$/.test(file) || MANIFEST_FILENAMES.has(basename(file))) {
    return false;
  }
  const path = toForwardSlashes(file);
  return [
    "extensions/",
    ...["pulled-extensions/", "config/pulled-extensions/"].flatMap((root) => [
      `${SWAMP_DATA_DIR}/${root}`,
      `${SWAMP_DATA_DIR}/${root}${name}/`,
    ]),
  ].some((dir) => path.startsWith(`${dir}workflows/`));
}

/**
 * repo-relative with forward slashes; containment as in
 * findMissingPulledExtensions. A file in the directory swamp loads counts as
 * present only if walked holds it: an install may have written it since.
 */
export async function findMissingPulledWorkflowFiles(
  repoDir: string,
  installed: InstalledEntries,
  walked: ReadonlySet<string>,
): Promise<string[]> {
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  const missingOf = missingFilesLookup(repoDir);
  const missing: string[] = [];
  for (const [name, entry] of Object.entries(installed.entries)) {
    if (!isContained(name, pulledRoot)) continue;
    const loadedDir = join(pulledRoot, name, "workflows") + SEPARATOR;
    for (const file of trackedFiles(entry)) {
      if (!isPulledWorkflowFile(name, file) || !isContained(file, repoDir)) {
        continue;
      }
      const path = join(repoDir, file);
      if (walked.has(path)) continue;
      if (path.startsWith(loadedDir) || (await missingOf([file])).length > 0) {
        missing.push(toForwardSlashes(file));
      }
    }
  }
  return missing;
}

/**
 * entries with a missing tracked source file, in lockfile order. Lockfiles are
 * repo-controlled: a name outside the pulled root is skipped and a path outside
 * the repo is never statted. Bundle output is regenerable and ignored.
 */
export async function findMissingPulledExtensions(
  repoDir: string,
  installed: InstalledEntries,
  localLockfilePath: string | undefined,
): Promise<MissingPulledExtension[]> {
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  const found: MissingPulledExtension[] = [];
  const missingOf = missingFilesLookup(repoDir);
  for (const [name, entry] of Object.entries(installed.entries)) {
    if (!isContained(name, pulledRoot)) continue;
    const missing = await missingOf(trackedFiles(entry));
    if (missing.length === 0) continue;
    const autoResolved = installed.localOnly.has(name);
    const absent = await isAbsentFromDisk(repoDir, name, entry);
    found.push({
      name,
      state: absent ? "absent" : "truncated",
      expectedPath: toForwardSlashes(
        relative(repoDir, join(pulledRoot, name)),
      ),
      missingFiles: missing.slice(0, MISSING_FILES_SAMPLE_SIZE),
      missingFileCount: missing.length,
      autoResolved,
      // a team checkout's shared lockfile lists every extension the team
      // pulled; one this checkout never installed awaits the auto-resolver
      installsOnNextUse: absent &&
        (autoResolved || localLockfilePath !== undefined),
    });
  }
  return found;
}

export interface StalePulledExtension {
  name: string;
  onDiskVersion: string;
  pinnedVersion: string;
  autoResolved: boolean;
}

/**
 * entries whose on-disk manifest version differs from the exact version the
 * lockfile pins, in lockfile order; the rule extension list applies to
 * onDiskVersion
 */
export function findStalePulledExtensions(
  repoDir: string,
  installed: InstalledEntries,
): StalePulledExtension[] {
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  const found: StalePulledExtension[] = [];
  for (const [name, entry] of Object.entries(installed.entries)) {
    const pinned: unknown = entry?.version;
    if (typeof pinned !== "string" || pinned === "") continue;
    if (isVersionConstraint(pinned)) continue;
    if (!isContained(name, pulledRoot)) continue;
    const onDisk = readManifestIdentityAt(
      join(pulledRoot, name, "manifest.yaml"),
    )?.version;
    if (onDisk === undefined || onDisk === pinned) continue;
    found.push({
      name,
      onDiskVersion: onDisk,
      pinnedVersion: pinned,
      autoResolved: installed.localOnly.has(name),
    });
  }
  return found;
}

function trackedFiles(entry: unknown): string[] {
  if (typeof entry !== "object" || entry === null) return [];
  const { files } = entry as { files?: unknown };
  return Array.isArray(files)
    ? files.filter((file): file is string => typeof file === "string")
    : [];
}

/**
 * a skill dir another installed entry also claims is shared, so only this
 * extension's files in it are listed; bundle output, paths outside the repo and
 * names leading outside the pulled root are left out
 */
export function pathsToRemoveForReinstall(
  repoDir: string,
  name: string,
  installed: Readonly<Record<string, unknown>>,
): string[] {
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  if (!isContained(name, pulledRoot)) return [];
  const extensionDir = join(pulledRoot, name);
  const paths = [relative(repoDir, extensionDir)];
  const claims: Record<string, PathClaimEntry> = {};
  for (const [other, entry] of Object.entries(installed)) {
    claims[other] = { files: trackedFiles(entry) };
  }
  for (const file of claims[name]?.files ?? []) {
    if (isBundleArtifactPath(file) || !isContained(file, repoDir)) continue;
    const absolute = join(repoDir, file);
    const inside = relative(extensionDir, absolute);
    if (
      inside !== ".." && !inside.startsWith(`..${SEPARATOR}`) &&
      !isAbsolute(inside)
    ) {
      continue;
    }
    const skillDir = pulledSkillDir(file);
    const ownsSkillDir = skillDir !== undefined &&
      findClaimants(skillDir, name, claims).length === 0;
    const path = relative(
      repoDir,
      ownsSkillDir ? join(repoDir, skillDir) : absolute,
    );
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

export interface OtherLockfileNames {
  names: string[];
  /** the other lockfile exists but could not be read */
  unreadable: boolean;
}

const NO_OTHER_NAMES: OtherLockfileNames = { names: [], unreadable: false };

/** an install into either of the checkout's two lockfiles must not drop the other's nested roots */
export async function otherLockfileNames(
  repoDir: string,
  lockfilePath: string,
  options: {
    readDatastoreEnv?: DatastoreEnvReader;
    waitBeforeRetry?: () => Promise<void>;
  } = {},
): Promise<OtherLockfileNames> {
  let marker: RepoMarkerData | null;
  try {
    marker = await new RepoMarkerRepository().read(RepoPath.create(repoDir));
  } catch {
    return NO_OTHER_NAMES;
  }
  if (
    !isExtensionBackedDatastore(marker, options.readDatastoreEnv) ||
    !isManagedConfigBaseResolved(repoDir)
  ) {
    return NO_OTHER_NAMES;
  }
  const base = getManagedConfigBase(repoDir);
  if (base === undefined) return NO_OTHER_NAMES;
  const team = join(base, LOCKFILE_NAME);
  const local = transitionalLocalLockfilePath(
    repoDir,
    marker,
    team,
    options.readDatastoreEnv,
  );
  if (local === undefined) return NO_OTHER_NAMES;
  const target = resolve(lockfilePath);
  const other = target === resolve(team)
    ? local
    : target === resolve(local)
    ? team
    : undefined;
  if (other === undefined) return NO_OTHER_NAMES;
  const read = () => readUpstreamExtensions(other);
  try {
    return { names: Object.keys(await read()), unreadable: false };
  } catch (error) {
    if (error instanceof SyntaxError) {
      // the team lockfile is a datastore cache file a sync pull rewrites
      // non-atomically; one short retry rides that out
      await (options.waitBeforeRetry ?? waitBeforeRetryDefault)();
      try {
        return { names: Object.keys(await read()), unreadable: false };
      } catch {
        // reported as unreadable below
      }
    }
    logger.warn`Could not read ${other} to keep the extensions it records`;
    return { names: [], unreadable: true };
  }
}
