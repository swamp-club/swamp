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

import { resolve } from "@std/path";
import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
} from "../domain/datastore/datastore_config.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../infrastructure/persistence/repo_marker_repository.ts";
import { readMigrationRun } from "../infrastructure/datastore_v3/migration/migration_runner.ts";
import {
  processesInScope,
  type ProcessRow,
  scanForOtherSwampProcesses,
  type SwampProcessScope,
} from "../infrastructure/datastore_v3/migration/v2_freeze.ts";
import { v3CommitsDbPath } from "../infrastructure/datastore_v3/v3_datastore.ts";
import { v3DatastoreConfigOf } from "../infrastructure/datastore_v3/v3_repo_context.ts";
import { resolveDatastoreConfig } from "./resolve_datastore.ts";

async function canonical(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch {
    return resolve(path);
  }
}

function bucketKey(
  type: string,
  bucket: unknown,
  prefix: unknown,
): string | undefined {
  if (typeof bucket !== "string" || bucket === "") return undefined;
  const trimmed = typeof prefix === "string"
    ? prefix.replace(/^\/+|\/+$/g, "")
    : "";
  return `${type}|${bucket}|${trimmed}`;
}

async function configOf(repoDir: string): Promise<DatastoreConfig> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return await resolveDatastoreConfig(marker, undefined, repoDir);
}

async function keysOf(
  repoDir: string,
  config: DatastoreConfig,
): Promise<string[]> {
  if (isCustomDatastoreConfig(config)) {
    const key = bucketKey(
      config.type,
      config.config.bucket,
      config.config.prefix,
    );
    return key === undefined ? [] : [key];
  }
  return [`fs|${await canonical(resolve(repoDir, config.path))}`];
}

/** this repo, the datastores its run can write, and its own commits database */
export async function migrationProcessScope(
  repoDir: string,
  runId: string,
): Promise<SwampProcessScope> {
  const root = await canonical(repoDir);
  const config = await configOf(root);
  const datastoreKeys = new Set(await keysOf(root, config));
  const run = await readMigrationRun(root, runId).catch(() => undefined);
  const source = run?.source?.identity;
  const sourceKey = source === undefined ? undefined : bucketKey(
    source.datastoreType,
    source.locator?.bucket,
    source.locator?.prefix,
  );
  if (sourceKey !== undefined) datastoreKeys.add(sourceKey);
  if (run?.source === undefined && run?.v2Root !== undefined) {
    datastoreKeys.add(`fs|${await canonical(run.v2Root)}`);
  }
  const ownCommitsDbs = new Set<string>();
  if (config.format === 3) {
    try {
      const location = await v3DatastoreConfigOf(root, config);
      ownCommitsDbs.add(await canonical(v3CommitsDbPath(location.path, root)));
    } catch {
      // without its path, this repo's supervisor counts like any process
    }
  }
  return {
    repoDir: root,
    datastoreKeys,
    ownCommitsDbs,
    async datastoreKeysOf(other) {
      try {
        return await keysOf(other, await configOf(other));
      } catch {
        return undefined;
      }
    },
  };
}

/** the swamp processes that can write this repo's datastores */
export async function scopedSwampScan(
  repoDir: string,
  runId: string,
): Promise<ProcessRow[]> {
  return await processesInScope(
    await scanForOtherSwampProcesses(),
    await migrationProcessScope(repoDir, runId),
  );
}
