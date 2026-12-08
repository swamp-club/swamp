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

import { basename, dirname, join } from "@std/path";
import type { WrittenVersion } from "../../domain/datastore/datastore_sync_service.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import type { RunHolder } from "./run_marker_store.ts";

export interface PendingPublish {
  readonly file: string;
  readonly versions: readonly WrittenVersion[];
  /** absent for a run that deferred its publish, which holds no lock */
  readonly holder?: RunHolder;
}

/**
 * beside the cache, never in it, so no push walks it and no pull replaces it;
 * one file per deferred run so concurrent runs never write the same file
 */
export function pendingPublishDir(cachePath: string): string {
  return join(dirname(cachePath), `${basename(cachePath)}.pending-publish`);
}

/** the record's file name, not its path */
export async function recordPendingPublish(
  cachePath: string,
  written: readonly WrittenVersion[],
  holder?: RunHolder,
): Promise<string | undefined> {
  if (written.length === 0) return undefined;
  const dir = pendingPublishDir(cachePath);
  await Deno.mkdir(dir, { recursive: true });
  const versions = written.map((w) => ({
    modelType: w.modelType,
    modelId: w.modelId,
    dataName: w.dataName,
    version: w.version,
    ...(w.dataId === undefined ? {} : { dataId: w.dataId }),
  }));
  const file = `${crypto.randomUUID()}.json`;
  await atomicWriteTextFile(
    join(dir, file),
    JSON.stringify(holder === undefined ? { versions } : { versions, holder }),
  );
  return file;
}

/**
 * every record when no models are given; a record that cannot be read or
 * parsed is skipped and kept
 */
export async function readPendingPublishes(
  cachePath: string,
  models?: ReadonlyArray<{ modelType: string; modelId: string }>,
): Promise<PendingPublish[]> {
  const logger = getSwampLogger(["datastore", "pending-publish"]);
  const keys = models === undefined
    ? undefined
    : new Set(models.map((m) => modelKey(m.modelType, m.modelId)));
  const dir = pendingPublishDir(cachePath);
  const records: PendingPublish[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!entry.isFile || !entry.name.endsWith(".json")) continue;
      let versions: WrittenVersion[];
      let holder: RunHolder | undefined;
      try {
        const raw = JSON.parse(
          await Deno.readTextFile(join(dir, entry.name)),
        );
        versions = parseVersions(raw);
        holder = parseHolder(raw);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        logger
          .debug`Skipping unreadable pending publish ${entry.name}: ${error}`;
        continue;
      }
      if (
        keys === undefined ||
        versions.some((v) => keys.has(modelKey(v.modelType, v.modelId)))
      ) {
        records.push({
          file: entry.name,
          versions,
          ...(holder === undefined ? {} : { holder }),
        });
      }
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  return records;
}

export async function removePendingPublishes(
  cachePath: string,
  files: readonly string[],
): Promise<void> {
  const dir = pendingPublishDir(cachePath);
  for (const file of files) {
    try {
      await Deno.remove(join(dir, file));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

function modelKey(modelType: string, modelId: string): string {
  return JSON.stringify([modelType, modelId]);
}

function parseVersions(raw: unknown): WrittenVersion[] {
  const list = (raw as { versions?: unknown } | null)?.versions;
  if (!Array.isArray(list)) throw new Error("no versions array");
  return list.map((v) => {
    const entry = v as Record<string, unknown>;
    if (
      typeof entry.modelType !== "string" ||
      typeof entry.modelId !== "string" ||
      typeof entry.dataName !== "string" ||
      !Number.isInteger(entry.version) ||
      (entry.dataId !== undefined && typeof entry.dataId !== "string")
    ) {
      throw new Error("malformed version");
    }
    return {
      modelType: entry.modelType,
      modelId: entry.modelId,
      dataName: entry.dataName,
      version: entry.version as number,
      ...(entry.dataId === undefined ? {} : { dataId: entry.dataId }),
    };
  });
}

function parseHolder(raw: unknown): RunHolder | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const h = (raw as Record<string, unknown>).holder;
  if (h === null || typeof h !== "object") return undefined;
  const r = h as Record<string, unknown>;
  if (typeof r.pid !== "number" || typeof r.host !== "string") return undefined;
  return {
    pid: r.pid,
    host: r.host,
    ...(typeof r.nonce === "string" ? { nonce: r.nonce } : {}),
  };
}
