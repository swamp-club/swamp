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
import { getSwampLogger } from "../logging/logger.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";

/** the run that wrote a marker or record, and the lock nonce it held */
export interface RunHolder {
  readonly pid: number;
  /** processHostIdentity, so containers sharing a hostname are told apart */
  readonly host: string;
  readonly nonce?: string;
}

/** a behavior a run on this checkout locked and has not confirmed publishing */
export interface RunMarker {
  readonly file: string;
  readonly modelType: string;
  readonly modelId: string;
  readonly pid: number;
  /** processHostIdentity, so containers sharing a hostname are told apart */
  readonly host: string;
  /** the behavior lock's nonce while the run holds it */
  readonly nonce?: string;
  /** the run tried to push and did not confirm it */
  readonly abandoned: boolean;
}

/** beside the cache, never in it, so no push walks it and no pull replaces it */
export function runMarkerDir(cachePath: string): string {
  return join(dirname(cachePath), `${basename(cachePath)}.runs`);
}

export async function writeRunMarker(
  cachePath: string,
  marker: Omit<RunMarker, "file" | "abandoned">,
): Promise<string> {
  const dir = runMarkerDir(cachePath);
  await Deno.mkdir(dir, { recursive: true });
  const file = `${crypto.randomUUID()}.json`;
  await atomicWriteTextFile(
    join(dir, file),
    JSON.stringify({ ...marker, abandoned: false }),
  );
  return file;
}

export async function abandonRunMarker(
  cachePath: string,
  marker: Omit<RunMarker, "abandoned">,
): Promise<void> {
  const { file, ...rest } = marker;
  await atomicWriteTextFile(
    join(runMarkerDir(cachePath), file),
    JSON.stringify({ ...rest, abandoned: true }),
  );
}

/** a marker that cannot be read or parsed is skipped and kept */
export async function readRunMarkers(cachePath: string): Promise<RunMarker[]> {
  const logger = getSwampLogger(["datastore", "run-marker"]);
  const markers: RunMarker[] = [];
  try {
    for await (const entry of Deno.readDir(runMarkerDir(cachePath))) {
      if (!entry.isFile || !entry.name.endsWith(".json")) continue;
      try {
        const raw = JSON.parse(
          await Deno.readTextFile(join(runMarkerDir(cachePath), entry.name)),
        );
        const marker = parseMarker(entry.name, raw);
        if (marker !== undefined) markers.push(marker);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        logger.debug`Skipping unreadable run marker ${entry.name}: ${error}`;
      }
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  return markers;
}

export async function removeRunMarkers(
  cachePath: string,
  files: readonly string[],
): Promise<void> {
  for (const file of files) {
    try {
      await Deno.remove(join(runMarkerDir(cachePath), file));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

function parseMarker(file: string, raw: unknown): RunMarker | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.modelType !== "string" || typeof r.modelId !== "string" ||
    typeof r.pid !== "number" || typeof r.host !== "string"
  ) {
    return undefined;
  }
  return {
    file,
    modelType: r.modelType,
    modelId: r.modelId,
    pid: r.pid,
    host: r.host,
    ...(typeof r.nonce === "string" ? { nonce: r.nonce } : {}),
    abandoned: r.abandoned === true,
  };
}
