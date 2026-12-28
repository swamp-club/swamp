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

import type { MisnamedRenameMarker } from "../../domain/data/rename_damage.ts";
import type { Namespace } from "../../domain/data/namespace.ts";
import { mapBounded } from "./scan_permits.ts";
import type { CatalogStore } from "./catalog_store.ts";
import type {
  DataNameKey,
  FileSystemUnifiedDataRepository,
} from "./unified_data_repository.ts";

const CONCURRENCY = 16;

export interface DataVersionKey extends DataNameKey {
  version: number;
}

/** the versions on disk the catalog has no row for, as it has none for a marker */
export async function unindexedVersions(
  dataRepo: FileSystemUnifiedDataRepository,
  catalogStore: CatalogStore,
  namespace: Namespace,
): Promise<DataVersionKey[]> {
  const keyOf = (type: string, modelId: string, name: string) =>
    `${type}\0${modelId}\0${name}`;
  const indexed = new Map<string, Set<number>>();
  for (const row of catalogStore.versionKeys(namespace)) {
    const key = keyOf(row.type_normalized, row.model_id, row.data_name);
    const versions = indexed.get(key);
    if (versions) versions.add(row.version);
    else indexed.set(key, new Set([row.version]));
  }
  const names = await Array.fromAsync(dataRepo.iterateDataNames());
  const found = await mapBounded(names, CONCURRENCY, async (name) => {
    const { type, modelId, dataName } = name;
    const rows = indexed.get(keyOf(type.normalized, modelId, dataName));
    const versions = await dataRepo.listVersions(type, modelId, dataName);
    return versions.filter((version) => !rows?.has(version))
      .map((version) => ({ type, modelId, dataName, version }));
  });
  return found.flat();
}

export async function misnamedRenameMarkersIn(
  dataRepo: FileSystemUnifiedDataRepository,
  candidates: readonly DataVersionKey[],
): Promise<MisnamedRenameMarker[]> {
  const found = await mapBounded(
    candidates,
    CONCURRENCY,
    async ({ type, modelId, dataName, version }) => {
      // an unreadable version is another check's finding
      const data = await dataRepo.findByName(type, modelId, dataName, version)
        .catch(() => null);
      if (!data?.isRenamed || data.name === dataName) return [];
      return [{
        modelType: type.normalized,
        modelId,
        modelName: data.tags["modelName"] ?? "",
        storedUnder: dataName,
        version,
        metadataName: data.name,
        renamedTo: data.renamedTo!,
      }];
    },
  );
  return found.flat();
}
