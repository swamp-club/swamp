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
import { ModelType } from "../../domain/models/model_type.ts";
import type { Namespace } from "../../domain/data/namespace.ts";
import type { UnreadableDataVersion } from "../../domain/data/unreadable_data_version.ts";
import type { CatalogStore, CatalogVersionKey } from "./catalog_store.ts";
import type {
  DataNameKey,
  FileSystemUnifiedDataRepository,
} from "./unified_data_repository.ts";

interface PublishedVersion {
  latest: boolean;
  modelName: string;
}

/**
 * read-only, and no data query runs, so no catalog backfill hides what the scan
 * measures; each reported version is noted so a later read in this process does
 * not warn again
 */
export async function scanUnreadableVersions(
  dataRepo: FileSystemUnifiedDataRepository,
  catalogStore: CatalogStore,
  namespace: Namespace,
): Promise<UnreadableDataVersion[]> {
  const keyOf = (type: string, modelId: string, dataName: string) =>
    `${type}\0${modelId}\0${dataName}`;

  const names = new Map<string, DataNameKey>();
  for await (const name of dataRepo.iterateDataNames()) {
    names.set(keyOf(name.type.normalized, name.modelId, name.dataName), name);
  }
  const rowsByName = new Map<string, CatalogVersionKey[]>();
  const surplus = new Set<string>();
  for (const row of catalogStore.versionKeys(namespace)) {
    const key = keyOf(row.type_normalized, row.model_id, row.data_name);
    if (surplus.has(key)) continue;
    if (!names.has(key)) {
      // a name with no directory on disk is catalog surplus, not unreadable data
      if (
        !await dataRepo.hasDataNameDir(
          row.type_normalized,
          row.model_id,
          row.data_name,
        )
      ) {
        surplus.add(key);
        continue;
      }
      names.set(key, {
        type: ModelType.create(row.type_normalized),
        modelId: row.model_id,
        dataName: row.data_name,
      });
    }
    const rows = rowsByName.get(key);
    if (rows) rows.push(row);
    else rowsByName.set(key, [row]);
  }

  const findings: UnreadableDataVersion[] = [];
  for (const [key, { type, modelId, dataName }] of names) {
    const published = new Map<number, PublishedVersion>();
    for (const row of rowsByName.get(key) ?? []) {
      published.set(row.version, {
        latest: row.is_latest === 1,
        modelName: row.model_name,
      });
    }
    const marker = await dataRepo.latestMarkerState(type, modelId, dataName);
    if (marker.kind === "version" && marker.version > 0) {
      const known = published.get(marker.version);
      published.set(marker.version, {
        latest: true,
        modelName: known?.modelName ?? "",
      });
    }

    let modelName = "";
    const found: Array<
      Omit<UnreadableDataVersion, "modelName" | "readableVersion">
    > = [];
    if (marker.kind === "unreadable") {
      found.push({
        modelType: type.normalized,
        modelId,
        dataName,
        version: null,
        reason: "marker_unreadable",
        latest: true,
        rawSurvives: false,
      });
    }
    for (const version of [...published.keys()].sort((a, b) => a - b)) {
      const { latest, modelName: rowModelName } = published.get(version)!;
      if (modelName === "") modelName = rowModelName;
      const inspection = await dataRepo.inspectVersion(
        type,
        modelId,
        dataName,
        version,
      );
      if (modelName === "" && inspection.modelName !== undefined) {
        modelName = inspection.modelName;
      }
      if (inspection.reason === undefined) continue;
      // Reported here, so a read later in this process does not repeat it.
      dataRepo.noteUnreadableVersionReported(type, modelId, dataName, version);
      found.push({
        modelType: type.normalized,
        modelId,
        dataName,
        version,
        reason: inspection.reason,
        latest,
        rawSurvives: await rawHoldsBytes(
          dataRepo.getPath(type, modelId, dataName, version),
        ),
      });
    }
    if (found.length === 0) continue;

    const readableVersion = await dataRepo.highestReadableVersion(
      type,
      modelId,
      dataName,
    );
    for (const finding of found) {
      findings.push({ ...finding, modelName, readableVersion });
    }
  }

  return findings.sort((a, b) =>
    compare(a.modelType, b.modelType) ||
    compare(a.modelId, b.modelId) ||
    compare(a.dataName, b.dataName) ||
    (a.version ?? 0) - (b.version ?? 0)
  );
}

async function rawHoldsBytes(versionDir: string): Promise<boolean> {
  try {
    const info = await Deno.lstat(join(versionDir, "raw"));
    return info.isFile && info.size > 0;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
