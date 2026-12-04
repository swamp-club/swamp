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

import { constants as fsConstants, promises as fsPromises } from "node:fs";
import { join, resolve } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { parseDocument, visit } from "yaml";
import {
  type BehaviorSummary,
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceBehaviors,
  WorkspaceBehaviorSource,
  WorkspaceScanLimit,
  WorkspaceSkipReason,
} from "../../domain/models/workspace_behavior_source.ts";
import {
  type DefinitionFileParse,
  parseDefinitionText,
} from "./definition_file_parse.ts";
import { hasIoErrorCode, hasProcessWideIoErrorCode } from "./io_errors.ts";
import { swampMarkerPath } from "./paths.ts";
import { assertSafePath, PathTraversalError } from "./safe_path.ts";
import { sortDirEntriesByName } from "./sorted_dir_entries.ts";

export interface DefinitionScanLimits {
  /** folders below models/; models/a is depth 1 */
  readonly maxDepth: number;
  readonly maxFiles: number;
  /** directory entries of any kind, so folders of non-YAML files are bounded too */
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  /** definition bytes read in one workspace, bounding what summaries hold */
  readonly maxTotalBytes: number;
}

// chosen from measurements; see Limits in cross-workspace-behavior-search.md
export const DEFAULT_DEFINITION_SCAN_LIMITS: DefinitionScanLimits = {
  maxDepth: 64,
  maxFiles: 10_000,
  maxEntries: 50_000,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
};

export interface DefinitionFileListing {
  readonly path: string;
  /** folders between models/ and the file */
  readonly pathSegments: readonly string[];
}

export type DefinitionListing =
  | {
    readonly kind: "listed";
    readonly files: readonly DefinitionFileListing[];
  }
  | { readonly kind: "too_large"; readonly limit: WorkspaceScanLimit };

/**
 * walks .yaml files and links named .yaml in sorted depth-first order, never
 * into a linked folder, and stops at the first limit crossed; fs errors other
 * than a vanished folder are raised
 */
export async function listDefinitionFiles(
  modelsDir: string,
  limits: DefinitionScanLimits,
): Promise<DefinitionListing> {
  const files: DefinitionFileListing[] = [];
  let entriesSeen = 0;

  const walk = async (
    dir: string,
    pathSegments: readonly string[],
  ): Promise<WorkspaceScanLimit | undefined> => {
    const entries: Deno.DirEntry[] = [];
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (++entriesSeen > limits.maxEntries) {
          return { name: "entries", value: limits.maxEntries };
        }
        entries.push(entry);
      }
    } catch (error) {
      // a folder removed mid-walk reads as empty, as collectAllDefinitions does
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
    for (const entry of sortDirEntriesByName(entries)) {
      const path = join(dir, entry.name);
      if ((entry.isFile || entry.isSymlink) && entry.name.endsWith(".yaml")) {
        if (files.length >= limits.maxFiles) {
          return { name: "files", value: limits.maxFiles };
        }
        files.push({ path, pathSegments });
      } else if (entry.isDirectory) {
        if (pathSegments.length + 1 > limits.maxDepth) {
          return { name: "depth", value: limits.maxDepth };
        }
        const crossed = await walk(path, [...pathSegments, entry.name]);
        if (crossed) return crossed;
      }
    }
    return undefined;
  };

  const crossed = await walk(modelsDir, []);
  return crossed ? { kind: "too_large", limit: crossed } : {
    kind: "listed",
    files,
  };
}

// a FIFO opens at once and is refused by the fstat; a link as the last
// component fails with ELOOP
const SCAN_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK |
  fsConstants.O_NOFOLLOW | fsConstants.O_NOCTTY;

/** undefined when the file grew past size since it was checked */
async function readExactly(
  size: number,
  read: (into: Uint8Array) => Promise<number>,
): Promise<Uint8Array | undefined> {
  const buffer = new Uint8Array(size + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const count = await read(buffer.subarray(filled));
    if (count === 0) break;
    filled += count;
  }
  return filled > size ? undefined : buffer.subarray(0, filled);
}

/** undefined for a file the scan counts as broken; an I/O error is raised */
async function readBoundedText(
  path: string,
  boundary: string,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  try {
    if (Deno.build.os === "windows") {
      return await readBoundedTextWithoutOpenFlags(path, boundary, maxBytes);
    }
    // resolved once so an in-repo link is read; a folder above the file
    // swapped for a link after this is still followed by the open
    const real = await Deno.realPath(path);
    await assertSafePath(real, boundary);
    const handle = await fsPromises.open(real, SCAN_OPEN_FLAGS);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > maxBytes) return undefined;
      return await readExactly(
        opened.size,
        async (into) =>
          (await handle.read(into, 0, into.length, null)).bytesRead,
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (hasIoErrorCode(error)) throw error;
    return undefined;
  }
}

/** Windows has no FIFOs, and its fs.constants has no O_NOFOLLOW */
async function readBoundedTextWithoutOpenFlags(
  path: string,
  boundary: string,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  await assertSafePath(path, boundary);
  const info = await Deno.stat(path);
  if (!info.isFile || info.size > maxBytes) return undefined;
  using file = await Deno.open(path, { read: true });
  const opened = await file.stat();
  if (!opened.isFile || opened.size > maxBytes) return undefined;
  return await readExactly(
    opened.size,
    async (into) => (await file.read(into)) ?? 0,
  );
}

/**
 * a file that cannot be read as a regular file within the size limit, holds a
 * YAML alias, or fails to parse is broken; an I/O error is raised
 */
