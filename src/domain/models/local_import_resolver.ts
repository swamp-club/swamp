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
import { importedSpecifiersAt } from "@swamp-club/extension-scoring/source";

export interface ImportResolverResult {
  resolvedFiles: string[];
  skippedImports: string[];
}

const IMPORT_PATTERN =
  /(?:import|export)\s+[\s\S]*?from\s+["'](\.\.?\/[^"']+)["']/dg;

// Keyed by extension and content, which fix the parse, so an entry never goes
// stale; the budget bounds the source held, as the warm scan resolves per entry.
const MAX_MEMO_CHARS = 16 * 1024 * 1024;
const importStartsMemo = new Map<string, ReadonlySet<number> | null>();
let memoChars = 0;

/**
 * offsets of the opening quote of every specifier in import position, or null
 * when the module does not parse
 */
function importStartsOf(
  content: string,
  path: string,
): ReadonlySet<number> | null {
  const key = `${extname(path).toLowerCase()}\0${content}`;
  const memoized = importStartsMemo.get(key);
  if (memoized !== undefined) return memoized;
  const sites = importedSpecifiersAt(content, { path });
  const starts = sites ? new Set(sites.map((s) => s.start)) : null;
  if (key.length <= MAX_MEMO_CHARS) {
    while (memoChars + key.length > MAX_MEMO_CHARS) {
      const oldest = importStartsMemo.keys().next().value!;
      importStartsMemo.delete(oldest);
      memoChars -= oldest.length;
    }
    importStartsMemo.set(key, starts);
    memoChars += key.length;
  }
  return starts;
}

/**
 * relative specifiers `content` imports with `import ... from` or
 * `export ... from`; text in a string, template or comment is not an import,
 * unless the module does not parse and only the text can be read
 */
function relativeImportsIn(content: string, path: string): string[] {
  const matches = [...content.matchAll(IMPORT_PATTERN)];
  if (matches.length === 0) return [];
  const starts = importStartsOf(content, path);
  const imports: string[] = [];
  for (const match of matches) {
    const quote = match.indices![1]![0] - 1;
    if (starts && !starts.has(quote)) continue;
    imports.push(match[1]);
  }
  return imports;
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
