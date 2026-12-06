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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { exists } from "@std/fs";
import { v2StoreFixture } from "./v2_store_fixture.ts";

Deno.test("v2StoreFixture: v2's own writers lay out versions, appends, deletions and a legacy latest symlink", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 20, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 9000, keep: 10 },
    { kind: "append", model: 0, name: 0 },
    { kind: "delete_version", model: 0, name: 0, back: 1 },
    { kind: "save", model: 1, name: 1, bytes: 5, keep: 1 },
    { kind: "save", model: 1, name: 1, bytes: 6, keep: 1 },
    { kind: "gc", model: 1 },
    { kind: "legacy_latest", model: 0, name: 0 },
  ]);
  const name = join(
    store.datastoreRoot,
    "data",
    store.types[0].toDirectoryPath(),
    store.modelIds[0],
    "vpc",
  );
  assert(await exists(join(name, "1", "raw")));
  assertEquals(await exists(join(name, "2")), false, "version 2 deleted");
  assert(await exists(join(name, "3", "metadata.yaml")));
  assertEquals((await Deno.lstat(join(name, "latest"))).isSymlink, true);
  const gced = join(
    store.datastoreRoot,
    "data",
    store.types[1].toDirectoryPath(),
    store.modelIds[1],
    "subnet",
  );
  assertEquals(await exists(join(gced, "1")), false, "GC kept only the last");
  assert(await exists(join(gced, "2", "raw")));
});

Deno.test("v2StoreFixture: holds no catalog connection open between steps, so a cut-over can move .swamp/data on Windows (swamp-club#5453)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  const catalog = join(store.datastoreRoot, "data", "_catalog.db");
  // SQLite removes a WAL database's side files when its last connection closes
  assertEquals(await exists(`${catalog}-wal`), false);
  assertEquals(await exists(`${catalog}-shm`), false);
  await store.apply([{ kind: "save", model: 0, name: 0, bytes: 20, keep: 10 }]);
  assertEquals(await exists(`${catalog}-wal`), false);
  assertEquals(await exists(`${catalog}-shm`), false);
});
