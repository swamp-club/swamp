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

import { createHash } from "node:crypto";
import { join } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import type { TypedChange } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import type { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { dataNameOfKey } from "../../domain/datastore_v3/recovery_scope.ts";
import { ModelChanges } from "../../domain/datastore_v3/repository_changes.ts";
import {
  type DataMetadata,
  DataMetadataSchema,
} from "../../domain/data/data_metadata.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { dataVersionSource } from "../persistence/data_version_source.ts";

export interface FinishedName {
  readonly name: string;
  readonly changes: ModelChanges;
  readonly versions: readonly number[];
  readonly keys: readonly string[];
}

/** by data name, so one refused name never takes another's versions with it */
export function finishedNames(keys: readonly string[]): FinishedName[] {
  const names = new Map<
    string,
    { name: string; changes: ModelChanges; versions: number[]; keys: string[] }
  >();
  for (const key of keys) {
    const found = dataNameOfKey(key);
    if (found === undefined) continue;
    const version = Number(key.split("/").at(-2));
    if (!Number.isSafeInteger(version) || version < 1) continue;
    const id = `${found.type}\0${found.modelId}\0${found.name}`;
    let entry = names.get(id);
    if (entry === undefined) {
      entry = {
        name: found.name,
        changes: new ModelChanges(
          ModelType.create(found.type),
          found.modelId,
        ),
        versions: [],
        keys: [],
      };
      names.set(id, entry);
    }
    entry.versions.push(version);
    entry.keys.push(key);
  }
  return [...names.values()].map((entry) => ({
    ...entry,
    versions: entry.versions.sort((a, b) => a - b),
  }));
}

/**
 * a version at or below the committed high-water mark was committed or its
 * number taken, so committing it could bring back one deleted since; it is left
 * out, as is one whose files are gone
 */
export async function finishedNameChanges(
  cacheRoot: string,
  { name, changes, versions }: FinishedName,
  highWater: number,
): Promise<{ changes: TypedChange[]; versions: number }> {
  const fileOf = (key: RecordKey) =>
    join(cacheRoot, ...key.toString().split("/"));
  const why = { kind: "data.save" } as const;
  const landing: TypedChange[] = [];
  const found = new Set<number>();
  let newest = 0;
  for (const version of versions) {
    if (version <= highWater) continue;
    const metadataKey = changes.dataKey(name, version, "metadata.yaml");
    try {
      const metadataBytes = await Deno.readFile(fileOf(metadataKey));
      const metadata = metadataOf(metadataBytes);
      if (metadata === undefined) continue;
      const rawPath = fileOf(changes.dataKey(name, version, "raw"));
      if (!await isWhole(rawPath, metadata)) continue;
      const raw = await dataVersionSource(rawPath, metadata);
      const written = changes.writeVersion(why, {
        name,
        version,
        metadata,
        metadataBytes,
        raw: raw.content,
        ...(raw.access === undefined ? {} : { rawAccess: raw.access }),
      });
      for (const change of written) landing.push(change);
      found.add(version);
      newest = version;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  if (landing.length === 0) return { changes: [], versions: 0 };
  try {
    const marker = await Deno.readTextFile(fileOf(changes.latestKey(name)));
    const marked = Number(marker.trim());
    // the marker may name a newer version left out as damaged
    const latest = found.has(marked) ? marked : newest;
    if (marked >= latest) {
      const bytes = new TextEncoder().encode(String(latest));
      landing.push(changes.latestPut(why, name, latest, bytes));
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return { changes: landing, versions: found.size };
}

/** undefined for damaged metadata, which must not fail every later recovery */
function metadataOf(bytes: Uint8Array): DataMetadata | undefined {
  let parsed: unknown;
  try {
    parsed = parseYaml(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  return DataMetadataSchema.safeParse(parsed).data;
}

/**
 * an append the kill cut off leaves content its metadata does not describe; a
 * finished one records the size alone
 */
async function isWhole(
  path: string,
  recorded: DataMetadata,
): Promise<boolean> {
  if ((await Deno.stat(path)).size !== recorded.size) return false;
  if (recorded.checksum === undefined) return true;
  const hash = createHash("sha256");
  for await (const chunk of (await Deno.open(path)).readable) {
    hash.update(chunk);
  }
  return hash.digest("hex") === recorded.checksum;
}
