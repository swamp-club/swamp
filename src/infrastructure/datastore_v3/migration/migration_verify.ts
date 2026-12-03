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
import {
  type AfterSwitch,
  compareMigration,
  type MigrationVerdict,
} from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import type { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import type { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import { CatalogStore } from "../../persistence/catalog_store.ts";
import { swampPath } from "../../persistence/paths.ts";
import { FileSystemUnifiedDataRepository } from "../../persistence/unified_data_repository.ts";
import type { SqliteCommitStore } from "../sqlite_commit_store.ts";
import {
  v2NamesFromRepository,
  v2PendingVersions,
} from "./v2_repository_enumerator.ts";
import { v3PartitionsOf } from "./v3_target_inspector.ts";
import { v2RecordsFromRepositories } from "./v2_records_enumerator.ts";
import { compareMaterialised } from "./materialised_compare.ts";

export interface MigrationVerifyInput {
  /** read only through the v2 repositories */
  readonly v2: {
    readonly repoDir: string;
    readonly datastoreRoot: string;
    readonly namespace: string;
  };
  readonly manifest: V2Manifest;
  readonly v3: {
    readonly commitStore: SqliteCommitStore;
    readonly chunkStore: ChunkStore;
    readonly namespace: string;
  };
  /** set in a rehearsal: catch up into this directory and compare trees */
  readonly materialise?: { readonly scratchDir: string };
  readonly signal: AbortSignal;
  /** set after the switch: what later commits touched only shows as notes */
  readonly afterSwitch?: AfterSwitch;
}

/** the migration's verdict on v2, its manifest and the v3 log it built */
export async function verifyMigration(
  input: MigrationVerifyInput,
): Promise<MigrationVerdict> {
  // a catalog of the verifier's own, so v2's is only ever read
  const scratch = await Deno.makeTempDir({ prefix: "swamp-migrate-verify-" });
  const catalog = new CatalogStore(join(scratch, "catalog.db"));
  try {
    const repository = new FileSystemUnifiedDataRepository(
      input.v2.repoDir,
      join(input.v2.datastoreRoot, "data"),
      catalog,
    );
    const pending = v2PendingVersions(
      swampPath(input.v2.repoDir, "data", "_catalog.db"),
    );
    const verdict = await compareMigration(
      {
        manifest: input.manifest,
        v2Names: (signal) =>
          v2NamesFromRepository(
            repository,
            input.v2.datastoreRoot,
            pending,
            signal,
            (path) => input.manifest.get(path)?.fingerprint,
          ),
        v3Partitions: (signal) =>
          v3PartitionsOf(input.v3.commitStore, input.v3.namespace, signal),
        v2Records: (signal) =>
          v2RecordsFromRepositories(
            input.v2.repoDir,
            input.v2.datastoreRoot,
            signal,
          ),
      },
      input.signal,
      undefined,
      input.afterSwitch,
    );
    if (input.materialise === undefined) return verdict;
    const started = performance.now();
    const materialised = await compareMaterialised(
      input.v3.commitStore,
      input.v3.chunkStore,
      input.v3.namespace,
      input.manifest,
      input.materialise.scratchDir,
      input.signal,
    );
    return {
      ...verdict,
      ok: verdict.ok && materialised.mismatches.length === 0,
      mismatches: [...verdict.mismatches, ...materialised.mismatches],
      checked: { ...verdict.checked, "materialised.files": materialised.files },
      durationsMs: {
        ...verdict.durationsMs,
        materialised: Math.round(performance.now() - started),
      },
    };
  } finally {
    catalog.close();
    await Deno.remove(scratch, { recursive: true }).catch(() => {});
  }
}
