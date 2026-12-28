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

/**
 * What the scorer reads from an extension archive. Pure: the caller lists
 * directories and reads files; these decide which names count and in which
 * order.
 *
 * @module
 */

import { basename, dirname } from "@std/path/posix";

/** README names the scorer accepts, in lookup order. */
export const README_FILENAMES: readonly string[] = [
  "README.md",
  "README.MD",
  "readme.md",
  "Readme.md",
];

/** LICENSE names the scorer accepts, in lookup order. */
export const LICENSE_FILENAMES: readonly string[] = [
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt",
  "LICENSE.MD",
  "LICENSE.TXT",
  "License",
  "License.md",
  "License.txt",
  "license",
  "license.md",
  "license.txt",
  "COPYING",
  "COPYING.md",
  "COPYING.txt",
];

/**
 * Directories, relative to the manifest root, searched for the README and
 * LICENSE in order: the root, then `files/`, where `additionalFiles:` land.
 */
export const DOC_FILE_DIRS: readonly string[] = ["", "files"];

/**
 * The accepted names present in one directory, in lookup order. Matching is
 * exact against the directory listing, so a case-insensitive filesystem
 * finds the same file the registry's Linux scorer does.
 */
export function presentInOrder(
  accepted: readonly string[],
  listing: Iterable<string>,
): string[] {
  const names = new Set(listing);
  return accepted.filter((name) => names.has(name));
}

/** One directory to list, relative to the manifest root, and the names that count in it, in lookup order. */
export interface DocFileLookup {
  dir: string;
  names: readonly string[];
}

/**
 * Where the README or LICENSE is looked up, in order: every accepted name in
 * each of {@link DOC_FILE_DIRS}, then each `additionalFiles:` entry whose file
 * name is accepted, in the folder under `files/` push archives it to. Match
 * each `names` against the listing of `dir` with {@link presentInOrder}.
 */
export function docFileLookup(
  manifest: Readonly<Record<string, unknown>>,
  accepted: readonly string[],
): DocFileLookup[] {
  const lookup: DocFileLookup[] = DOC_FILE_DIRS.map((dir) => ({
    dir,
    names: accepted,
  }));
  const entries = manifest.additionalFiles;
  if (!Array.isArray(entries)) return lookup;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    // push on Windows archives a backslash in an entry as a folder separator
    const path = normalizePosix(entry.replaceAll("\\", "/"));
    if (path === null) continue;
    const parent = dirname(path);
    // a bare entry lands in files/ itself, which the lookup already lists
    if (parent === ".") continue;
    const name = basename(path);
    if (!accepted.includes(name)) continue;
    const dir = `files/${parent}`;
    const key = `${dir}/${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lookup.push({ dir, names: [name] });
  }
  return lookup;
}

/** Manifest fields whose entries the documentation measure reads. */
export const ENTRYPOINT_FIELDS = [
  "models",
  "drivers",
  "vaults",
  "datastores",
  "reports",
  "webhooks",
  "auditSinks",
  "eventSources",
] as const;

/** A manifest entrypoint that resolves outside the manifest root. */
export class EntrypointEscapesRootError extends Error {
  /** The manifest entry as written. */
  readonly entry: string;
  constructor(entry: string) {
    super(`Entrypoint escapes extraction root: ${entry}`);
    this.name = "EntrypointEscapesRootError";
    this.entry = entry;
  }
}

/**
 * The manifest's entrypoints as paths relative to the manifest root, with
 * forward slashes: each entry prefixed with its field's directory, as push
 * archives it (`models: [models/foo.ts]` is at `models/models/foo.ts`).
 *
 * @throws EntrypointEscapesRootError when an entry climbs out of the root
 */
export function entrypointPaths(
  manifest: Readonly<Record<string, unknown>>,
): string[] {
  const paths: string[] = [];
  for (const field of ENTRYPOINT_FIELDS) {
    const list = manifest[field];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry !== "string") continue;
      const normalized = normalizePosix(
        `${field}/${entry.replace(/^\.\//, "")}`,
      );
      if (normalized === null) throw new EntrypointEscapesRootError(entry);
      paths.push(normalized);
    }
  }
  return paths;
}

/** Resolves `.` and `..` segments; null when the path climbs above its start or is absolute. */
function normalizePosix(path: string): string | null {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.join("/");
}

/** Directory names never searched for the manifest. */
export const MANIFEST_SEARCH_SKIP: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "_fresh",
]);

/** How deep below the extraction root the manifest may sit. */
export const MAX_MANIFEST_DEPTH = 2;

/** The directory reads {@link findManifestRoot} needs. */
export interface ManifestSearchFs {
  /** Whether `<dir>/manifest.yaml` exists; `dir` is relative to the extraction root ("" for the root). */
  hasManifest(dir: string): Promise<boolean>;
  /** The names of the subdirectories of `dir`. */
  subdirectories(dir: string): Promise<string[]>;
}

/**
 * The directory holding `manifest.yaml`, relative to the extraction root
 * ("" for the root itself), or null when there is none within
 * {@link MAX_MANIFEST_DEPTH} levels. Shallower wins; at one depth, the
 * first in name order.
 */
export async function findManifestRoot(
  fs: ManifestSearchFs,
): Promise<string | null> {
  let level = [""];
  for (let depth = 0; depth <= MAX_MANIFEST_DEPTH; depth++) {
    for (const dir of level) {
      if (await fs.hasManifest(dir)) return dir;
    }
    if (depth === MAX_MANIFEST_DEPTH) break;
    const next: string[] = [];
    for (const dir of level) {
      const names = (await fs.subdirectories(dir))
        .filter((name) => !MANIFEST_SEARCH_SKIP.has(name))
        .sort();
      for (const name of names) next.push(dir === "" ? name : `${dir}/${name}`);
    }
    level = next;
  }
  return null;
}
