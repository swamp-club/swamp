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

import { join, resolve } from "@std/path";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { markErrorPaths } from "../../domain/errors.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { chunkEnd, NDJSON_CHUNK_BYTES, NEWLINE } from "./ndjson_chunks.ts";
import { SWAMP_SUBDIRS, swampPath } from "./paths.ts";
import { inTimeSlices } from "./scan_permits.ts";

export const RUNS_INDEX_FILENAME = ".runs-index.json";
export const RUNS_INDEX_LOCK_FILENAME = ".runs-index.lock";
/**
 * an index parked while its entries may be stale: a swamp that knows it seeds
 * a repair from it, an older one finds no index and rebuilds
 */
export const RUNS_INDEX_REPAIR_FILENAME = ".runs-index.repair.json";

// Bump when WorkflowRunIndexEntry gains or removes fields so that
// old on-disk indices are rebuilt instead of serving stale data.
export const INDEX_SCHEMA_VERSION = 5;

/** the current header is the first line; a legacy index is one line of any length */
const HEADER_MAX_BYTES = 4096;

/** below this an index is not worth compacting, whatever it last compacted to */
export const INDEX_COMPACTION_FLOOR_BYTES = 256 * 1024;

const RUN_FILE_PREFIX = "workflow-run-";
const RUN_FILE_SUFFIX = ".yaml";

export interface WorkflowRunIndexEntry {
  status: string;
  workflowId: string;
  workflowName: string;
  startedAt?: string;
  completedAt?: string;
  tags: Record<string, string>;
  inputs: Record<string, unknown>;
  instanceId?: string;
  triggerSource?: string;
  failedStep?: string;
  failureReason?: string;
  // no version bump, as for startKeyLookup: an older entry reads as not
  // rejected until the index is rebuilt from its records
  approvalRejected?: unknown;
  stepProgress?: { completed: number; total: number };
  awaitingResume?: boolean;
  // read back leniently: the index file is not trusted, so a malformed value is
  // dropped
  parentRun?: unknown;
  waitingOnRun?: unknown;
  waitsOnlyOnNestedRuns?: boolean;
  inputsOmitted?: unknown;
  // no version bump: an older entry holds no key, and a bump would rebuild the
  // index each time binaries of two versions take turns
  startKeyLookup?: unknown;
  /**
   * stat of the record file the entry was built from, so a replaced record is
   * told apart without reading it; an entry without a valid one is checked by
   * reading its record
   */
  record?: RecordFingerprint;
}

/**
 * an atomic write replaces the inode, and utime can set mtime back but not
 * ctime; a platform that reports neither (Windows) is left with mtime and size
 */
export interface RecordFingerprint {
  mtimeMs: number;
  size: number;
  ctimeMs?: number;
  ino?: number;
}

/**
 * a change within one clock tick of a stat can leave it unchanged, and Deno
 * reports ctime in whole seconds
 */
export const RUN_INDEX_RACY_WINDOW_MS = 2_000;

/** a future time is never trusted */
export function isRacyStat(
  stat: RecordFingerprint,
  nowMs: number,
  windowMs: number = RUN_INDEX_RACY_WINDOW_MS,
): boolean {
  const threshold = nowMs - windowMs;
  return stat.mtimeMs > threshold ||
    (stat.ctimeMs !== undefined && stat.ctimeMs > threshold);
}

export type WorkflowRunIndex = Record<string, WorkflowRunIndexEntry>;

export function getIndexPath(workflowRunsDir: string): string {
  return join(workflowRunsDir, RUNS_INDEX_FILENAME);
}

export interface ReadIndexResult {
  entries: WorkflowRunIndex;
  version: number;
  /**
   * a line did not parse, so an append was torn and an entry may be older than
   * its record
   */
  damaged?: boolean;
  /** set only when the file can be followed from where this read ended */
  position?: RunIndexPosition;
}

/**
 * appends leave the header and the bytes before the offset as they were, so a
 * file where either differs was replaced, even by one given the same inode
 */
