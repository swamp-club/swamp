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

import { assertEquals, assertThrows } from "@std/assert";
import { walk } from "@std/fs";
import { fromFileUrl, relative } from "@std/path";
import { createNamespace } from "../src/domain/data/namespace.ts";
import { storageNamespaceOf } from "../src/domain/datastore_v3/chunk_store.ts";
import { REPLICA_NAMESPACE } from "../src/infrastructure/datastore_v3/litestream/replica_bridge.ts";

const SRC = fromFileUrl(new URL("../src/", import.meta.url));
const OWNER = "infrastructure/datastore_v3/litestream/replica_bridge.ts";

// a bridged replica's bytes are referenced by records, not commits, so any other
// reader of this namespace, chunk GC above all, would delete the replica
Deno.test("replica namespace: only the replica bridge names the storage namespace that holds a bridged replica", async () => {
  const naming: string[] = [];
  for await (const entry of walk(SRC, { exts: [".ts"], includeDirs: false })) {
    const path = relative(SRC, entry.path).replaceAll("\\", "/");
    if (path.endsWith("_test.ts") || path === OWNER) continue;
    const source = await Deno.readTextFile(entry.path);
    if (
      source.includes(`"${REPLICA_NAMESPACE}"`) ||
      source.includes("REPLICA_NAMESPACE")
    ) {
      naming.push(path);
    }
  }
  assertEquals(naming, []);
});

Deno.test("replica namespace: no repository namespace maps onto it", () => {
  assertThrows(() => createNamespace(REPLICA_NAMESPACE));
  assertEquals(
    storageNamespaceOf(createNamespace("replica")) === REPLICA_NAMESPACE,
    false,
  );
});
