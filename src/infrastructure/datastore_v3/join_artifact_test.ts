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

import { assertFalse, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CatalogStore } from "../persistence/catalog_store.ts";
import { writeJoinArtifact } from "./join_snapshot.ts";
import { ReadModelState } from "./read_model_state.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";

const OWNER = "model--command~shell--web";

Deno.test("writeJoinArtifact: a files part that cannot be written fails the artifact, never leaves it waiting", async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-artifact-" }),
  );
  try {
    const commitsDb = join(dir, "commits.db");
    await SqliteCommitStore.open(commitsDb, { follower: true }).close();
    const readModelDb = join(dir, "state.db");
    ReadModelState.open(readModelDb).close();
    const catalogDb = join(dir, "catalog.db");
    new CatalogStore(catalogDb).close();
    const cache = join(dir, "cache");
    await Deno.mkdir(join(cache, "outputs"), { recursive: true });
    const db = new DatabaseSync(readModelDb);
    try {
      for (let i = 0; i < 4; i++) {
        const key = `outputs/o-${i}.yaml`;
        const bytes = new TextEncoder().encode(`o ${i}`);
        await Deno.writeFile(join(cache, key), bytes);
        db.prepare(
          "INSERT INTO materialised_keys (namespace, record_key, owner, mark, present) VALUES ('', ?, ?, 1, 1)",
        ).run(key, OWNER);
        db.prepare(
          "INSERT INTO live_records (namespace, partition, record_key, sha256) VALUES ('', ?, ?, ?)",
        ).run(OWNER, key, createHash("sha256").update(bytes).digest("hex"));
      }
    } finally {
      db.close();
    }
    const artifact = join(dir, "artifact");
    // the compressor's output cannot be opened, before it reads a byte
    await Deno.mkdir(join(artifact, "files.gz"), { recursive: true });
    let guard: ReturnType<typeof setTimeout> | undefined;
    const stuck = new Promise<never>((_, reject) => {
      guard = setTimeout(
        () => reject(new Error("the artifact write never settled")),
        30_000,
      );
    });
    try {
      const error = await assertRejects(() =>
        Promise.race([
          writeJoinArtifact({
            readModelDb,
            catalogDb,
            commitsDb,
            cacheRoot: () => cache,
          }, artifact),
          stuck,
        ]), Error);
      assertFalse(error.message.includes("never settled"), error.message);
    } finally {
      clearTimeout(guard);
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
