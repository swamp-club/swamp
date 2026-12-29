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

import { dirname, extname, normalize, resolve } from "@std/path";
import { isSameOrUnder } from "../extensions/dependency_resolution/ancestor_config.ts";
import {
  type ImportedSpecifierAt,
  importedSpecifiersAt,
} from "@swamp-club/extension-scoring/source";

export interface ImportResolverResult {
  resolvedFiles: string[];
  skippedImports: string[];
}

const IMPORT_PATTERN =
  /(?:import|export)\s+[\s\S]*?from\s+["'](\.\.?\/[^"']+)["']/g;
// A relative specifier is written starting with `.` or an escape of it, so a
// module this does not match has no relative `from` import to follow.
const MIGHT_IMPORT = /\bfrom\s*["'][.\\]/;

// The budget bounds the source held across the warm scan's per-entry resolves.
const MAX_MEMO_CHARS = 16 * 1024 * 1024;
const importSitesMemo = new Map<
  string,
  readonly ImportedSpecifierAt[] | null
>();
let memoChars = 0;

function importSitesOf(
  content: string,
  path: string,
): readonly ImportedSpecifierAt[] | null {
  const key = `${extname(path).toLowerCase()}\0${content}`;
  const memoized = importSitesMemo.get(key);
  if (memoized !== undefined) {
    // Re-inserting a hit keeps eviction least recently used.
    importSitesMemo.delete(key);
    importSitesMemo.set(key, memoized);
    return memoized;
  }
  const sites = importedSpecifiersAt(content, { path });
  if (key.length <= MAX_MEMO_CHARS) {
    while (memoChars + key.length > MAX_MEMO_CHARS) {
      const oldest = importSitesMemo.keys().next().value!;
      importSitesMemo.delete(oldest);
      memoChars -= oldest.length;
    }
    importSitesMemo.set(key, sites);
    memoChars += key.length;
  }
  return sites;
}

function isRelative(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

// Requiring `from` before the quote leaves side-effect imports, `import()` and
// `typeof import()` unfollowed.
function followsFrom(content: string, quote: number): boolean {
  let i = quote;
  while (i > 0 && /\s/.test(content[i - 1])) i--;
  return content.slice(i - 4, i) === "from" &&
    !/[\w$]/.test(content[i - 5] ?? "");
}

// Only a module that does not parse is read as text, where a string, template
// or comment can pass for an import.
function relativeImportsIn(content: string, path: string): string[] {
  if (!MIGHT_IMPORT.test(content)) return [];
  const sites = importSitesOf(content, path);
  if (sites === null) {
    return [...content.matchAll(IMPORT_PATTERN)].map((m) => m[1]);
  }
  return sites.filter((s) =>
    isRelative(s.specifier) && followsFrom(content, s.start)
  ).map((s) => s.specifier);
}

export async function resolveLocalImports(
  entryPoints: string[],
  boundaryDir: string,
): Promise<ImportResolverResult> {
  const normalizedBoundaryDir = normalize(boundaryDir);
  const visited = new Set<string>();
  const skippedImports = new Set<string>();

  async function visit(filePath: string): Promise<void> {
    const normalized = normalize(filePath);
    if (visited.has(normalized)) return;
    visited.add(normalized);

    if (!isSameOrUnder(normalized, normalizedBoundaryDir)) return;

    let content: string;
    try {
      content = await Deno.readTextFile(normalized);
    } catch {
      return;
    }

    for (const importPath of relativeImportsIn(content, normalized)) {
      const resolved = resolveImportPath(normalized, importPath);

      if (!isSameOrUnder(resolved, normalizedBoundaryDir)) {
        skippedImports.add(importPath);
        continue;
      }

      await visit(resolved);
    }
  }

  for (const entry of entryPoints) {
    await visit(entry);
  }

  return {
    resolvedFiles: [...visited].sort(),
    skippedImports: [...skippedImports].sort(),
  };
}

function resolveImportPath(fromFile: string, importPath: string): string {
  const dir = dirname(fromFile);
  let resolved = resolve(dir, importPath);
  if (!extname(resolved)) {
    resolved = resolved + ".ts";
  }
  return normalize(resolved);
}
