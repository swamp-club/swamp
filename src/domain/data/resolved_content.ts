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

import { getLogger } from "@logtape/logtape";
import type { ModelType } from "../models/model_type.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import {
  ContentRefError,
  type ContentRefReader,
  type ContentRefSyncReader,
  isContentRef,
  type ResolvedLog,
  resolveLog,
  resolveLogSync,
  STORED_LOG_MARKER,
} from "./log_content_ref.ts";

const logger = getLogger(["swamp", "data", "content-ref"]);

const MARKER_BYTES = new TextEncoder().encode(STORED_LOG_MARKER);

/**
 * the tag decides; the marker only spares every other read a metadata lookup,
 * since a log whose stored bytes lack it has no reference line to resolve
 */
function startsWithMarker(stored: Uint8Array): boolean {
  if (stored.length < MARKER_BYTES.length) return false;
  for (let i = 0; i < MARKER_BYTES.length; i++) {
    if (stored[i] !== MARKER_BYTES[i]) return false;
  }
  return true;
}

export interface StoredVersion {
  readonly type: ModelType;
  readonly modelId: string;
  readonly dataName: string;
  readonly version: number;
}

/** the resolution of a stored version, or undefined when it references nothing */
export function resolveIfReferenced(
  at: StoredVersion,
  tags: Record<string, string>,
  stored: Uint8Array,
  repo: ContentRefReader,
): Promise<ResolvedLog | undefined> {
  if (!startsWithMarker(stored) || !isContentRef(tags)) {
    return Promise.resolve(undefined);
  }
  return resolveLog(
    { type: at.type, modelId: at.modelId, tags, stored },
    repo,
  );
}

type TagReader = Pick<UnifiedDataRepository, "findByName">;
type SyncTagReader = Pick<UnifiedDataRepository, "findByNameSync">;

async function referencedResolution(
  at: StoredVersion,
  stored: Uint8Array,
  repo: ContentRefReader & TagReader,
): Promise<ResolvedLog | undefined> {
  if (!startsWithMarker(stored)) return undefined;
  const data = await repo.findByName(
    at.type,
    at.modelId,
    at.dataName,
    at.version,
  );
  if (data === null) return undefined;
  return await resolveIfReferenced(at, data.tags, stored, repo);
}

/** what a reader sees of a stored version: a referenced log resolved, else the stored bytes */
export async function readableContent(
  at: StoredVersion,
  stored: Uint8Array | null,
  repo: ContentRefReader & TagReader,
): Promise<Uint8Array | null> {
  if (stored === null) return null;
  const resolved = await referencedResolution(at, stored, repo);
  if (resolved === undefined) return stored;
  return await new Response(resolved.stream()).bytes();
}

export function readableContentSync(
  at: StoredVersion,
  stored: Uint8Array | null,
  repo: ContentRefSyncReader & SyncTagReader,
): Uint8Array | null {
  if (stored === null || !startsWithMarker(stored)) return stored;
  const data = repo.findByNameSync(
    at.type,
    at.modelId,
    at.dataName,
    at.version,
  );
  if (data === null || !isContentRef(data.tags)) return stored;
  return resolveLogSync(
    { type: at.type, modelId: at.modelId, tags: data.tags, stored },
    repo,
  );
}

/**
 * passes an unreferenced version through as it streams; a referenced log is
 * small, so it is held whole while its result is found and checked
 */
export async function* readableStream(
  at: StoredVersion,
  stored: AsyncIterable<Uint8Array>,
  repo: ContentRefReader & TagReader,
): AsyncIterable<Uint8Array> {
  const iterator = stored[Symbol.asyncIterator]();
  let whole: Uint8Array;
  // a reader that stops early still closes the stored file
  try {
    const head: Uint8Array[] = [];
    let headBytes = 0;
    let done = false;
    while (headBytes < MARKER_BYTES.length) {
      const next = await iterator.next();
      if (next.done) {
        done = true;
        break;
      }
      head.push(next.value);
      headBytes += next.value.byteLength;
    }
    const opening = concat(head);
    if (!startsWithMarker(opening)) {
      if (opening.byteLength > 0) yield opening;
      while (!done) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
      return;
    }
    const rest: Uint8Array[] = [opening];
    while (!done) {
      const next = await iterator.next();
      if (next.done) break;
      rest.push(next.value);
    }
    whole = concat(rest);
  } finally {
    await iterator.return?.();
  }
  const resolved = await referencedResolution(at, whole, repo);
  if (resolved === undefined) {
    yield whole;
    return;
  }
  yield* resolved.stream();
}

/** the first maxBytes of what readableContent returns, never resolving more than it needs */
export async function readablePrefix(
  at: StoredVersion,
  storedPrefix: Uint8Array | null,
  maxBytes: number,
  readStored: () => Promise<Uint8Array | null>,
  repo: ContentRefReader & TagReader,
): Promise<Uint8Array | null> {
  if (storedPrefix === null || !startsWithMarker(storedPrefix)) {
    return storedPrefix?.subarray(0, maxBytes) ?? null;
  }
  const stored = await readStored();
  if (stored === null) return null;
  const resolved = await referencedResolution(at, stored, repo);
  if (resolved === undefined) return stored.subarray(0, maxBytes);
  const out = new Uint8Array(Math.min(maxBytes, resolved.size));
  let filled = 0;
  const reader = resolved.stream().getReader();
  try {
    while (filled < out.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, out.length - filled);
      out.set(value.subarray(0, take), filled);
      filled += take;
    }
  } finally {
    await reader.cancel();
  }
  return out.subarray(0, filled);
}

/**
 * for a read over many records: an orphaned or refused log shows its stored
 * pointer text with a warning, so one log never fails the whole read
 */
export async function readableOrStored(
  at: StoredVersion,
  read: () => Promise<Uint8Array | null>,
  readStored: () => Promise<Uint8Array | null>,
): Promise<Uint8Array | null> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof ContentRefError)) throw error;
    warnDegraded(at, error);
    return await readStored();
  }
}

export function readableOrStoredSync(
  at: StoredVersion,
  read: () => Uint8Array | null,
  readStored: () => Uint8Array | null,
): Uint8Array | null {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof ContentRefError)) throw error;
    warnDegraded(at, error);
    return readStored();
  }
}

function warnDegraded(at: StoredVersion, error: ContentRefError): void {
  logger
    .warn`Showing the stored pointer for ${at.dataName} v${at.version} of behavior ${at.modelId}: ${error.message}`;
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