export interface RunIndexPosition {
  readonly file: RecordFingerprint;
  readonly offset: number;
  readonly header: Uint8Array;
  readonly anchor: Uint8Array;
}

export interface RunIndexTail {
  lines: RunIndexLine[];
  position: RunIndexPosition;
}

const ANCHOR_BYTES = 256;

/**
 * the index is a header line then one line per change, the last line for a run
 * winning; a removal line drops the run
 */
export type RunIndexLine =
  | { id: string; entry: WorkflowRunIndexEntry }
  | { id: string; removed: true };

export interface RunIndexHeader {
  version: number;
  /** bytes of entry lines the last compacted write produced */
  compactedBytes: number;
}

/**
 * a v3 recovery that restores a committed run record leaves the index entry the
 * dropped save wrote, and the index repairs itself only when its run count
 * differs, so remove it
 */
export async function removeRunIndexes(
  workflowRunsRoot: string,
): Promise<void> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(workflowRunsRoot));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory) {
      await deleteRunIndex(join(workflowRunsRoot, entry.name));
    }
  }
}

/**
 * each index is parked, then checked against its records on its next read,
 * which stats them all and reads only those that changed or are new; one that
 * cannot be parked is removed instead, and rebuilt from every record
 */
export async function markRunIndexesForRepair(repoDir: string): Promise<void> {
  const root = swampPath(repoDir, SWAMP_SUBDIRS.workflowRuns);
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(root));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    getSwampLogger(["workflow-runs", "index"])
      .warn`Parking the workflow run indexes of ${repoDir} for repair failed; removing them instead: ${error}`;
    await removeRunIndexes(root).catch(() => {});
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const dir = join(root, entry.name);
    try {
      await Deno.lstat(getIndexPath(dir));
    } catch {
      continue;
    }
    try {
      await Deno.rename(
        getIndexPath(dir),
        join(dir, RUNS_INDEX_REPAIR_FILENAME),
      );
    } catch (error) {
      getSwampLogger(["workflow-runs", "index"])
        .warn`Parking the run index of ${dir} for repair failed; removing it instead: ${error}`;
      await deleteRunIndex(dir).catch(() => {});
    }
  }
}

/**
 * each index is rebuilt from the records on its next read; one that cannot be
 * removed is warned about, never failing the caller
 */
export async function removeStaleRunIndexes(repoDir: string): Promise<void> {
  try {
    await removeRunIndexes(swampPath(repoDir, SWAMP_SUBDIRS.workflowRuns));
  } catch (error) {
    getSwampLogger(["workflow-runs", "index"])
      .warn`Removing the workflow run indexes of ${repoDir} failed; history search may show a run's dropped status until its index is rebuilt: ${error}`;
  }
}

/**
 * the index is trusted while its run count matches the records, so a run
 * another writer changed would keep its indexed status; dropping its entry
 * makes the counts differ and the next read repairs it
 */
export async function dropRunIndexEntries(
  repoDir: string,
  keys: readonly string[],
): Promise<void> {
  const runsByWorkflow = new Map<string, Set<string>>();
  for (const key of keys) {
    const segments = key.split("/");
    if (segments.length !== 3 || segments[0] !== SWAMP_SUBDIRS.workflowRuns) {
      continue;
    }
    const [, workflowId, name] = segments;
    if (
      workflowId === "" || workflowId === "." || workflowId === ".." ||
      !name.startsWith(RUN_FILE_PREFIX) || !name.endsWith(RUN_FILE_SUFFIX)
    ) continue;
    const runId = name.slice(
      RUN_FILE_PREFIX.length,
      name.length - RUN_FILE_SUFFIX.length,
    );
    let runIds = runsByWorkflow.get(workflowId);
    if (runIds === undefined) {
      runsByWorkflow.set(workflowId, runIds = new Set());
    }
    runIds.add(runId);
  }
  const root = swampPath(repoDir, SWAMP_SUBDIRS.workflowRuns);
  for (const [workflowId, runIds] of runsByWorkflow) {
    const indexDir = join(root, workflowId);
    // one index that cannot be changed must not fail the pull for the rest
    try {
      // queuing would make the directory and lock file of a workflow with no index
      if (await readRunIndexHeader(indexDir) === null) continue;
      await withIndexQueue(indexDir, async () => {
        const appended = await appendRunIndexLines(
          indexDir,
          [...runIds].map((id) => ({ id, removed: true })),
          { create: false },
        );
        if (appended.kind === "appended" && needsCompaction(appended)) {
          await compactRunIndex(indexDir);
        }
      });
    } catch (error) {
      getSwampLogger(["workflow-runs", "index"])
        .warn`Could not drop runs another writer changed from the run index of ${indexDir}; history search may show their old status until the index is rebuilt: ${error}`;
    }
  }
}

