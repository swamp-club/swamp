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
import { walk } from "@std/fs";
import type { MigrationMismatch } from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import type { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import type { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import { CatalogStore } from "../../persistence/catalog_store.ts";
import {
  READ_MODEL_STATE_DIR,
  readModelStateDir,
  v3CatalogPath,
} from "../record_path_guard.ts";
import type { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { SqliteReadModel } from "../sqlite_read_model.ts";
import { V3Catalog } from "../v3_catalog.ts";
import { v3CacheRoot } from "../v3_datastore.ts";

export interface MaterialisedCompare {
  readonly mismatches: MigrationMismatch[];
  readonly files: number;
}

/**
 * catches a fresh checkout up from the built log and compares its tree with
 * the manifest both ways: every moved entry is a file with the manifest's
 * bytes, and every file a moved entry
 */
export async function compareMaterialised(
  commitStore: SqliteCommitStore,
  chunkStore: ChunkStore,
  namespace: string,
  manifest: Pick<V2Manifest, "moved">,
  scratchDir: string,
  signal: AbortSignal,
): Promise<MaterialisedCompare> {
  const cacheRoot = v3CacheRoot(scratchDir, namespace);
  await Deno.mkdir(readModelStateDir(scratchDir), { recursive: true });
  const readModel = SqliteReadModel.open({
    commitStore,
    chunkStore,
    cacheRoot: (ns) => v3CacheRoot(scratchDir, ns),
    stateDir: readModelStateDir(scratchDir),
    catalog: new V3Catalog(new CatalogStore(v3CatalogPath(scratchDir))),
    checkout: { namespace, admits: () => true },
  });
  try {
    await readModel.catchUp(signal);
  } finally {
    await readModel.close();
  }
  const mismatches: MigrationMismatch[] = [];
  const expected = new Map<string, string | undefined>();
  for (const entry of manifest.moved()) {
    // the control plane is copied, never committed, so never materialised
    if (entry.moved!.kind === "control_plane") continue;
    expected.set(entry.moved!.key, entry.sha256);
  }
  let files = 0;
  for await (
    const found of walk(cacheRoot, {
      includeDirs: false,
      skip: [new RegExp(`[\\\\/]${READ_MODEL_STATE_DIR}([\\\\/]|$)`)],
    })
  ) {
    signal.throwIfAborted();
    files++;
    const key = relative(cacheRoot, found.path).split(SEPARATOR).join("/");
    const sha256 = createHash("sha256").update(await Deno.readFile(found.path))
      .digest("hex");
    if (!expected.has(key)) {
      mismatches.push({
        check: "materialised",
        key,
        actual: sha256,
        detail: "a materialised file no manifest entry moved",
      });
      continue;
    }
    const want = expected.get(key);
    expected.delete(key);
    if (want !== sha256) {
      mismatches.push({
        check: "materialised",
        key,
        expected: want,
        actual: sha256,
        detail: "the materialised file's bytes are not the moved file's",
      });
    }
  }
  for (const [key, want] of expected) {
    mismatches.push({
      check: "materialised",
      key,
      expected: want,
      detail: "a moved entry the catch-up did not materialise",
    });
  }
  return { mismatches, files };
}
