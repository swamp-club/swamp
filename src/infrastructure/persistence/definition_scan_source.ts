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
  constants as fsConstants,
  promises as fsPromises,
  type Stats,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import {
  isAlias,
  isMap,
  isPair,
  isSeq,
  type Node,
  parseDocument,
  visit,
} from "yaml";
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
import {
  type WorkflowSummary,
  workflowSummaryOf,
} from "../../domain/workflows/workflow_summary.ts";
import type {
  UnsearchedWorkflowFolder,
  WorkspaceWorkflows,
} from "../../domain/workflows/workspace_workflow_source.ts";
import { MANIFEST_FILENAMES } from "../../domain/extensions/manifest_cross_kind_discovery.ts";
import {
  isPrimaryWorkflowFileName,
  parseWorkflowText,
  type WorkflowFileParse,
} from "./workflow_file_parse.ts";
import {
  DEFAULT_WORKFLOWS_DIR,
  swampMarkerPath,
  swampPath,
  swampSourcesPath,
} from "./paths.ts";
import { assertSafePath, PathTraversalError } from "./safe_path.ts";
import { sortDirEntriesByName } from "./sorted_dir_entries.ts";
import { fingerprintOf, type RecordFingerprint } from "./workflow_run_index.ts";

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
  /** set for an extension-workflows file, which needs a top-level jobs key */
  readonly requireJobs?: boolean;
}

export type DefinitionListing =
  | {
    readonly kind: "listed";
    readonly files: readonly DefinitionFileListing[];
    /** directory entries read, so a later walk can share the entries limit */
    readonly entries: number;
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
  return await listYamlTree(
    modelsDir,
    limits,
    (name) => name.endsWith(".yaml"),
    { files: 0, entries: 0 },
  );
}

/**
 * lists as ExtensionWorkflowRepository does, under limits shared with the
 * earlier walks; a file link leaving the workspace is listed, then counted broken
 */
export async function listExtensionWorkflowFiles(
  workflowsDir: string,
  limits: DefinitionScanLimits,
  listedBefore: { readonly files: number; readonly entries: number },
  alreadyListed?: ReadonlySet<string>,
): Promise<DefinitionListing> {
  const listing = await listYamlTree(
    workflowsDir,
    limits,
    (name) =>
      EXTENSION_WORKFLOW_FILE.test(name) && !MANIFEST_FILENAMES.has(name),
    listedBefore,
    alreadyListed,
  );
  if (listing.kind === "too_large") return listing;
  return {
    ...listing,
    files: listing.files.map((file) => ({ ...file, requireJobs: true })),
  };
}

const EXTENSION_WORKFLOW_FILE = /\.ya?ml$/;

