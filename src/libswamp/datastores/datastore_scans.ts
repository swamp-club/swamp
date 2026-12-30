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

import { join } from "@std/path";
import type { Namespace } from "../../domain/data/namespace.ts";
import {
  type RenameDamage,
  renameDamageOf,
} from "../../domain/data/rename_damage.ts";
import {
  type DatastoreConfig,
  DEFAULT_DATASTORE_SUBDIRS,
  isCustomDatastoreConfig,
} from "../../domain/datastore/datastore_config.ts";
import { v3RenameTraces } from "../../infrastructure/datastore_v3/stray_rename_markers.ts";
import { staysInCheckout } from "../../infrastructure/persistence/checkout_run_logs.ts";
import { dirHasFiles } from "../../infrastructure/persistence/directory_merge.ts";
import type {
  CatalogDataName,
  CatalogStore,
} from "../../infrastructure/persistence/catalog_store.ts";
import {
  misnamedRenameMarkersIn,
  unindexedVersions,
} from "../../infrastructure/persistence/misnamed_rename_markers.ts";
import type { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import type {
  CatalogCompletenessSummary,
  CatalogShortfall,
  CatalogSurplus,
} from "./doctor_datastores.ts";

/**
 * reads the catalog directly, not via a data query: a query triggers the
 * catalog backfill, which repairs the very condition being measured. Surplus
 * is looked for only where the caller says the disk is authoritative.
 */
export async function compareCatalogToDisk(
  catalogStore: CatalogStore,
  dataRepo: FileSystemUnifiedDataRepository,
  namespace: Namespace,
  options: { surplus: boolean } = { surplus: false },
): Promise<CatalogCompletenessSummary> {
  const diskByType = new Map<string, number>();
  for (const record of await dataRepo.findAllGlobal()) {
    const type = record.modelType.normalized;
    diskByType.set(type, (diskByType.get(type) ?? 0) + 1);
  }
  const catalogByType = catalogStore.latestRowCountsByType(namespace);

  const shortfalls: CatalogShortfall[] = [];
  let diskRecords = 0;
  let catalogRecords = 0;
  for (const [typeNormalized, onDisk] of diskByType) {
    const indexed = catalogByType.get(typeNormalized) ?? 0;
    diskRecords += onDisk;
    catalogRecords += indexed;
    if (indexed < onDisk) {
      shortfalls.push({
        typeNormalized,
        diskRecords: onDisk,
        catalogRecords: indexed,
      });
    }
  }

  const surplus = options.surplus
    ? (await findCatalogSurplus(catalogStore, dataRepo, namespace)).surplus
    : [];
  return { diskRecords, catalogRecords, shortfalls, surplus };
}

/**
 * names this namespace indexes with no name directory on disk, so a name whose
 * metadata is unreadable or missing is never surplus; a pending name belongs to
 * a write in flight
 */
export async function findCatalogSurplus(
  catalogStore: CatalogStore,
  dataRepo: Pick<
    FileSystemUnifiedDataRepository,
    "iterateDataNames" | "hasDataNameDir"
  >,
  namespace: Namespace,
): Promise<{ surplus: CatalogSurplus[]; names: CatalogDataName[] }> {
  const keyOf = (type: string, modelId: string, dataName: string) =>
    `${type}\0${modelId}\0${dataName}`;
  const onDisk = new Set<string>();
  for await (const name of dataRepo.iterateDataNames()) {
    onDisk.add(keyOf(name.type.normalized, name.modelId, name.dataName));
  }
  const byType = new Map<string, CatalogSurplus>();
  const names: CatalogDataName[] = [];
  for (const name of catalogStore.dataNameCounts(namespace)) {
    if (name.pending) continue;
    if (
      onDisk.has(keyOf(name.type_normalized, name.model_id, name.data_name))
    ) {
      continue;
    }
    // the walk skips a model directory whose versions hold neither metadata.yaml nor raw
    if (
      await dataRepo.hasDataNameDir(
        name.type_normalized,
        name.model_id,
        name.data_name,
      )
    ) {
      continue;
    }
    names.push(name);
    const entry = byType.get(name.type_normalized) ??
      { typeNormalized: name.type_normalized, dataNames: 0, catalogRecords: 0 };
    entry.dataNames++;
    entry.catalogRecords += name.rows;
    byType.set(name.type_normalized, entry);
  }
  return { surplus: [...byType.values()], names };
}

/** reads the checkout's read model state, which the caller has caught up */
export async function scanV3RenameDamage(
  repoDir: string,
  namespace: Namespace,
  dataRepo: FileSystemUnifiedDataRepository,
): Promise<RenameDamage[]> {
  const { strays, unfiled } = await v3RenameTraces(repoDir, namespace);
  return renameDamageOf(
    await misnamedRenameMarkersIn(dataRepo, unfiled),
    strays,
  );
}

export async function scanV2RenameDamage(
  dataRepo: FileSystemUnifiedDataRepository,
  catalogStore: CatalogStore,
  namespace: Namespace,
): Promise<RenameDamage[]> {
  return renameDamageOf(
    await misnamedRenameMarkersIn(
      dataRepo,
      await unindexedVersions(dataRepo, catalogStore, namespace),
    ),
    [],
  );
}

export async function findUnmigratedData(
  config: DatastoreConfig,
  repoDir: string,
): Promise<{ unmigrated: boolean; directories: string[] }> {
  if (!config.namespace) return { unmigrated: false, directories: [] };
  const basePath = isCustomDatastoreConfig(config)
    ? config.cachePath || config.datastorePath
    : config.path;
  const stays = staysInCheckout(config, repoDir);
  const directories: string[] = [];
  for (const subdir of DEFAULT_DATASTORE_SUBDIRS) {
    try {
      const held = await dirHasFiles(
        join(basePath, subdir),
        (name) => stays(subdir, name),
      );
      if (held) directories.push(subdir);
    } catch {
      // absent, as it is once migrated
    }
  }
  return { unmigrated: directories.length > 0, directories };
}
