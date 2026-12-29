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
import { relative, SEPARATOR } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml } from "@std/yaml";
import { DataMetadataSchema } from "../../../domain/data/data_metadata.ts";
import type { V2NameView } from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import { parseLatestMarker } from "../../../domain/datastore/v2_index_damage.ts";
import { readLocalMarker } from "../../persistence/v2_index_damage_scan.ts";
import type {
  V2ExclusionReason,
  V2Fingerprint,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import type {
  DataNameKey,
  FileSystemUnifiedDataRepository,
} from "../../persistence/unified_data_repository.ts";

/** a file's bytes hashed, or undefined when the repository's path holds none */
async function sha256Of(path: string): Promise<string | undefined> {
  try {
    return createHash("sha256").update(await Deno.readFile(path)).digest(
      "hex",
    );
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/** the migration's legacy rule: the bytes parse as YAML the schema accepts */
function parsedMetadata(bytes: Uint8Array):
  | {
    name: string;
    version: number;
    checksum?: string;
    createdAt: string;
    tags: Record<string, string>;
  }
  | undefined {
  let parsed: unknown;
  try {
    parsed = parseYaml(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  const result = DataMetadataSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

async function readIfThere(path: string): Promise<Uint8Array | undefined> {
  try {
    return await Deno.readFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

async function fingerprintOf(
  path: string,
): Promise<V2Fingerprint | undefined> {
  try {
    const info = await Deno.lstat(path);
    return {
      size: info.size,
      mtimeMs: info.mtime?.getTime() ?? 0,
      ...(info.ctime ? { ctimeMs: info.ctime.getTime() } : {}),
      ...(info.ino !== null ? { ino: info.ino } : {}),
    };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

function sameFingerprint(
  now: V2Fingerprint,
  then: V2Fingerprint | undefined,
): boolean {
  return then !== undefined && now.size === then.size &&
    now.mtimeMs === then.mtimeMs && now.ctimeMs === then.ctimeMs &&
    now.ino === then.ino;
}

function isoOf(date: Date | string | undefined): string | undefined {
  if (date === undefined) return undefined;
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? String(date) : parsed.toISOString();
}

const SHA256 = /^[0-9a-f]{64}$/;

/** the versions v2's own catalog marks pending, keyed type, model, name, version */
export function v2PendingVersions(catalogPath: string): Set<string> {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(catalogPath, { readOnly: true });
  } catch (error) {
    if (error instanceof Error && /unable to open/i.test(error.message)) {
      return new Set();
    }
    throw error;
  }
  try {
    // a catalog an older swamp wrote, never opened since, predates pending
    // versions, so it holds none
    const columns = db.prepare("PRAGMA table_info(catalog)").all() as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === "is_pending")) {
      return new Set();
    }
    const rows = db.prepare(
      "SELECT type_normalized, model_id, data_name, version FROM catalog WHERE is_pending = 1",
    ).all() as {
      type_normalized: string;
      model_id: string;
      data_name: string;
      version: number;
    }[];
    return new Set(
      rows.map((row) =>
        pendingKey(
          row.type_normalized,
          row.model_id,
          row.data_name,
          row.version,
        )
      ),
    );
  } finally {
    db.close();
  }
}

export function pendingKey(
  type: string,
  modelId: string,
  name: string,
  version: number,
): string {
  return [type, modelId, name, String(version)].join("\0");
}

/** names read at once; each read waits on disk, not on this thread */
const NAMES_IN_FLIGHT = 16;

/** read through the v2 repository, never the migration's own walk */
export async function* v2NamesFromRepository(
  repository: FileSystemUnifiedDataRepository,
  datastoreRoot: string,
  pending: ReadonlySet<string>,
  signal: AbortSignal,
  /** the fingerprint the migration recorded for a path, if it recorded one */
  recorded: (path: string) => V2Fingerprint | undefined = () => undefined,
): AsyncIterable<V2NameView> {
  const relativeOf = (path: string) =>
    relative(datastoreRoot, path).split(SEPARATOR).join("/");
  const readName = async (key: DataNameKey): Promise<V2NameView> => {
    const { type, modelId, dataName } = key;
    // read by its number: without one, a renamed name answers its new name's latest
    const latest = await repository.ownLatestVersion(type, modelId, dataName)
      .then((own) =>
        own === null
          ? null
          : repository.findByName(type, modelId, dataName, own)
      )
      .catch(() => null);
    const versions = [];
    for (
      const version of await repository.listVersions(type, modelId, dataName)
    ) {
      const rawPath = repository.getContentPath(
        type,
        modelId,
        dataName,
        version,
      );
      const metadataPath = repository.getMetadataPath(
        type,
        modelId,
        dataName,
        version,
      );
      // read once: its hash, and the fields the schema accepts or refuses
      const metadataBytes = await readIfThere(metadataPath);
      const metadataSha256 = metadataBytes === undefined
        ? undefined
        : createHash("sha256").update(metadataBytes).digest("hex");
      const metadata = metadataBytes === undefined
        ? undefined
        : parsedMetadata(metadataBytes);
      // the metadata's checksum names the raw's bytes only while the raw is the
      // file the migration fingerprinted; anything else is hashed
      const rawFingerprint = await fingerprintOf(rawPath);
      const checksum = metadata?.checksum;
      const trusted = rawFingerprint !== undefined &&
        sameFingerprint(rawFingerprint, recorded(relativeOf(rawPath))) &&
        checksum !== undefined && SHA256.test(checksum);
      const rawSha256 = rawFingerprint === undefined
        ? undefined
        : trusted
        ? checksum
        : await sha256Of(rawPath);
      let exclusion: V2ExclusionReason | undefined;
      if (
        pending.has(pendingKey(type.normalized, modelId, dataName, version))
      ) {
        exclusion = "pending_version";
      } else if (rawSha256 === undefined || metadataSha256 === undefined) {
        exclusion = "incomplete_version";
      } else if (metadata === undefined) {
        exclusion = "legacy_metadata";
      } else if (
        metadata.name !== dataName || metadata.version !== version
      ) {
        exclusion = "metadata_name_mismatch";
      }
      versions.push({
        rawPath: relativeOf(rawPath),
        metadataPath: relativeOf(metadataPath),
        rawSha256,
        metadataSha256,
        createdAt: isoOf(metadata?.createdAt),
        tags: metadata?.tags ?? {},
        version,
        ...(exclusion === undefined ? {} : { exclusion }),
      });
    }
    const latestFile = `${
      repository.getDataNameDir(type, modelId, dataName)
    }${SEPARATOR}latest`;
    // an unreadable marker names no version here; latest may still resolve through findByName
    const marker = parseLatestMarker(
      await readLocalMarker(latestFile).catch(() => null),
    );
    return {
      type: type.normalized,
      modelId,
      name: dataName,
      latest: latest?.version,
      ...(typeof marker === "number" ? { latestMarker: marker } : {}),
      latestPath: relativeOf(latestFile),
      versions,
    };
  };
  const inFlight = new Map<number, Promise<[number, V2NameView]>>();
  let next = 0;
  for await (const key of repository.iterateDataNames()) {
    signal.throwIfAborted();
    const id = next++;
    inFlight.set(id, readName(key).then((view) => [id, view]));
    if (inFlight.size >= NAMES_IN_FLIGHT) {
      const [done, view] = await Promise.race(inFlight.values());
      inFlight.delete(done);
      yield view;
    }
  }
  while (inFlight.size > 0) {
    const [done, view] = await Promise.race(inFlight.values());
    inFlight.delete(done);
    yield view;
  }
}
