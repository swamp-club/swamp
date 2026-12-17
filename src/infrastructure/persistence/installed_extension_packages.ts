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

import { extname, isAbsolute, join, relative } from "@std/path";
import {
  appDependencySpecifiers,
  BUN_LOCKFILE,
  DEPENDENCY_AUDIT_RECORD_FILENAME,
  MAX_DEPENDENCY_AUDIT_RECORD_BYTES,
  OTHER_APP_LOCKFILES,
  parseDependencyAuditRecordV2,
} from "@swamp-club/extension-scoring/dependency-audit";
import { extractSpecifiersFromSource } from "../../domain/extensions/extension_dependency_extractor.ts";
import {
  buildInventory,
  type BundleRead,
  type DirectImport,
  type ExtensionPackage,
  type ExtensionPackageInventory,
  type InventoryApp,
} from "../../domain/extensions/extension_packages.ts";
import type { ExtensionKind } from "../../domain/repo/swamp_sources.ts";
import {
  bundleNamespace,
  EXTENSION_BUNDLE_KINDS,
  extensionInstallRoots,
  resolvePulledExtensionsRoot,
  swampPath,
} from "./paths.ts";

export const MAX_INVENTORY_BUNDLE_BYTES = 64 * 1024 * 1024;
export const MAX_INVENTORY_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_INVENTORY_FILES = 10_000;

const SOURCE_EXTENSIONS = new Set([
  ".cts",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".jsx",
  ".mjs",
]);

function isTestSource(path: string): boolean {
  return /[._]test\.[cm]?[jt]sx?$/.test(path);
}

type CappedRead =
  | { readonly state: "read"; readonly text: string }
  | { readonly state: "absent" }
  | { readonly state: "unreadable" };

/** a regular file at most maxBytes long, never through a symlink */
async function readCapped(path: string, maxBytes: number): Promise<CappedRead> {
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { state: "absent" };
    return { state: "unreadable" };
  }
  if (!info.isFile || info.size > maxBytes) return { state: "unreadable" };
  try {
    return { state: "read", text: await Deno.readTextFile(path) };
  } catch {
    return { state: "unreadable" };
  }
}

/** regular files under dir, symlinked entries skipped and never followed */
async function filesUnder(
  dir: string,
  accept: (path: string) => boolean,
): Promise<string[]> {
  const out: string[] = [];
  try {
    if (!(await Deno.lstat(dir)).isDirectory) return out;
  } catch {
    return out;
  }
  const pending = [dir];
  while (pending.length > 0 && out.length < MAX_INVENTORY_FILES) {
    const current = pending.pop()!;
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(current));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymlink) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory) pending.push(path);
      else if (entry.isFile && accept(path)) out.push(path);
    }
  }
  return out.sort();
}

async function readBundles(bundleDir: string): Promise<BundleRead[]> {
  const files = await filesUnder(bundleDir, (p) => extname(p) === ".js");
  const out: BundleRead[] = [];
  for (const file of files) {
    const read = await readCapped(file, MAX_INVENTORY_BUNDLE_BYTES);
    out.push(
      read.state === "read"
        ? { state: "read", text: read.text }
        : { state: "unreadable" },
    );
  }
  return out;
}

/** the imports a source directory names; hasCode is false when it holds no code */
async function readDirectImports(
  dir: string,
  base: string,
): Promise<{ imports: DirectImport[]; hasCode: boolean }> {
  const imports: DirectImport[] = [];
  const files = await filesUnder(
    dir,
    (p) => SOURCE_EXTENSIONS.has(extname(p)) && !isTestSource(p),
  );
  for (const file of files) {
    const read = await readCapped(file, MAX_INVENTORY_SOURCE_BYTES);
    if (read.state !== "read") continue;
    try {
      for (
        const s of extractSpecifiersFromSource(read.text, relative(base, file))
      ) {
        imports.push({
          registry: s.registry,
          name: s.name,
          version: s.version,
        });
      }
    } catch {
      // a module that does not parse names no imports
    }
  }
  return { imports, hasCode: files.length > 0 };
}