export async function readListedDefinition(
  file: DefinitionFileListing,
  boundary: string,
  maxBytes: number,
): Promise<{ parse: DefinitionFileParse; bytes: number }> {
  const bytes = await readBoundedText(file.path, boundary, maxBytes);
  if (bytes === undefined) {
    return {
      parse: {
        kind: "broken",
        error: new Error("not a regular file within the size limit"),
      },
      bytes: 0,
    };
  }
  const text = new TextDecoder().decode(bytes);
  if (holdsYamlAlias(text)) {
    return {
      parse: {
        kind: "broken",
        error: new Error(
          "holds a YAML alias, or YAML the alias check cannot read",
        ),
      },
      bytes: bytes.length,
    };
  }
  return {
    parse: parseDefinitionText(text, file.pathSegments),
    bytes: bytes.length,
  };
}

/**
 * zod revalidates each shared object an alias makes, so aliases nested under
 * a recursive schema such as inputs cost exponential time in a small file;
 * a document this check cannot read fails closed
 */
function holdsYamlAlias(text: string): boolean {
  try {
    // duplicate keys are refused by the definition parse; the yaml package's own
    // check is quadratic in the keys of one mapping
    const document = parseDocument(text, { uniqueKeys: false });
    if (document.errors.length > 0) return true;
    let found = false;
    visit(document, {
      Alias() {
        found = true;
        return visit.BREAK;
      },
    });
    return found;
  } catch {
    return true;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readMarker(
  realFolder: string,
  maxBytes: number,
): Promise<"repo" | "not_a_repo" | "managed_config"> {
  const bytes = await readBoundedText(
    swampMarkerPath(realFolder),
    realFolder,
    maxBytes,
  );
  if (bytes === undefined) return "not_a_repo";
  let marker: unknown;
  try {
    marker = parseYaml(new TextDecoder().decode(bytes));
  } catch {
    return "not_a_repo";
  }
  if (!isRecord(marker)) return "not_a_repo";
  const datastore = marker.datastore;
  if (!isRecord(datastore)) return "repo";
  // the strict check resolveManagedConfigPaths uses to choose the definitions
  // folder; resolveManagedConfig's looser reading only gates vault expressions
  return datastore.managedConfig === true ? "managed_config" : "repo";
}

/**
 * reads another workspace's YAML and nothing else: no extension, expression or
 * datastore resolver is ever run for it. Keeps no state between calls.
 */
export class DefinitionScanSource implements WorkspaceBehaviorSource {
  readonly #limits: DefinitionScanLimits;

  constructor(limits: DefinitionScanLimits = DEFAULT_DEFINITION_SCAN_LIMITS) {
    this.#limits = limits;
  }

  async summaries(workspace: BehaviorWorkspace): Promise<WorkspaceBehaviors> {
    const skip = (
      reason: WorkspaceSkipReason,
      limit?: WorkspaceScanLimit,
    ): WorkspaceBehaviors => ({
      kind: "skipped",
      workspace,
      reason,
      ...(limit !== undefined ? { limit } : {}),
    });

    let realFolder: string;
    try {
      realFolder = await Deno.realPath(resolve(workspace.folder));
      if (!(await Deno.stat(realFolder)).isDirectory) return skip("not_a_repo");
    } catch (error) {
      // a file where a parent folder should be also means the folder is gone
      return skip(
        error instanceof Deno.errors.NotFound ||
          error instanceof Deno.errors.NotADirectory
          ? "missing"
          : "unreadable",
      );
    }

    try {
      const marker = await readMarker(realFolder, this.#limits.maxFileBytes);
      if (marker !== "repo") return skip(marker);

      const modelsDir = join(realFolder, "models");
      try {
        await assertSafePath(modelsDir, realFolder);
      } catch (error) {
        if (error instanceof PathTraversalError) return skip("unreadable");
        throw error;
      }
      const listing = await listDefinitionFiles(modelsDir, this.#limits);
      if (listing.kind === "too_large") return skip("too_large", listing.limit);

      const scanned: BehaviorWorkspace = {
        name: workspace.name,
        folder: realFolder,
      };
      const summaries: BehaviorSummary[] = [];
      let brokenFiles = 0;
      let bytesRead = 0;
      for (const file of listing.files) {
        let read: Awaited<ReturnType<typeof readListedDefinition>>;
        try {
          read = await readListedDefinition(
            file,
            realFolder,
            this.#limits.maxFileBytes,
          );
        } catch (error) {
          // one file's I/O error hides only that file; running out of
          // descriptors would read every later file as broken, so it skips
          if (!hasIoErrorCode(error) || hasProcessWideIoErrorCode(error)) {
            throw error;
          }
          brokenFiles++;
          continue;
        }
        const { parse: parsed, bytes } = read;
        bytesRead += bytes;
        if (bytesRead > this.#limits.maxTotalBytes) {
          return skip("too_large", {
            name: "bytes",
            value: this.#limits.maxTotalBytes,
          });
        }
        if (parsed.kind === "broken") {
          brokenFiles++;
          continue;
        }
        if (parsed.kind === "empty") continue;
        const { definition, type } = parsed;
        summaries.push(createBehaviorSummary({
          workspace: scanned,
          id: definition.id,
          name: definition.name,
          type: type.normalized,
          ...(definition.typeVersion !== undefined
            ? { typeVersion: definition.typeVersion }
            : {}),
          ...(definition.description !== undefined
            ? { description: definition.description }
            : {}),
          tags: definition.tags,
          methodOverrides: Object.keys(definition.methodData),
        }));
      }
      return { kind: "scanned", workspace: scanned, summaries, brokenFiles };
    } catch {
      // the port never fails its caller, so an error left here reads as unreadable
      return skip("unreadable");
    }
  }
}
