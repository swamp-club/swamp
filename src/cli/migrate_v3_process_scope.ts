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

import { basename, dirname, join, resolve } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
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
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";
import { resolveCustomProvider } from "../infrastructure/persistence/datastore_global_lock.ts";
import { migrationLocatorOf } from "../infrastructure/datastore_v3/migration/migration_locator.ts";

/** a path not created yet resolves through its nearest existing parent */
async function canonical(path: string): Promise<string> {
  const absolute = resolve(path);
  for (let at = absolute, rest = "";;) {
    try {
      return join(await Deno.realPath(at), rest);
    } catch {
      const parent = dirname(at);
      if (parent === at) return absolute;
      rest = join(basename(at), rest);
      at = parent;
    }
  }
}

/** by bucket and prefix alone: a type's aliases must not hide an overlap */
function bucketKey(bucket: unknown, prefix: unknown): string | undefined {
  if (typeof bucket !== "string" || bucket === "") return undefined;
  if (prefix !== undefined && typeof prefix !== "string") return undefined;
  return `bucket|${bucket}|${(prefix ?? "").replace(/^\/+|\/+$/g, "")}`;
}

function placeKey(id: string): string {
  return `place|${id}`;
}

async function configOf(repoDir: string): Promise<DatastoreConfig> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return await resolveDatastoreConfig(marker, undefined, repoDir, {
    claimCache: false,
  });
}

async function keysOf(
  repoDir: string,
  config: DatastoreConfig,
): Promise<string[]> {
  if (isCustomDatastoreConfig(config)) {
    const key = bucketKey(config.config.bucket, config.config.prefix);
    // both forms: another checkout may name the same bucket only by its place
    const place = migrationLocatorOf(
      await resolveCustomProvider(config),
      config.type,
    );
    return [
      ...(key !== undefined ? [key] : []),
      ...(place !== undefined ? [placeKey(place.id)] : []),
    ];
  }
  return [`fs|${await canonical(resolve(repoDir, config.path))}`];
}

/**
 * another repo's datastore from its .swamp.yaml as written: nothing is
 * resolved, installed or evaluated, and what cannot be read is unknown
 */
async function writtenKeysOf(
  repoDir: string,
): Promise<string[] | undefined> {
  try {
    const marker = parseYaml(
      await Deno.readTextFile(join(repoDir, ".swamp.yaml")),
    ) as { datastore?: Record<string, unknown> } | null;
    if (JSON.stringify(marker ?? {}).includes("${{")) return undefined;
    const datastore = marker?.datastore;
    if (datastore === undefined) {
      return [`fs|${await canonical(join(repoDir, ".swamp"))}`];
    }
    if (datastore.type === undefined || datastore.type === "filesystem") {
      const path = datastore.path ?? ".swamp";
      // swamp expands ~ and $VAR with that process's own environment
      if (typeof path !== "string" || /[~$]/.test(path)) return undefined;
      return [`fs|${await canonical(resolve(repoDir, path))}`];
    }
    const config = (datastore.config ?? {}) as Record<string, unknown>;
    const key = bucketKey(
      config.bucket ?? datastore.bucket,
      config.prefix ?? datastore.prefix,
    );
    if (typeof datastore.type !== "string") {
      return key !== undefined ? [key] : undefined;
    }
    // another backend is placed by its extension's locator; a type this
    // process never loaded is not this repo's, so it can share no datastore
    const typeInfo = datastoreTypeRegistry.get(datastore.type);
    if (typeInfo?.createProvider === undefined) {
      return key !== undefined ? [key] : [`type|${datastore.type}`];
    }
    let place: ReturnType<typeof migrationLocatorOf>;
    try {
      place = migrationLocatorOf(
        typeInfo.createProvider(config),
        String(datastore.type),
      );
    } catch {
      place = undefined;
    }
    if (key !== undefined) {
      return place === undefined ? [key] : [key, placeKey(place.id)];
    }
    return place === undefined ? undefined : [placeKey(place.id)];
  } catch {
    return undefined;
  }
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
  const sourceBucket = bucketKey(
    source?.locator?.bucket,
    source?.locator?.prefix,
  );
  if (sourceBucket !== undefined) datastoreKeys.add(sourceBucket);
  if (source?.place !== undefined) datastoreKeys.add(placeKey(source.place.id));
  if (run?.source === undefined && run?.v2Root !== undefined) {
    datastoreKeys.add(`fs|${await canonical(run.v2Root)}`);
  }
  if (datastoreKeys.size === 0) {
    // nothing to compare others against: every process must count
    throw new Error("no datastore key for this repository");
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
    datastoreKeysOf: writtenKeysOf,
  };
}

/**
 * a scan of the swamp processes that can write this repo's datastores, its
 * scope built once for the command
 */
export function scopedSwampScan(
  repoDir: string,
  runId: string,
): () => Promise<ProcessRow[]> {
  let scope: Promise<SwampProcessScope | undefined> | undefined;
  return async () => {
    scope ??= migrationProcessScope(repoDir, runId).catch(() => undefined);
    const rows = await scanForOtherSwampProcesses();
    const built = await scope;
    // without a scope every swamp process counts
    return built === undefined ? rows : await processesInScope(rows, built);
  };
}