async function readApps(appsDir: string): Promise<InventoryApp[]> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(appsDir));
  } catch {
    return [];
  }
  const apps: InventoryApp[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory || entry.isSymlink) continue;
    const appDir = join(appsDir, entry.name);
    const packageJsonPath = join(appDir, "package.json");
    const bunLockPath = join(appDir, BUN_LOCKFILE);
    const packageJson = await readCapped(
      packageJsonPath,
      MAX_INVENTORY_SOURCE_BYTES,
    );
    const bunLock = await readCapped(bunLockPath, MAX_INVENTORY_SOURCE_BYTES);
    if (packageJson.state === "unreadable" || bunLock.state === "unreadable") {
      apps.push({
        name: entry.name,
        packages: [],
        problems: [
          "package.json or bun.lock is a link, unreadable or too large",
        ],
      });
      continue;
    }
    const otherLockfiles: string[] = [];
    for (const f of OTHER_APP_LOCKFILES) {
      if ((await readCapped(join(appDir, f), 0)).state !== "absent") {
        otherLockfiles.push(f);
      }
    }
    // the text parsed is the text checked above
    const deps = appDependencySpecifiers(
      {
        packageJson: packageJson.state === "read" ? packageJson.text : null,
        bunLock: bunLock.state === "read" ? bunLock.text : null,
        otherLockfiles,
      },
      entry.name,
      packageJsonPath,
      bunLockPath,
    );
    const packages: ExtensionPackage[] = [];
    for (const s of deps.shipped) {
      if (s.version !== null) {
        packages.push({
          registry: s.registry,
          name: s.name,
          version: s.version,
        });
      }
    }
    apps.push({ name: entry.name, packages, problems: deps.problems });
  }
  return apps;
}

async function readRecord(extensionRoot: string) {
  const read = await readCapped(
    join(extensionRoot, DEPENDENCY_AUDIT_RECORD_FILENAME),
    MAX_DEPENDENCY_AUDIT_RECORD_BYTES,
  );
  return read.state === "read" ? parseDependencyAuditRecordV2(read.text) : null;
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await Deno.lstat(path)).isFile;
  } catch {
    return false;
  }
}

/** bundles are read whether or not sources remain; code with no bundle is missing one */
async function collectKind(
  found: { imports: DirectImport[]; hasCode: boolean },
  bundleDir: string,
  directImports: DirectImport[],
  bundles: BundleRead[],
): Promise<void> {
  for (const imp of found.imports) directImports.push(imp);
  const read = await readBundles(bundleDir);
  if (found.hasCode && read.length === 0) bundles.push({ state: "missing" });
  for (const b of read) bundles.push(b);
}

/** an installed extension's packages, read from disk only; null when the name leaves the install root */
export async function readInstalledExtensionInventory(
  repoDir: string,
  name: string,
): Promise<ExtensionPackageInventory | null> {
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  const { extensionRoot, bundleRoots } = extensionInstallRoots(repoDir, name);
  const rel = relative(pulledRoot, extensionRoot);
  // the name comes from a repo-controlled lockfile
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  const bundles: BundleRead[] = [];
  const directImports: DirectImport[] = [];
  for (const root of bundleRoots) {
    const found = await readDirectImports(
      join(extensionRoot, root.sourceKind),
      extensionRoot,
    );
    await collectKind(found, root.live, directImports, bundles);
  }
  return buildInventory({
    installed: await isRegularFile(join(extensionRoot, "manifest.yaml")),
    bundles,
    directImports,
    record: await readRecord(extensionRoot),
    apps: await readApps(join(extensionRoot, "apps")),
  });
}

/** the repository's own extension code, from the directories the loader loads it from */
export async function readLocalExtensionInventory(
  repoDir: string,
  dirsByKind: ReadonlyMap<ExtensionKind, readonly string[]>,
): Promise<ExtensionPackageInventory> {
  const bundles: BundleRead[] = [];
  const directImports: DirectImport[] = [];
  for (const { sourceKind, bundleKind } of EXTENSION_BUNDLE_KINDS) {
    for (const dir of dirsByKind.get(sourceKind) ?? []) {
      const found = await readDirectImports(dir, repoDir);
      const bundleDir = swampPath(
        repoDir,
        bundleKind,
        bundleNamespace(dir, repoDir),
      );
      await collectKind(found, bundleDir, directImports, bundles);
    }
  }
  return buildInventory({
    installed: true,
    bundles,
    directImports,
    record: null,
    apps: [],
  });
}
