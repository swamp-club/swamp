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

import { isAbsolute, join, relative, SEPARATOR } from "@std/path";
import {
  checkRepoPath,
  excludedReason,
  FILE_LIST_MAX_ENTRIES,
  FILE_LIST_MAX_VISITED,
  FILE_READ_MAX_BYTES,
  FILES_MAX_PATTERNS,
  matchesAnyPattern,
  patternProblem,
  patternReachesBelow,
  patternRoot,
} from "@swamp-club/app-sdk/repo_files";

export type RepoFileEncoding = "text" | "bytes";

export interface RepoFileReadInput {
  readonly path: string;
  readonly encoding?: RepoFileEncoding;
  /** When it matches the file's digest, the reply carries no content. */
  readonly ifDigest?: string;
}

export interface RepoFileReadData {
  readonly path: string;
  readonly size: number;
  readonly mtime: string | null;
  /** sha-256 of the bytes, in hex. */
  readonly digest: string;
  readonly encoding: RepoFileEncoding;
  readonly unchanged: boolean;
  /** UTF-8 text, or base64 bytes; absent when unchanged. */
  readonly content?: string;
}

export interface RepoFileListEntry {
  readonly path: string;
  readonly size: number;
  readonly mtime: string | null;
}

export interface RepoFileListData {
  readonly files: readonly RepoFileListEntry[];
  readonly truncated: boolean;
}

export type RepoFileErrorCode =
  | "file_refused"
  | "file_not_found"
  | "file_too_large"
  | "file_not_text"
  | "invalid_request";

/** A refusal whose message is safe to show the caller: it names no host path. */
export class RepoFileError extends Error {
  constructor(readonly code: RepoFileErrorCode, message: string) {
    super(message);
    this.name = "RepoFileError";
  }
}

function toRepoRelative(rootReal: string, real: string): string | null {
  const rel = relative(rootReal, real);
  if (
    rel === "" || rel === ".." || rel.startsWith(`..${SEPARATOR}`) ||
    isAbsolute(rel)
  ) return null;
  return rel.split(SEPARATOR).join("/");
}

function isNotFound(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory;
}

/** the resolved target is checked again, so a symlink never reaches out or into .git */
async function resolveInside(
  rootReal: string,
  path: string,
): Promise<{ real: string; rel: string }> {
  let real: string;
  try {
    real = await Deno.realPath(join(rootReal, ...path.split("/")));
  } catch (error) {
    if (isNotFound(error)) {
      throw new RepoFileError("file_not_found", `${path} does not exist.`);
    }
    throw error;
  }
  const rel = toRepoRelative(rootReal, real);
  if (rel === null) {
    throw new RepoFileError(
      "file_refused",
      `${path} resolves outside the repository.`,
    );
  }
  const excluded = excludedReason(rel);
  if (excluded !== null) {
    throw new RepoFileError(
      "file_refused",
      `${path} resolves to a file that is never served. ${excluded}`,
    );
  }
  return { real, rel };
}