async function listYamlTree(
  root: string,
  limits: DefinitionScanLimits,
  include: (name: string) => boolean,
  listedBefore: { readonly files: number; readonly entries: number },
  alreadyListed?: ReadonlySet<string>,
): Promise<DefinitionListing> {
  const files: DefinitionFileListing[] = [];
  let entriesSeen = listedBefore.entries;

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
      if ((entry.isFile || entry.isSymlink) && include(entry.name)) {
        if (alreadyListed?.has(path)) continue;
        if (listedBefore.files + files.length >= limits.maxFiles) {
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

  const crossed = await walk(root, []);
  return crossed ? { kind: "too_large", limit: crossed } : {
    kind: "listed",
    files,
    entries: entriesSeen,
  };
}

// lists as YamlWorkflowRepository does, under limits shared with an earlier walk
export async function listWorkflowFiles(
  workflowsDir: string,
  limits: DefinitionScanLimits,
  listedBefore: { readonly files: number; readonly entries: number } = {
    files: 0,
    entries: 0,
  },
): Promise<DefinitionListing> {
  let entriesSeen = listedBefore.entries;
  const entries: Deno.DirEntry[] = [];
  try {
    for await (const entry of Deno.readDir(workflowsDir)) {
      if (++entriesSeen > limits.maxEntries) {
        return {
          kind: "too_large",
          limit: { name: "entries", value: limits.maxEntries },
        };
      }
      entries.push(entry);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const files: DefinitionFileListing[] = [];
  for (const entry of sortDirEntriesByName(entries)) {
    if (!entry.isFile || !isPrimaryWorkflowFileName(entry.name)) continue;
    if (listedBefore.files + files.length >= limits.maxFiles) {
      return {
        kind: "too_large",
        limit: { name: "files", value: limits.maxFiles },
      };
    }
    files.push({ path: join(workflowsDir, entry.name), pathSegments: [] });
  }
  return { kind: "listed", files, entries: entriesSeen };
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

interface BoundedRead {
  readonly bytes: Uint8Array;
  /** of the opened file, taken before its bytes were read */
  readonly fingerprint: RecordFingerprint | undefined;
}

function fingerprintOfStats(stats: Stats): RecordFingerprint | undefined {
  if (!Number.isFinite(stats.mtimeMs)) return undefined;
  return {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    ...(Number.isFinite(stats.ctimeMs) ? { ctimeMs: stats.ctimeMs } : {}),
    ...(Number.isFinite(stats.ino) ? { ino: stats.ino } : {}),
  };
}

export interface ListedFileStat {
  readonly isFile: boolean;
  readonly size: number;
  readonly fingerprint: RecordFingerprint | undefined;
}

/** stat'ed the way readListedDefinition fingerprints the file it opens, so the two compare */
export async function statListedFile(path: string): Promise<ListedFileStat> {
  if (Deno.build.os === "windows") {
    const info = await Deno.stat(path);
    return {
      isFile: info.isFile,
      size: info.size,
      fingerprint: fingerprintOf(info),
    };
  }
  const stats = await fsPromises.stat(path);
  return {
    isFile: stats.isFile(),
    size: stats.size,
    fingerprint: fingerprintOfStats(stats),
  };
}

/** undefined for a file the scan counts as broken; an I/O error is raised */
async function readBoundedText(
  path: string,
  boundary: string,
  maxBytes: number,
): Promise<BoundedRead | undefined> {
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
      const bytes = await readExactly(
        opened.size,
        async (into) =>
          (await handle.read(into, 0, into.length, null)).bytesRead,
      );
      return bytes === undefined
        ? undefined
        : { bytes, fingerprint: fingerprintOfStats(opened) };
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
): Promise<BoundedRead | undefined> {
  await assertSafePath(path, boundary);
  const info = await Deno.stat(path);
  if (!info.isFile || info.size > maxBytes) return undefined;
  using file = await Deno.open(path, { read: true });
  const opened = await file.stat();
  if (!opened.isFile || opened.size > maxBytes) return undefined;
  const bytes = await readExactly(
    opened.size,
    async (into) => (await file.read(into)) ?? 0,
  );
  return bytes === undefined
    ? undefined
    : { bytes, fingerprint: fingerprintOf(opened) };
}

export interface ListedDefinitionRead {
  readonly parse: DefinitionFileParse;
  readonly bytes: number;
  /** set only for a file whose bytes were read */
  readonly fingerprint?: RecordFingerprint;
}

/**
 * a file that cannot be read as a regular file within the size limit, holds a
 * YAML alias, or fails to parse is broken; an I/O error is raised
 */
export async function readListedDefinition(
  file: DefinitionFileListing,
  boundary: string,
  maxBytes: number,
): Promise<ListedDefinitionRead> {
  const read = await readListedText(file, boundary, maxBytes);
  if (read.kind === "broken") {
    return { parse: { kind: "broken", error: read.error }, bytes: read.bytes };
  }
  if (holdsYamlAlias(read.text)) {
    const error = new Error(
      "holds a YAML alias, or YAML the alias check cannot read",
    );
    return { parse: { kind: "broken", error }, bytes: read.bytes };
  }
  return {
    parse: parseDefinitionText(read.text, file.pathSegments),
    bytes: read.bytes,
    ...(read.fingerprint !== undefined
      ? { fingerprint: read.fingerprint }
      : {}),
  };
}

export interface ListedWorkflowRead {
  readonly parse: WorkflowFileParse;
  readonly bytes: number;
  /** set only for a file whose bytes were read */
  readonly fingerprint?: RecordFingerprint;
}

// workflows reuse blocks with aliases, so they are bounded where definitions are refused
export const MAX_WORKFLOW_ALIAS_NODES = 10_000;

export async function readListedWorkflow(
  file: DefinitionFileListing,
  boundary: string,
  maxBytes: number,
): Promise<ListedWorkflowRead> {
  const read = await readListedText(file, boundary, maxBytes);
  if (read.kind === "broken") {
    return { parse: { kind: "broken", error: read.error }, bytes: read.bytes };
  }
  if (aliasesExpandPast(read.text, MAX_WORKFLOW_ALIAS_NODES)) {
    const error = new Error(
      `its YAML aliases add more than ${MAX_WORKFLOW_ALIAS_NODES} nodes, or it holds YAML the alias check cannot read`,
    );
    return { parse: { kind: "broken", error }, bytes: read.bytes };
  }
  return {
    parse: parseWorkflowText(read.text, { requireJobs: file.requireJobs }),
    bytes: read.bytes,
    ...(read.fingerprint !== undefined
      ? { fingerprint: read.fingerprint }
      : {}),
  };
}

type ListedText =
  | {
    readonly kind: "text";
    readonly text: string;
    readonly bytes: number;
    readonly fingerprint: RecordFingerprint | undefined;
  }
  | { readonly kind: "broken"; readonly error: Error; readonly bytes: number };

async function readListedText(
  file: DefinitionFileListing,
  boundary: string,
  maxBytes: number,
): Promise<ListedText> {
  const read = await readBoundedText(file.path, boundary, maxBytes);
  if (read === undefined) {
    return {
      kind: "broken",
      error: new Error("not a regular file within the size limit"),
      bytes: 0,
    };
  }
  const { bytes, fingerprint } = read;
  const text = new TextDecoder().decode(bytes);
  return { kind: "text", text, bytes: bytes.length, fingerprint };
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

/**
 * zod walks an aliased node once per alias, so the nodes aliases add bound
 * its work; a cyclic or dangling alias, or YAML this cannot read, fails closed
 */
function aliasesExpandPast(text: string, limit: number): boolean {
  try {
    const document = parseDocument(text, { uniqueKeys: false });
    if (document.errors.length > 0) return true;
    // resolved in one pre-order pass, as Alias.resolve does: the last anchor before it
    const targets = new Map<Node, Node | undefined>();
    const latest = new Map<string, Node>();
    visit(document, {
      Node(_key, node) {
        if (isAlias(node)) targets.set(node, latest.get(node.source));
        else if (node.anchor) latest.set(node.anchor, node);
      },
    });
    const sizes = new Map<Node, number>();
    const sizeOf = (node: unknown): number => {
      if (node === null || typeof node !== "object") return 0;
      const known = sizes.get(node as Node);
      if (known !== undefined) {
        if (Number.isNaN(known)) throw new Error("cyclic alias");
        return known;
      }
      sizes.set(node as Node, NaN);
      let size = 1;
      if (isAlias(node)) {
        const target = targets.get(node);
        if (target === undefined) throw new Error("dangling alias");
        size = sizeOf(target);
      } else if (isMap(node) || isSeq(node)) {
        for (const item of node.items) {
          size += isPair(item)
            ? sizeOf(item.key) + sizeOf(item.value)
            : sizeOf(item);
        }
      }
      sizes.set(node as Node, size);
      return size;
    };
    let added = 0;
    for (const alias of targets.keys()) {
      added += sizeOf(alias);
      if (added > limit) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type MarkerRead =
  | { readonly kind: "repo"; readonly workflowsDir: unknown }
  | { readonly kind: "not_a_repo" | "managed_config" };

async function readMarker(
  realFolder: string,
  maxBytes: number,
): Promise<MarkerRead> {
  const read = await readBoundedText(
    swampMarkerPath(realFolder),
    realFolder,
    maxBytes,
  );
  if (read === undefined) return { kind: "not_a_repo" };
  let marker: unknown;
  try {
    marker = parseYaml(new TextDecoder().decode(read.bytes));
  } catch {
    return { kind: "not_a_repo" };
  }
  if (!isRecord(marker)) return { kind: "not_a_repo" };
  const repo = { kind: "repo", workflowsDir: marker.workflowsDir } as const;
  const datastore = marker.datastore;
  if (!isRecord(datastore)) return repo;
  // the strict check resolveManagedConfigPaths uses to choose the definitions
  // folder; resolveManagedConfig's looser reading only gates vault expressions
  return datastore.managedConfig === true ? { kind: "managed_config" } : repo;
}

type ExtensionWorkflowsDir =
  | { readonly kind: "none" }
  | {
    readonly kind: "found";
    readonly dir: string;
    readonly folder: string;
  }
  | {
    readonly kind: "unsearched";
    readonly unsearched: UnsearchedWorkflowFolder;
  };

/**
 * the marker's workflowsDir, else the default, resolved to a real folder
 * within the workspace; SWAMP_WORKFLOWS_DIR configures only the local repo
 */
async function resolveExtensionWorkflowsDir(
  realFolder: string,
  configured: unknown,
): Promise<ExtensionWorkflowsDir> {
  // a falsy value falls back to the default, as resolveWorkflowsDir reads it
  if (configured && typeof configured !== "string") {
    // never stringified: an untrusted mapping can make String() throw
    return {
      kind: "unsearched",
      unsearched: {
        kind: "workflows_dir",
        folder: NOT_A_STRING,
        reason: "unreadable",
      },
    };
  }
  const folder = typeof configured === "string" && configured !== ""
    ? configured
    : DEFAULT_WORKFLOWS_DIR;
  const unsearched = (
    reason: "outside_workspace" | "unreadable",
  ): ExtensionWorkflowsDir => ({
    kind: "unsearched",
    unsearched: { kind: "workflows_dir", folder, reason },
  });
  let real: string;
  try {
    real = await Deno.realPath(
      isAbsolute(folder) ? folder : join(realFolder, folder),
    );
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory
    ) {
      return { kind: "none" };
    }
    if (hasProcessWideIoErrorCode(error)) throw error;
    return unsearched("unreadable");
  }
  try {
    await assertSafePath(real, realFolder);
  } catch (error) {
    if (error instanceof PathTraversalError) {
      return unsearched("outside_workspace");
    }
    throw error;
  }
  try {
    if (!(await Deno.stat(real)).isDirectory) return { kind: "none" };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "none" };
    if (hasProcessWideIoErrorCode(error)) throw error;
    return unsearched("unreadable");
  }
  return { kind: "found", dir: real, folder };
}

const NOT_A_STRING = "(not a string)";

/** the extension walk reads workflows/ too when it lies below, minus these */
async function realPathsOf(
  primaryDir: string,
  files: readonly DefinitionFileListing[],
): Promise<ReadonlySet<string>> {
  let real: string;
  try {
    real = await Deno.realPath(primaryDir);
  } catch (error) {
    if (hasProcessWideIoErrorCode(error)) throw error;
    return new Set();
  }
  return new Set(files.map((file) => join(real, basename(file.path))));
}

/** checks names only: neither the sources file nor a lockfile is read */
async function unsearchedExtensionFolders(
  realFolder: string,
  limits: DefinitionScanLimits,
): Promise<UnsearchedWorkflowFolder[]> {
  const found: UnsearchedWorkflowFolder[] = [];
  if (await mayExist(swampSourcesPath(realFolder))) {
    found.push({ kind: "extension_sources" });
  }
  if (
    await holdsPulledWorkflows(
      swampPath(realFolder, "pulled-extensions"),
      realFolder,
      limits,
    )
  ) {
    found.push({ kind: "pulled_extensions" });
  }
  return found;
}

// an error other than a missing path may hide one, so it counts as present
async function mayExist(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory
    ) {
      return false;
    }
    if (hasProcessWideIoErrorCode(error)) throw error;
    return true;
  }
}

/**
 * pull scaffolds an empty workflows folder for every extension, so only one with
 * an entry counts; a link, an error or a crossed limit counts as holding one
 */
async function holdsPulledWorkflows(
  root: string,
  realFolder: string,
  limits: DefinitionScanLimits,
): Promise<boolean> {
  let real: string;
  try {
    real = await Deno.realPath(root);
    await assertSafePath(real, realFolder);
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory
    ) {
      return false;
    }
    if (hasProcessWideIoErrorCode(error)) throw error;
    return true;
  }
  let entries = 0;
  // names nest (scope/name/sub), so every folder is walked within the limits
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    for await (const entry of Deno.readDir(dir)) {
      if (++entries > limits.maxEntries) return true;
      if (entry.isSymlink) return true;
      if (!entry.isDirectory) continue;
      const path = join(dir, entry.name);
      if (entry.name === "workflows") {
        for await (const _ of Deno.readDir(path)) return true;
        continue;
      }
      if (depth + 1 > limits.maxDepth) return true;
      if (await walk(path, depth + 1)) return true;
    }
    return false;
  };
  try {
    return await walk(real, 0);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    if (hasProcessWideIoErrorCode(error)) throw error;
    return true;
  }
}

export type ListedFileOutcome =
  | {
    readonly kind: "summary";
    readonly summary: BehaviorSummary;
    readonly bytes: number;
  }
  | { readonly kind: "broken"; readonly bytes: number }
  | { readonly kind: "empty"; readonly bytes: number };

/** an I/O error is raised, so the scan applies the live scan's rules to it */
export type ListedFileReader = (
  file: DefinitionFileListing,
) => Promise<ListedFileOutcome>;

export function listedFileOutcome(
  read: ListedDefinitionRead,
  scanned: BehaviorWorkspace,
): ListedFileOutcome {
  const { parse: parsed, bytes } = read;
  if (parsed.kind === "broken") return { kind: "broken", bytes };
  if (parsed.kind === "empty") return { kind: "empty", bytes };
  const { definition, type } = parsed;
  return {
    kind: "summary",
    bytes,
    summary: createBehaviorSummary({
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
    }),
  };
}

export function liveFileReader(
  scanned: BehaviorWorkspace,
  maxFileBytes: number,
  read: typeof readListedDefinition = readListedDefinition,
): ListedFileReader {
  return async (file) =>
    listedFileOutcome(
      await read(file, scanned.folder, maxFileBytes),
      scanned,
    );
}

export type ListedWorkflowOutcome =
  | {
    readonly kind: "summary";
    readonly summary: WorkflowSummary;
    readonly bytes: number;
  }
  | { readonly kind: "broken"; readonly bytes: number }
  | { readonly kind: "empty"; readonly bytes: number };

/** an I/O error is raised, as for ListedFileReader */
export type ListedWorkflowReader = (
  file: DefinitionFileListing,
) => Promise<ListedWorkflowOutcome>;

export function listedWorkflowOutcome(
  read: ListedWorkflowRead,
  scanned: BehaviorWorkspace,
): ListedWorkflowOutcome {
  const { parse: parsed, bytes } = read;
  if (parsed.kind === "broken") return { kind: "broken", bytes };
  if (parsed.kind === "empty") return { kind: "empty", bytes };
  return {
    kind: "summary",
    bytes,
    summary: workflowSummaryOf(parsed.workflow, scanned),
  };
}

export function liveWorkflowReader(
  scanned: BehaviorWorkspace,
  maxFileBytes: number,
): ListedWorkflowReader {
  return async (file) =>
    listedWorkflowOutcome(
      await readListedWorkflow(file, scanned.folder, maxFileBytes),
      scanned,
    );
}

export interface WorkspaceScanOptions {
  /** false leaves models/ unread, and result then holds no summaries */
  readonly behaviors?: boolean;
  /** set to walk workflows/ too, in the same pass and under the same limits */
  readonly workflowReaderFor?: (
    scanned: BehaviorWorkspace,
  ) => ListedWorkflowReader;
}

export interface WorkspaceScan {
  readonly result: WorkspaceBehaviors;
  /** set only when workflowReaderFor was given */
  readonly workflows?: WorkspaceWorkflows;
  /** set once the folder resolved and stat'ed, whether or not the workspace was then skipped */
  readonly realFolder?: string;
}

/** the live scan's walk, limits and per-file rules around any reader; never throws */
export async function scanWorkspace(
  workspace: BehaviorWorkspace,
  limits: DefinitionScanLimits,
  readerFor: (scanned: BehaviorWorkspace) => ListedFileReader,
  signal?: AbortSignal,
  options: WorkspaceScanOptions = {},
): Promise<WorkspaceScan> {
  const wantsBehaviors = options.behaviors ?? true;
  const workflowReaderFor = options.workflowReaderFor;
  const ended = (
    end:
      | {
        kind: "skipped";
        reason: WorkspaceSkipReason;
        limit?: WorkspaceScanLimit;
      }
      | { kind: "stopped" },
    realFolder?: string,
  ): WorkspaceScan => {
    const result: WorkspaceBehaviors & WorkspaceWorkflows = end.kind ===
        "stopped"
      ? { kind: "stopped", workspace }
      : {
        kind: "skipped",
        workspace,
        reason: end.reason,
        ...(end.limit !== undefined ? { limit: end.limit } : {}),
      };
    return {
      result,
      ...(workflowReaderFor !== undefined ? { workflows: result } : {}),
      ...(realFolder !== undefined ? { realFolder } : {}),
    };
  };
  const skip = (
    reason: WorkspaceSkipReason,
    realFolder?: string,
    limit?: WorkspaceScanLimit,
  ) =>
    ended(
      { kind: "skipped", reason, ...(limit !== undefined ? { limit } : {}) },
      realFolder,
    );

  let realFolder: string;
  try {
    realFolder = await Deno.realPath(resolve(workspace.folder));
    if (!(await Deno.stat(realFolder)).isDirectory) {
      return skip("not_a_repo", realFolder);
    }
  } catch (error) {
    // a file where a parent folder should be also means the folder is gone
    return skip(
      error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.NotADirectory
        ? "missing"
        : "unreadable",
    );
  }

  const skipped = (reason: WorkspaceSkipReason, limit?: WorkspaceScanLimit) =>
    skip(reason, realFolder, limit);
  const stopped = () => ended({ kind: "stopped" }, realFolder);

  try {
    if (signal?.aborted) return stopped();
    const marker = await readMarker(realFolder, limits.maxFileBytes);
    if (marker.kind !== "repo") return skipped(marker.kind);

    const safeFolder = async (name: string): Promise<string | undefined> => {
      const dir = join(realFolder, name);
      try {
        await assertSafePath(dir, realFolder);
      } catch (error) {
        if (error instanceof PathTraversalError) return undefined;
        throw error;
      }
      return dir;
    };

    let definitionFiles: readonly DefinitionFileListing[] = [];
    let listedBefore = { files: 0, entries: 0 };
    if (wantsBehaviors) {
      const modelsDir = await safeFolder("models");
      if (modelsDir === undefined) return skipped("unreadable");
      const listing = await listDefinitionFiles(modelsDir, limits);
      if (listing.kind === "too_large") {
        return skipped("too_large", listing.limit);
      }
      definitionFiles = listing.files;
      listedBefore = { files: listing.files.length, entries: listing.entries };
    }
    let workflowFiles: readonly DefinitionFileListing[] = [];
    let extensionFiles: readonly DefinitionFileListing[] = [];
    let extensionFolder = "";
    const unsearched: UnsearchedWorkflowFolder[] = [];
    if (workflowReaderFor !== undefined) {
      const workflowsDir = await safeFolder("workflows");
      if (workflowsDir === undefined) return skipped("unreadable");
      const listing = await listWorkflowFiles(
        workflowsDir,
        limits,
        listedBefore,
      );
      if (listing.kind === "too_large") {
        return skipped("too_large", listing.limit);
      }
      workflowFiles = listing.files;

      const extension = await resolveExtensionWorkflowsDir(
        realFolder,
        marker.workflowsDir,
      );
      if (extension.kind === "unsearched") {
        unsearched.push(extension.unsearched);
      } else if (extension.kind === "found") {
        // walk the checked real path, so retargeting the marker's link cannot
        // redirect it; each file read re-checks the boundary
        let extensionListing: DefinitionListing | {
          readonly kind: "unreadable";
        };
        try {
          extensionListing = await listExtensionWorkflowFiles(
            extension.dir,
            limits,
            {
              files: listedBefore.files + listing.files.length,
              entries: listing.entries,
            },
            await realPathsOf(workflowsDir, listing.files),
          );
        } catch (error) {
          if (hasProcessWideIoErrorCode(error)) throw error;
          extensionListing = { kind: "unreadable" };
        }
        if (extensionListing.kind === "unreadable") {
          unsearched.push({
            kind: "workflows_dir",
            folder: extension.folder,
            reason: "unreadable",
          });
        } else if (extensionListing.kind === "too_large") {
          unsearched.push({
            kind: "workflows_dir",
            folder: extension.folder,
            reason: "too_large",
            limit: extensionListing.limit,
          });
        } else {
          extensionFiles = extensionListing.files;
          extensionFolder = extension.folder;
        }
      }
      for (
        const folder of await unsearchedExtensionFolders(
          realFolder,
          limits,
        )
      ) unsearched.push(folder);
    }

    const scanned: BehaviorWorkspace = {
      name: workspace.name,
      folder: realFolder,
    };
    // shared by both kinds, so maxTotalBytes bounds the combined walk
    let bytesRead = 0;
    const readEach = async <T extends { kind: string; bytes: number }>(
      files: readonly DefinitionFileListing[],
      read: (file: DefinitionFileListing) => Promise<T>,
      take: (outcome: T) => void,
    ): Promise<{ brokenFiles: number } | "stopped" | "over"> => {
      let brokenFiles = 0;
      for (const file of files) {
        if (signal?.aborted) return "stopped";
        let outcome: T;
        try {
          outcome = await read(file);
        } catch (error) {
          // one file's I/O error hides only that file; running out of
          // descriptors would read every later file as broken, so it skips
          if (!hasIoErrorCode(error) || hasProcessWideIoErrorCode(error)) {
            throw error;
          }
          brokenFiles++;
          continue;
        }
        bytesRead += outcome.bytes;
        if (bytesRead > limits.maxTotalBytes) return "over";
        if (outcome.kind === "broken") {
          brokenFiles++;
          continue;
        }
        if (outcome.kind === "empty") continue;
        take(outcome);
      }
      return { brokenFiles };
    };
    const tooManyBytes = () =>
      skipped("too_large", { name: "bytes", value: limits.maxTotalBytes });

    const summaries: BehaviorSummary[] = [];
    let behaviorBrokenFiles = 0;
    if (wantsBehaviors) {
      const read = await readEach(
        definitionFiles,
        readerFor(scanned),
        (outcome) => {
          if (outcome.kind === "summary") summaries.push(outcome.summary);
        },
      );
      if (read === "stopped") return stopped();
      if (read === "over") return tooManyBytes();
      behaviorBrokenFiles = read.brokenFiles;
    }

    let workflows: WorkspaceWorkflows | undefined;
    if (workflowReaderFor !== undefined) {
      const workflowSummaries: WorkflowSummary[] = [];
      const read = await readEach(
        workflowFiles,
        workflowReaderFor(scanned),
        (outcome) => {
          if (outcome.kind === "summary") {
            workflowSummaries.push(outcome.summary);
          }
        },
      );
      if (read === "stopped") return stopped();
      if (read === "over") return tooManyBytes();
      let brokenFiles = read.brokenFiles;
      if (extensionFiles.length > 0) {
        const extensionSummaries: WorkflowSummary[] = [];
        const extensionRead = await readEach(
          extensionFiles,
          workflowReaderFor(scanned),
          (outcome) => {
            if (outcome.kind === "summary") {
              extensionSummaries.push(outcome.summary);
            }
          },
        );
        if (extensionRead === "stopped") return stopped();
        if (extensionRead === "over") {
          unsearched.unshift({
            kind: "workflows_dir",
            folder: extensionFolder,
            reason: "too_large",
            limit: { name: "bytes", value: limits.maxTotalBytes },
          });
        } else {
          brokenFiles += extensionRead.brokenFiles;
          // workflows/ wins by name, then the first in walk order, as locally
          const taken = new Set(workflowSummaries.map((s) => s.name));
          for (const summary of extensionSummaries) {
            if (taken.has(summary.name)) continue;
            taken.add(summary.name);
            workflowSummaries.push(summary);
          }
        }
      }
      workflows = {
        kind: "scanned",
        workspace: scanned,
        summaries: workflowSummaries,
        brokenFiles,
        ...(unsearched.length > 0 ? { unsearched } : {}),
      };
    }
    return {
      result: {
        kind: "scanned",
        workspace: scanned,
        summaries,
        brokenFiles: behaviorBrokenFiles,
      },
      ...(workflows !== undefined ? { workflows } : {}),
      realFolder,
    };
  } catch {
    // the port never fails its caller, so an error left here reads as unreadable
    return skipped("unreadable");
  }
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

  get limits(): DefinitionScanLimits {
    return this.#limits;
  }

  async summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceBehaviors> {
    const scan = await scanWorkspace(
      workspace,
      this.#limits,
      (scanned) => liveFileReader(scanned, this.#limits.maxFileBytes),
      signal,
    );
    return scan.result;
  }
}
