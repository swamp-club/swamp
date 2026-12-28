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

import type { DatabaseSync } from "node:sqlite";
import { exists } from "@std/fs";
import { join } from "@std/path";
import type { StrayRenameMarker } from "../../domain/data/rename_damage.ts";
import type { DataMetadata } from "../../domain/data/data_metadata.ts";
import { isRenameMarker } from "../../domain/datastore_v3/catalog_projection.ts";
import { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { DataVersionKey } from "../persistence/misnamed_rename_markers.ts";
import { openGatedDatabase } from "./commits_db_gate.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import { READ_MODEL_STATE_FILE } from "./sqlite_read_model.ts";

export interface V3RenameTraces {
  readonly strays: StrayRenameMarker[];
  /** recorded versions no live version of their name stands for */
  readonly unfiled: DataVersionKey[];
}

/**
 * judged by records, never files: a lazy checkout leaves files it owes
 * unwritten. Reads checkout-local state, so the caller catches it up first
 */
export async function v3RenameTraces(
  repoDir: string,
  namespace: string,
): Promise<V3RenameTraces> {
  const path = join(readModelStateDir(repoDir), READ_MODEL_STATE_FILE);
  if (!await exists(path)) return { strays: [], unfiled: [] };
  const connection = openGatedDatabase(path, { readOnly: true });
  try {
    const { db } = connection;
    // A reader can meet a writer's lock while the WAL index is rebuilt.
    db.exec("PRAGMA busy_timeout=5000");
    const recorded = recordedVersions(db, namespace);
    return {
      strays: straysIn(db, namespace, recorded),
      unfiled: unfiledIn(db, namespace, recorded),
    };
  } finally {
    connection.close();
  }
}

interface RecordedModel {
  readonly type: ModelType;
  /** as its records spell it; a partition key lower-cases it */
  readonly modelId: string;
  readonly versions: Map<string, Set<number>>;
}

/** by partition, what the record keys say is stored */
function recordedVersions(
  db: DatabaseSync,
  namespace: string,
): Map<string, RecordedModel> {
  const models = new Map<string, RecordedModel>();
  const rows = db.prepare(
    "SELECT partition, record_key FROM live_records " +
      "WHERE namespace = ? AND record_key GLOB 'data/*/metadata.yaml'",
  ).all(namespace) as { partition: string; record_key: string }[];
  for (const { partition, record_key } of rows) {
    const [modelId, name, version] = record_key.split("/").slice(-4);
    let model = models.get(partition);
    if (model === undefined) {
      const { identity } = PartitionKey.parse(partition);
      if (identity.kind !== "model") continue;
      const type = ModelType.create(identity.type);
      model = { type, modelId, versions: new Map() };
      models.set(partition, model);
    }
    const versions = model.versions.get(name);
    if (versions) versions.add(Number(version));
    else model.versions.set(name, new Set([Number(version)]));
  }
  return models;
}

function straysIn(
  db: DatabaseSync,
  namespace: string,
  recorded: ReadonlyMap<string, RecordedModel>,
): StrayRenameMarker[] {
  const versionsOf = db.prepare(
    "SELECT version FROM data_versions WHERE namespace = ? AND partition = ? AND name = ?",
  );
  const markers = db.prepare(
    "SELECT partition, name, version, metadata FROM data_versions " +
      "WHERE namespace = ? AND instr(metadata, 'renamedTo') > 0 " +
      "ORDER BY partition, name, version",
  ).all(namespace) as {
    partition: string;
    name: string;
    version: number;
    metadata: string;
  }[];
  const found: StrayRenameMarker[] = [];
  for (const { partition, name, version, metadata: json } of markers) {
    const metadata = JSON.parse(json) as DataMetadata;
    const model = recorded.get(partition);
    // with no record left there is nothing to hide and no id to name it by
    if (model === undefined || !isRenameMarker(metadata)) continue;
    const held = model.versions.get(name);
    if (held?.has(version)) continue;
    const others = (versionsOf.all(namespace, partition, name) as {
      version: number;
    }[]).map((row) => row.version).filter((at) => held?.has(at));
    found.push({
      modelType: model.type.normalized,
      modelId: model.modelId,
      modelName: metadata.tags?.["modelName"] ?? "",
      name,
      version,
      renamedTo: metadata.renamedTo!,
      hides: others.length > 0 && others.every((at) => at < version),
    });
  }
  return found;
}

function unfiledIn(
  db: DatabaseSync,
  namespace: string,
  recorded: ReadonlyMap<string, RecordedModel>,
): DataVersionKey[] {
  const live = db.prepare(
    "SELECT 1 FROM data_versions WHERE namespace = ? AND partition = ? AND name = ? AND version = ?",
  );
  const found: DataVersionKey[] = [];
  for (const [partition, { type, modelId, versions }] of recorded) {
    for (const [dataName, stored] of versions) {
      for (const version of stored) {
        if (live.get(namespace, partition, dataName, version) === undefined) {
          found.push({ type, modelId, dataName, version });
        }
      }
    }
  }
  return found;
}