function checkedPath(path: unknown): string {
  const checked = checkRepoPath(path);
  if (!checked.ok) throw new RepoFileError("file_refused", checked.reason);
  const excluded = excludedReason(checked.path);
  if (excluded !== null) throw new RepoFileError("file_refused", excluded);
  return checked.path;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function readCapped(
  file: Deno.FsFile,
  size: number,
): Promise<Uint8Array<ArrayBuffer>> {
  // one byte past the stated size, so a file that grew since the stat is seen
  const buffer = new Uint8Array(size + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const read = await file.read(buffer.subarray(filled));
    if (read === null) break;
    filled += read;
  }
  return buffer.subarray(0, filled);
}

function tooLarge(path: string, size: number): RepoFileError {
  return new RepoFileError(
    "file_too_large",
    `${path} is ${size} bytes; a read is capped at ${FILE_READ_MAX_BYTES} bytes.`,
  );
}

export async function readRepoFile(
  repoDir: string,
  input: RepoFileReadInput,
): Promise<RepoFileReadData> {
  const path = checkedPath(input.path);
  const encoding = input.encoding ?? "text";
  const rootReal = await Deno.realPath(repoDir);
  const target = join(rootReal, ...path.split("/"));
  const { real } = await resolveInside(rootReal, path);
  // stat before opening: opening a FIFO would block until a writer came
  const before = await Deno.stat(real);
  if (!before.isFile) {
    throw new RepoFileError("file_refused", `${path} is not a regular file.`);
  }
  if (before.size > FILE_READ_MAX_BYTES) throw tooLarge(path, before.size);
  using file = await Deno.open(real, { read: true });
  const opened = await file.stat();
  const changed = () =>
    new RepoFileError(
      "file_refused",
      `${path} changed while it was being read.`,
    );
  // a folder swapped for a symlink after the first resolve resolves elsewhere now
  if (
    !opened.isFile || (await Deno.realPath(target)) !== real ||
    (before.ino !== null && opened.ino !== null &&
      (before.ino !== opened.ino || before.dev !== opened.dev))
  ) throw changed();
  if (opened.size > FILE_READ_MAX_BYTES) throw tooLarge(path, opened.size);
  const bytes = await readCapped(file, opened.size);
  if (bytes.length > opened.size) throw changed();
  const digest = await sha256Hex(bytes);
  const base = {
    path,
    size: bytes.length,
    mtime: opened.mtime?.toISOString() ?? null,
    digest,
    encoding,
  };
  if (input.ifDigest !== undefined && input.ifDigest === digest) {
    return { ...base, unchanged: true };
  }
  if (encoding === "bytes") {
    return { ...base, unchanged: false, content: bytes.toBase64() };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new RepoFileError(
      "file_not_text",
      `${path} is not UTF-8 text; read it with encoding: "bytes".`,
    );
  }
  return { ...base, unchanged: false, content: text };
}

function checkedPatterns(patterns: unknown): readonly string[] {
  if (
    !Array.isArray(patterns) || patterns.length === 0 ||
    patterns.length > FILES_MAX_PATTERNS
  ) {
    throw new RepoFileError(
      "invalid_request",
      `patterns must list 1 to ${FILES_MAX_PATTERNS} patterns.`,
    );
  }
  for (const pattern of patterns) {
    const problem = patternProblem(pattern);
    if (problem !== null) throw new RepoFileError("invalid_request", problem);
  }
  return [...new Set(patterns as string[])];
}

// a start folder reached through a symlink is skipped, as any symlinked folder is
async function isRealFolder(rootReal: string, rel: string): Promise<boolean> {
  let current = rootReal;
  for (const segment of rel === "" ? [] : rel.split("/")) {
    current = join(current, segment);
    try {
      const info = await Deno.lstat(current);
      if (info.isSymlink || !info.isDirectory) return false;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }
  return true;
}

function startFolders(patterns: readonly string[]): string[] {
  const roots = [...new Set(patterns.map(patternRoot))].sort();
  return roots.filter((root) =>
    !roots.some((other) =>
      other !== root && (other === "" || root.startsWith(`${other}/`))
    )
  );
}

/**
 * Never walks into an excluded or symlinked folder; a symlinked file is listed
 * only when its target is inside the repo and not excluded.
 */
export async function listRepoFiles(
  repoDir: string,
  input: { readonly patterns?: unknown },
): Promise<RepoFileListData> {
  const patterns = checkedPatterns(input.patterns);
  const rootReal = await Deno.realPath(repoDir);
  const files: RepoFileListEntry[] = [];
  let visited = 0;
  let truncated = false;
  const pending = startFolders(patterns)
    .filter((root) => root === "" || excludedReason(root) === null)
    .reverse();
  walk: while (pending.length > 0) {
    const dir = pending.pop()!;
    if (!(await isRealFolder(rootReal, dir))) continue;
    const entries: Deno.DirEntry[] = [];
    // stops at the visit cap while reading, so a huge folder is never held whole
    for await (
      const entry of Deno.readDir(
        dir === "" ? rootReal : join(rootReal, ...dir.split("/")),
      )
    ) {
      if (visited + entries.length >= FILE_LIST_MAX_VISITED) {
        truncated = true;
        break;
      }
      entries.push(entry);
    }
    // sorted, so a folder read in full is walked in the same order everywhere
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const subfolders: string[] = [];
    for (const entry of entries) {
      if (++visited > FILE_LIST_MAX_VISITED) {
        truncated = true;
        break walk;
      }
      const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (!checkRepoPath(rel).ok || excludedReason(rel) !== null) continue;
      if (entry.isDirectory) {
        if (patterns.some((p) => patternReachesBelow(rel, p))) {
          subfolders.push(rel);
        }
        continue;
      }
      if (!matchesAnyPattern(rel, patterns)) continue;
      const listed = await listedFile(rootReal, rel, entry);
      if (listed === null) continue;
      if (files.length >= FILE_LIST_MAX_ENTRIES) {
        truncated = true;
        break walk;
      }
      files.push(listed);
    }
    for (const sub of subfolders.reverse()) pending.push(sub);
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { files, truncated };
}

async function listedFile(
  rootReal: string,
  rel: string,
  entry: Deno.DirEntry,
): Promise<RepoFileListEntry | null> {
  try {
    const target = entry.isSymlink
      ? (await resolveInside(rootReal, rel)).real
      : join(rootReal, ...rel.split("/"));
    const info = entry.isSymlink
      ? await Deno.stat(target)
      : await Deno.lstat(target);
    if (!info.isFile) return null;
    return {
      path: rel,
      size: info.size,
      mtime: info.mtime?.toISOString() ?? null,
    };
  } catch (error) {
    if (error instanceof RepoFileError || isNotFound(error)) return null;
    throw error;
  }
}
