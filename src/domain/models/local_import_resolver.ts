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
// Admits every module that could hold a relative `from` import, so the parse is
// skipped only where nothing could be followed.
const MIGHT_IMPORT = /(?:import|export)\b[\s\S]*?\bfrom\s*["']\.\.?\//;

// Keyed by extension and content, which fix the parse, so an entry never goes
// stale; the budget bounds the source held, as the warm scan resolves per entry.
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
  if (memoized !== undefined) return memoized;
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

// The `from` keyword before the quote keeps the forms the text scan follows:
// a side-effect import, `import()` and `typeof import()` stay unfollowed.
function followsFrom(content: string, quote: number): boolean {
  let i = quote;
  while (i > 0 && /\s/.test(content[i - 1])) i--;
  return content.slice(i - 4, i) === "from" &&
    !/[\w$]/.test(content[i - 5] ?? "");
}

/**
 * relative specifiers `content` imports with `import ... from` or
 * `export ... from`, read from its syntax tree; only a module that does not
 * parse is read as text, where a string, template or comment can pass for one
 */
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

    if (!normalized.startsWith(normalizedBoundaryDir)) return;

    let content: string;
    try {
      content = await Deno.readTextFile(normalized);
    } catch {
      return;
    }

    for (const importPath of relativeImportsIn(content, normalized)) {
      const resolved = resolveImportPath(normalized, importPath);

      if (!resolved.startsWith(normalizedBoundaryDir)) {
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
