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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { v2StoreFixture } from "./v2_store_fixture.ts";
import { walkV2Datastore } from "./v2_filesystem_source.ts";
import { buildV3Target } from "./v3_target_builder.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { PartitionKey } from "../../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../../domain/datastore_v3/record_key.ts";

Deno.test("buildV3Target: every live v2 version lands in v3 with v2's bytes, versions and latest", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 70_000, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 30, keep: 10 },
    { kind: "delete_version", model: 0, name: 0, back: 1 },
    { kind: "save", model: 1, name: 2, bytes: 9000, keep: 10 },
    { kind: "append", model: 1, name: 2 },
  ]);
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const stagingDir = join(store.repoDir, "staging");
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest,
    stagingDir,
    signal: AbortSignal.timeout(60_000),
  });
  assertEquals(built.versions, 3);
  const v3 = SqliteCommitStore.open(built.commitsDbPath);
  try {
    for (const entry of manifest.moved()) {
      const sha = await v3.recordSha256(
        "",
        PartitionKey.parse(entry.moved!.partition!),
        RecordKey.create(entry.moved!.key),
      );
      assertEquals(sha, entry.sha256, entry.path);
    }
    const vpc = manifest.moved().find((e) => e.data?.name === "vpc")!;
    const state = await v3.partitionState(
      "",
      PartitionKey.parse(vpc.moved!.partition!),
    );
    assertEquals([...state.versions("vpc")].sort(), [1, 3]);
  } finally {
    await v3.close();
  }
});
