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

import type { ModelType } from "../models/model_type.ts";
import {
  ContentRefError,
  digestStream,
  readRef,
  resolveLog,
} from "./log_content_ref.ts";
import type {
  ResolvedCopyStore,
  UnifiedDataRepository,
} from "./repositories.ts";

export type ReadablePathReader = Pick<
  UnifiedDataRepository,
  | "findByName"
  | "listVersions"
  | "streamStored"
  | "getStoredContent"
  | "ensureContentLocal"
>;

/**
 * the stored path for content with no reference; for a referenced log the
 * resolved copy, written to the store on first use. A failed resolve throws
 * ContentRefError
 */
export async function materialiseReadablePath(
  repo: ReadablePathReader,
  store: ResolvedCopyStore,
  type: ModelType,
  modelId: string,
  dataName: string,
  version: number,
  storedPath: string,
): Promise<string> {
  const data = await repo.findByName(type, modelId, dataName, version);
  if (data === null) return storedPath;
  const ref = readRef(data.tags);
  if (ref === undefined) return storedPath;
  const storedChecksum = data.checksum ??
    (await digestStream(
      ReadableStream.from(
        repo.streamStored(type, modelId, dataName, data.version),
      ),
    )).sha256;
  const key = {
    modelType: type.normalized,
    modelId,
    logDataId: data.id,
    logVersion: data.version,
    storedChecksum,
    resultSha256: ref.sha256,
  };
  // the owner, sensitivity and presence checks run on every read, so a copy
  // never outlives its result or answers a read the reference refuses
  let resolved;
  try {
    const stored = await repo.getStoredContent(
      type,
      modelId,
      dataName,
      data.version,
    );
    if (stored === null) {
      throw new ContentRefError(
        "missing",
        `the log ${dataName} v${data.version} is no longer stored`,
        ref,
      );
    }
    resolved = await resolveLog(
      { type, modelId, tags: data.tags, stored },
      repo,
    );
  } catch (error) {
    if (error instanceof ContentRefError) await store.remove(key);
    throw error;
  }
  const existing = await store.lookup(key);
  if (existing !== null) return existing;
  return await store.put(key, resolved.stream(), {
    size: ref.logicalSize,
    sha256: ref.logicalSha256,
  });
}

/**
 * makes the result a referenced log reads local, so a synchronous resolver
 * finds it; a log without a reference, or one whose result is gone, is left
 * for the reader to report
 */
export async function ensureReferencedResultLocal(
  repo: ReadablePathReader,
  type: ModelType,
  modelId: string,
  log: {
    readonly name: string;
    readonly version: number;
    tags: Record<string, string>;
  },
): Promise<void> {
  let ref;
  try {
    ref = readRef(log.tags);
  } catch (error) {
    if (error instanceof ContentRefError) return;
    throw error;
  }
  if (ref === undefined) return;
  const stored = await repo.getStoredContent(
    type,
    modelId,
    log.name,
    log.version,
  );
  if (stored === null) return;
  let resultVersion: number;
  try {
    resultVersion = (await resolveLog(
      { type, modelId, tags: log.tags, stored },
      repo,
    )).resultVersion;
  } catch (error) {
    if (error instanceof ContentRefError) return;
    throw error;
  }
  await repo.ensureContentLocal(type, ref.modelId, ref.name, resultVersion);
}