const utf8 = new TextEncoder();

function headerOf(line: string): RunIndexHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { version: 0, compactedBytes: 0 };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { version: 0, compactedBytes: 0 };
  }
  const fields = parsed as Record<string, unknown>;
  if (fields.version !== INDEX_SCHEMA_VERSION) {
    return { version: 0, compactedBytes: 0 };
  }
  const compacted = fields.compactedBytes;
  return {
    version: INDEX_SCHEMA_VERSION,
    compactedBytes: typeof compacted === "number" && compacted >= 0
      ? compacted
      : 0,
  };
}

function headerInBytes(content: Uint8Array): {
  header: RunIndexHeader;
  bodyStart: number;
} {
  const newline = content.subarray(0, HEADER_MAX_BYTES).indexOf(10);
  if (newline === -1) {
    return { header: { version: 0, compactedBytes: 0 }, bodyStart: 0 };
  }
  const line = new TextDecoder().decode(content.subarray(0, newline));
  return { header: headerOf(line), bodyStart: newline + 1 };
}

/**
 * anything but a v5 header reads as version 0 without reading further, so a
 * legacy index of any size is never decoded
 */
export async function readRunIndexHeader(
  workflowRunsDir: string,
  path: string = getIndexPath(workflowRunsDir),
): Promise<RunIndexHeader | null> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  try {
    const buffer = new Uint8Array(HEADER_MAX_BYTES);
    let filled = 0;
    while (filled < buffer.length) {
      const read = await file.read(buffer.subarray(filled));
      if (read === null) break;
      filled += read;
    }
    return headerInBytes(buffer.subarray(0, filled)).header;
  } finally {
    file.close();
  }
}

