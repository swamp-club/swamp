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

import "../src/domain/models/models.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import {
  requireInitializedRepoUnlocked,
  resolveDatastoreForRepo,
} from "../src/cli/repo_context.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { assertPathEquals } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  EmptyRepoMarkerError,
  RepoMarkerRepository,
} from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { readTree } from "./datastore_v3_read_model_helpers.ts";

await initializeLogging({});

async function assertOpensShared(repoDir: string, shared: string) {
  const { datastoreConfig, engine } = await resolveDatastoreForRepo(repoDir);
  assertEquals(engine, "v3");
  assert(!isCustomDatastoreConfig(datastoreConfig));
  assertPathEquals(datastoreConfig.path, shared);
}

Deno.test("a repo on a shared v3 datastore is refused while its .swamp.yaml is empty, writes nothing, and opens the shared datastore once restored", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-empty-marker-" });
  try {
    const repoDir = join(dir, "repo");
    const shared = join(dir, "shared");
    await ensureDir(join(repoDir, ".swamp"));
    await initializeV3Datastore(shared, "test");
    const markers = new RepoMarkerRepository();
    const repoPath = RepoPath.create(repoDir);
    await markers.write(repoPath, {
      swampVersion: "0.0.0",
      initializedAt: "2026-01-01T00:00:00.000Z",
      repoId: crypto.randomUUID(),
      datastore: { type: "filesystem", path: shared, format: 3 },
    });
    await assertOpensShared(repoDir, shared);

    const markerPath = markers.getMarkerPath(repoPath);
    const saved = await Deno.readTextFile(markerPath);
    await Deno.writeTextFile(markerPath, "");
    const before = await readTree(dir);

    await assertRejects(
      () => requireInitializedRepoUnlocked({ repoDir, outputMode: "json" }),
      EmptyRepoMarkerError,
    );

    assertEquals(await readTree(dir), before);
    await Deno.writeTextFile(markerPath, saved);
    await assertOpensShared(repoDir, shared);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
