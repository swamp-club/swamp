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
import type { V2NameView } from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import type { FileSystemUnifiedDataRepository } from "../../persistence/unified_data_repository.ts";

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

function isoOf(date: Date | string | undefined): string | undefined {
  if (date === undefined) return undefined;
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? String(date) : parsed.toISOString();
}

/**
 * every v2 data name, its versions, latest, bytes and catalog fields, read
 * through the v2 repository rather than the migration's own walk
 */
export async function* v2NamesFromRepository(
  repository: FileSystemUnifiedDataRepository,
  datastoreRoot: string,
  signal: AbortSignal,
): AsyncIterable<V2NameView> {
  const relativeOf = (path: string) =>
    relative(datastoreRoot, path).split(SEPARATOR).join("/");
  for await (const key of repository.iterateDataNames()) {
    signal.throwIfAborted();
    const { type, modelId, dataName } = key;
    const latest = await repository.findByName(type, modelId, dataName)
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
      const data = await repository.findByName(type, modelId, dataName, version)
        .catch(() => null);
      versions.push({
        rawPath: relativeOf(rawPath),
        metadataPath: relativeOf(metadataPath),
        rawSha256: await sha256Of(rawPath),
        metadataSha256: await sha256Of(metadataPath),
        createdAt: isoOf(data?.createdAt),
        tags: data?.tags ?? {},
        version,
      });
    }
    yield {
      type: type.normalized,
      modelId,
      name: dataName,
      latest: latest?.version,
      latestPath: relativeOf(
        `${
          repository.getDataNameDir(type, modelId, dataName)
        }${SEPARATOR}latest`,
      ),
      versions,
    };
  }
}