function setEntry(
  entries: WorkflowRunIndex,
  id: string,
  entry: WorkflowRunIndexEntry,
): void {
  // a run id is read from an untrusted file, so __proto__ stays an own key
  Object.defineProperty(entries, id, {
    value: entry,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** the index is not trusted: undefined for a line that is not a change */
function parseLine(line: string): RunIndexLine | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const { id, entry, removed } = parsed as Record<string, unknown>;
  if (typeof id !== "string" || id === "") return undefined;
  if (removed === true) return { id, removed: true };
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return undefined;
  }
  return { id, entry: entry as WorkflowRunIndexEntry };
}

/** a line that is not a change marks the index damaged */
function applyLine(entries: WorkflowRunIndex, text: string): boolean {
  const line = parseLine(text);
  if (line === undefined) return false;
  if ("removed" in line) delete entries[line.id];
  else setEntry(entries, line.id, line.entry);
  return true;
}

/**
 * decoded a chunk at a time and parsed in slices of the event loop, so a large
 * index neither holds up other requests nor hits V8's string limit
 */
export async function readRunIndex(
  workflowRunsDir: string,
  signal?: AbortSignal,
): Promise<ReadIndexResult | null> {
  const index = await readRunIndexFile(
    workflowRunsDir,
    getIndexPath(workflowRunsDir),
    signal,
  );
  if (index !== null) return index;
  const parked = await readRunIndexFile(
    workflowRunsDir,
    join(workflowRunsDir, RUNS_INDEX_REPAIR_FILENAME),
    signal,
  );
  if (parked === null || parked.version !== INDEX_SCHEMA_VERSION) return parked;
  return { entries: parked.entries, version: parked.version, damaged: true };
}

async function readRunIndexFile(
  workflowRunsDir: string,
  path: string,
  signal?: AbortSignal,
): Promise<ReadIndexResult | null> {
  let content: Uint8Array;
  let file: RecordFingerprint | undefined;
  try {
    const peeked = await readRunIndexHeader(workflowRunsDir, path);
    if (peeked && peeked.version !== INDEX_SCHEMA_VERSION) {
      return { entries: {}, version: peeked.version };
    }
    const before = await statRecord(path);
    content = await Deno.readFile(path);
    const after = await statRecord(path);
    if (before && after && fingerprintMatches(before, after)) file = after;
  } catch {
    return null;
  }
  // The file may have been replaced since its header was read.
  const { header, bodyStart } = headerInBytes(content);
  if (header.version !== INDEX_SCHEMA_VERSION) {
    return { entries: {}, version: header.version };
  }
  const entries: WorkflowRunIndex = {};
  const decoder = new TextDecoder();
  let damaged = false;
  let decodedTo = bodyStart;
  let chunk: string[] = [];
  let next = 0;
  const more = () => next < chunk.length || decodedTo < content.length;
  const parseNext = () => {
    if (next === chunk.length) {
      const end = chunkEnd(content, decodedTo);
      try {
        chunk = decoder.decode(content.subarray(decodedTo, end)).split("\n");
      } catch {
        chunk = [];
        damaged = true;
      }
      next = 0;
      decodedTo = end;
      return;
    }
    const line = chunk[next++];
    if (line.length === 0) return;
    if (!applyLine(entries, line)) damaged = true;
  };
  await inTimeSlices(
    more,
    (until) => {
      do {
        parseNext();
      } while (more() && performance.now() < until);
    },
    signal,
  );
  if (damaged) return { entries, version: INDEX_SCHEMA_VERSION, damaged };
  const position = file && positionAtEnd(file, content, bodyStart);
  return {
    entries,
    version: INDEX_SCHEMA_VERSION,
    ...(position ? { position } : {}),
  };
}

function positionAtEnd(
  file: RecordFingerprint,
  content: Uint8Array,
  bodyStart: number,
): RunIndexPosition | undefined {
  if (file.size !== content.length || content.at(-1) !== NEWLINE) {
    return undefined;
  }
  return {
    file,
    offset: content.length,
    header: content.slice(0, bodyStart),
    anchor: content.slice(-ANCHOR_BYTES),
  };
}

/**
 * the changes appended since position, or null when the file must be read whole:
 * it was replaced, shrank, grew too far, or holds a line that is not a change. A
 * line still being appended is left for the next read
 */
export async function readRunIndexTail(
  workflowRunsDir: string,
  position: RunIndexPosition,
): Promise<RunIndexTail | null> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(getIndexPath(workflowRunsDir), { read: true });
  } catch {
    return null;
  }
  try {
    const current = fingerprintOf(await file.stat());
    if (current === undefined || current.ino !== position.file.ino) return null;
    const unchanged = fingerprintMatches(position.file, current);
    if (!unchanged && current.size <= position.file.size) return null;
    const { offset, header, anchor } = position;
    if (current.size - offset > NDJSON_CHUNK_BYTES) return null;
    if (
      !sameBytes(await readAt(file, 0, header.length), header) ||
      !sameBytes(
        await readAt(file, offset - anchor.length, anchor.length),
        anchor,
      )
    ) return null;

    const tail = await readAt(file, offset, current.size - offset);
    const complete = tail.subarray(0, tail.lastIndexOf(NEWLINE) + 1);
    const lines: RunIndexLine[] = [];
    for (const text of new TextDecoder().decode(complete).split("\n")) {
      if (text.length === 0) continue;
      const line = parseLine(text);
      if (line === undefined) return null;
      lines.push(line);
    }
    return {
      lines,
      position: {
        file: current,
        offset: offset + complete.length,
        header,
        anchor: lastBytes(anchor, complete),
      },
    };
  } catch {
    return null;
  } finally {
    file.close();
  }
}

