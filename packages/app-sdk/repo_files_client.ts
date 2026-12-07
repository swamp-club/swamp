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

import type { SwampClient } from "../client/client.ts";
import type {
  FileListData,
  FileListReply,
  FileReadData,
  FileReadPayload,
  FileReadReply,
} from "../client/protocol.ts";

interface RepoFileFacts {
  readonly path: string;
  readonly size: number;
  readonly mtime: string | null;
  /** sha-256 of the bytes, in hex; pass it back as `ifDigest` to poll. */
  readonly digest: string;
}

export interface RepoTextFile extends RepoFileFacts {
  readonly kind: "text";
  readonly text: string;
}

export interface RepoBytesFile extends RepoFileFacts {
  readonly kind: "bytes";
  readonly bytes: Uint8Array;
}

/** `ifDigest` matched: the file is as it was, and no content was sent. */
export interface RepoFileUnchanged extends RepoFileFacts {
  readonly kind: "unchanged";
}

export type RepoFile = RepoTextFile | RepoBytesFile | RepoFileUnchanged;

export interface ReadRepoFileOptions {
  /** "text" (the default) must be UTF-8; "bytes" suits fonts and images. */
  readonly as?: "text" | "bytes";
  readonly ifDigest?: string;
}

// atob, not Uint8Array.fromBase64, which older browsers lack
function fromBase64(content: string): Uint8Array {
  const binary = atob(content);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function toRepoFile(data: FileReadData): RepoFile {
  const facts = {
    path: data.path,
    size: data.size,
    mtime: data.mtime,
    digest: data.digest,
  };
  if (data.unchanged) return { kind: "unchanged", ...facts };
  if (data.encoding === "bytes") {
    return { kind: "bytes", ...facts, bytes: fromBase64(data.content ?? "") };
  }
  return { kind: "text", ...facts, text: data.content ?? "" };
}

/**
 * Reads a repository file a `files:` pattern matches. Refusals reject with a
 * SwampClientError: `app_capability_denied`, `file_refused`,
 * `file_not_found`, `file_too_large` or `file_not_text`.
 */
export function readRepoFile(
  client: SwampClient,
  path: string,
  options?: { readonly as?: "text"; readonly ifDigest?: undefined },
): Promise<RepoTextFile>;
export function readRepoFile(
  client: SwampClient,
  path: string,
  options: { readonly as: "bytes"; readonly ifDigest?: undefined },
): Promise<RepoBytesFile>;
export function readRepoFile(
  client: SwampClient,
  path: string,
  options: ReadRepoFileOptions,
): Promise<RepoFile>;
export async function readRepoFile(
  client: SwampClient,
  path: string,
  options: ReadRepoFileOptions = {},
): Promise<RepoFile> {
  const payload: FileReadPayload = { path };
  if (options.as !== undefined) payload.encoding = options.as;
  if (options.ifDigest !== undefined) payload.ifDigest = options.ifDigest;
  const reply = await client.request<FileReadReply>(
    "file.read",
    payload as unknown as Record<string, unknown>,
  );
  return toRepoFile(reply.data);
}

/** Lists the files the app's own patterns match, or only the ones named. */
export async function listRepoFiles(
  client: SwampClient,
  options: { readonly patterns?: readonly string[] } = {},
): Promise<FileListData> {
  const reply = await client.request<FileListReply>(
    "file.list",
    options.patterns === undefined ? {} : { patterns: [...options.patterns] },
  );
  return reply.data;
}