/** shorter than length when the file ends first */
async function readAt(
  file: Deno.FsFile,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  await file.seek(offset, Deno.SeekMode.Start);
  const buffer = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const read = await file.read(buffer.subarray(filled));
    if (read === null) break;
    filled += read;
  }
  return buffer.subarray(0, filled);
}

function lastBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);
  return joined.slice(-ANCHOR_BYTES);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function headerLine(compactedBytes: number): string {
  return `${
    JSON.stringify({ version: INDEX_SCHEMA_VERSION, compactedBytes })
  }\n`;
}

async function linesText(lines: readonly RunIndexLine[]): Promise<string> {
  let text = "";
  let next = 0;
  await inTimeSlices(
    () => next < lines.length,
    (until) => {
      do {
        text += `${JSON.stringify(lines[next++])}\n`;
      } while (next < lines.length && performance.now() < until);
    },
  );
  return text;
}

/** the compacted form: one line per run, replacing the file whole */
export async function writeRunIndex(
  workflowRunsDir: string,
  index: WorkflowRunIndex,
): Promise<void> {
  const body = await linesText(
    Object.entries(index).map(([id, entry]) => ({ id, entry })),
  );
  await atomicWriteTextFile(
    getIndexPath(workflowRunsDir),
    headerLine(utf8.encode(body).length) + body,
  );
  // written whole from entries checked against their records
  await Deno.remove(join(workflowRunsDir, RUNS_INDEX_REPAIR_FILENAME)).catch(
    (error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    },
  );
}

async function endsWithNewline(path: string): Promise<boolean> {
  const file = await Deno.open(path, { read: true });
  try {
    if ((await file.stat()).size === 0) return true;
    await file.seek(-1, Deno.SeekMode.End);
    const last = new Uint8Array(1);
    await file.read(last);
    return last[0] === 10;
  } finally {
    file.close();
  }
}

export type AppendResult =
  | { kind: "appended"; size: number; compactedBytes: number }
  | { kind: "absent" }
  | { kind: "stale" };

/**
 * one write per call, so a run's change costs its own line whatever the
 * history; an index of another version is left for the caller to remove
 */
export async function appendRunIndexLines(
  workflowRunsDir: string,
  lines: readonly RunIndexLine[],
  options: { create: boolean },
): Promise<AppendResult> {
  const path = getIndexPath(workflowRunsDir);
  const header = await readRunIndexHeader(workflowRunsDir);
  if (header === null) {
    if (!options.create) return { kind: "absent" };
    // a parked index is repaired, new runs and all, on its next read
    const parked = await Deno.lstat(
      join(workflowRunsDir, RUNS_INDEX_REPAIR_FILENAME),
    ).then(() => true, () => false);
    if (parked) return { kind: "absent" };
    const body = await linesText(lines);
    const bytes = utf8.encode(body).length;
    await atomicWriteTextFile(path, headerLine(bytes) + body);
    return {
      kind: "appended",
      size: (await Deno.stat(path)).size,
      compactedBytes: bytes,
    };
  }
  if (header.version !== INDEX_SCHEMA_VERSION) return { kind: "stale" };
  // a torn tail would otherwise swallow this run's line along with it
  const lead = await endsWithNewline(path) ? "" : "\n";
  await Deno.writeTextFile(path, lead + await linesText(lines), {
    append: true,
  });
  return {
    kind: "appended",
    size: (await Deno.stat(path)).size,
    compactedBytes: header.compactedBytes,
  };
}

export function needsCompaction(
  result: { size: number; compactedBytes: number },
): boolean {
  return result.size >
    Math.max(INDEX_COMPACTION_FLOOR_BYTES, 2 * result.compactedBytes);
}

/**
 * runs inside the index queue; a damaged index is left for the repair pass,
 * which checks its entries against their records before writing
 */
export async function compactRunIndex(workflowRunsDir: string): Promise<void> {
  const result = await readRunIndex(workflowRunsDir);
  if (!result || result.version !== INDEX_SCHEMA_VERSION || result.damaged) {
    return;
  }
  await writeRunIndex(workflowRunsDir, result.entries);
}

export async function deleteRunIndex(
  workflowRunsDir: string,
): Promise<void> {
  // a parked index goes too: the next read rebuilds from every record
  for (
    const path of [
      getIndexPath(workflowRunsDir),
      join(workflowRunsDir, RUNS_INDEX_REPAIR_FILENAME),
    ]
  ) {
    try {
      await Deno.remove(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

export function isYamlRunFile(entry: Deno.DirEntry): boolean {
  return entry.isFile && entry.name.startsWith(RUN_FILE_PREFIX) &&
    entry.name.endsWith(RUN_FILE_SUFFIX);
}

export function countYamlRunFiles(entries: Deno.DirEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (isYamlRunFile(entry)) count++;
  }
  return count;
}

/**
 * equal counts alone can hide a dropped line behind a save that landed between
 * the listing and the index read
 */
export function listsEveryRecord(
  entries: WorkflowRunIndex,
  dirEntries: Deno.DirEntry[],
): boolean {
  for (const entry of dirEntries) {
    if (!isYamlRunFile(entry)) continue;
    const runId = entry.name.slice(
      RUN_FILE_PREFIX.length,
      entry.name.length - RUN_FILE_SUFFIX.length,
    );
    if (!Object.hasOwn(entries, runId)) return false;
  }
  return true;
}

export async function listDirEntries(
  dir: string,
): Promise<Deno.DirEntry[]> {
  const entries: Deno.DirEntry[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      entries.push(entry);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  return entries;
}

export function isIndexStale(
  result: ReadIndexResult,
  yamlFileCount: number,
): boolean {
  return result.version !== INDEX_SCHEMA_VERSION ||
    result.damaged === true ||
    Object.keys(result.entries).length !== yamlFileCount;
}

const indexQueues = new Map<string, Promise<unknown>>();

/**
 * a pending repair may gain a reader only while it is still the tail: a writer
 * queued since must precede that reader's validation, even if its write
 * restores the record count
 */
export function indexQueueGeneration(
  workflowRunsDir: string,
): Promise<unknown> | undefined {
  return indexQueues.get(getIndexPath(resolve(workflowRunsDir)));
}

/**
 * the index is replaced by rename, so other processes are held off by a lock
 * on a file that never is; where the lock file cannot be made the index cannot
 * be replaced either, since its atomic write stages a file beside it
 */
async function withIndexFileLock<T>(
  workflowRunsDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  let lock: Deno.FsFile | undefined;
  try {
    lock = await acquireIndexFileLock(workflowRunsDir);
  } catch (error) {
    const logger = getSwampLogger(["workflow-runs", "index"]);
    if (cannotWriteHere(error)) {
      logger
        .debug`Changing the run index of ${workflowRunsDir} without its lock: ${error}`;
    } else {
      logger
        .warn`Changing the run index of ${workflowRunsDir} without its lock, so a change another process makes to it meanwhile may be lost until the index is next repaired: ${error}`;
    }
  }
  try {
    return await fn();
  } finally {
    lock?.close();
  }
}

function cannotWriteHere(error: unknown): boolean {
  return error instanceof Deno.errors.PermissionDenied ||
    error instanceof Deno.errors.NotADirectory ||
    // only the recursive mkdir raises it, for a file on the path; the lock opens without createNew
    error instanceof Deno.errors.AlreadyExists ||
    error instanceof Deno.errors.NotCapable ||
    (typeof error === "object" && error !== null && "code" in error &&
      error.code === "EROFS");
}

const LOCK_ATTEMPTS = 5;

/**
 * its holder may remove the lock file, so a lock is held only once its path
 * still names the file locked; a waiter on a removed file tries a new one
 */
async function acquireIndexFileLock(
  workflowRunsDir: string,
): Promise<Deno.FsFile> {
  const path = join(workflowRunsDir, RUNS_INDEX_LOCK_FILENAME);
  for (let attempt = 1;; attempt++) {
    const lock = await openLockFile(workflowRunsDir, path);
    if (lock !== null) {
      try {
        await lock.lock(true);
        if (await namesFile(path, lock)) return lock;
      } catch (error) {
        lock.close();
        throw error;
      }
      lock.close();
    }
    if (attempt === LOCK_ATTEMPTS) {
      throw markErrorPaths(
        new Error(`the lock file ${path} kept being removed or replaced`),
        [path],
      );
    }
  }
}

/** null when the directory went between its creation and the open */
async function openLockFile(
  workflowRunsDir: string,
  path: string,
): Promise<Deno.FsFile | null> {
  try {
    await Deno.mkdir(workflowRunsDir, { recursive: true });
    return await Deno.open(path, { read: true, write: true, create: true });
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
    // a lock file another user made can still be locked through a read handle
    try {
      return await Deno.open(path, { read: true });
    } catch {
      throw error;
    }
  }
}

/**
 * a file index is unique within a volume; where there is none, a file made
 * since shows a new creation time
 */
async function namesFile(path: string, file: Deno.FsFile): Promise<boolean> {
  const held = await file.stat();
  let named: Deno.FileInfo;
  try {
    named = await Deno.stat(path);
  } catch (error) {
    // Windows refuses to stat a removed file whose name waits on other handles
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.PermissionDenied
    ) return false;
    throw error;
  }
  if (named.dev !== held.dev) return false;
  if (held.ino !== null && named.ino !== null) return named.ino === held.ino;
  return named.birthtime?.getTime() === held.birthtime?.getTime();
}

/** false where a queued change could only make the directory and lock file */
export async function runIndexFilesExist(
  workflowRunsDir: string,
): Promise<boolean> {
  for (const name of [RUNS_INDEX_FILENAME, RUNS_INDEX_LOCK_FILENAME]) {
    try {
      await Deno.lstat(join(workflowRunsDir, name));
      return true;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) return true;
    }
  }
  return false;
}

/**
 * runs inside the index queue, for a directory left with no runs: the lock file
 * goes with the index, removed by its holder
 */
export async function removeRunIndexFiles(
  workflowRunsDir: string,
): Promise<void> {
  await deleteRunIndex(workflowRunsDir);
  try {
    await Deno.remove(join(workflowRunsDir, RUNS_INDEX_LOCK_FILENAME));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/**
 * serializes read-modify-write of an index per directory, in this process by
 * queue and across processes by file lock; a failed fn does not hold up later
 * ones, and fn must not queue on the same directory
 */
export async function withIndexQueue<T>(
  workflowRunsDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = getIndexPath(resolve(workflowRunsDir));
  // A queued tail never rejects, so `fn` runs whatever happened before it.
  const run = (indexQueues.get(key) ?? Promise.resolve()).then(() =>
    withIndexFileLock(workflowRunsDir, fn)
  );
  const tail = run.then(() => {}, () => {});
  indexQueues.set(key, tail);
  try {
    return await run;
  } finally {
    if (indexQueues.get(key) === tail) indexQueues.delete(key);
  }
}

export function fingerprintOf(
  info: Deno.FileInfo,
): RecordFingerprint | undefined {
  if (!info.mtime) return undefined;
  return {
    mtimeMs: info.mtime.getTime(),
    size: info.size,
    ...(info.ctime ? { ctimeMs: info.ctime.getTime() } : {}),
    ...(typeof info.ino === "number" ? { ino: info.ino } : {}),
  };
}

export async function statRecord(
  path: string,
): Promise<RecordFingerprint | undefined | null> {
  let info: Deno.FileInfo;
  try {
    info = await Deno.stat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  return fingerprintOf(info);
}

/** the index is not trusted, so anything that is not a fingerprint never matches */
export function fingerprintMatches(
  stored: unknown,
  current: RecordFingerprint,
): boolean {
  if (typeof stored !== "object" || stored === null) return false;
  const fields = stored as Record<string, unknown>;
  return fields.mtimeMs === current.mtimeMs &&
    fields.size === current.size &&
    fields.ctimeMs === current.ctimeMs &&
    fields.ino === current.ino;
}
