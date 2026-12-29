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
import type { DatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { findUnmigratedData } from "./datastore_scans.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-datastore-scans-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const CLEAN = { unmigrated: false, directories: [] };

Deno.test("findUnmigratedData: finds the root directories a namespaced datastore still has files in", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(join(dir, "data", "nested"), { recursive: true });
    await Deno.writeTextFile(join(dir, "data", "nested", "raw"), "1");
    // empty, a file and absent: none of these holds records to move
    await Deno.mkdir(join(dir, "outputs"));
    await Deno.writeTextFile(join(dir, "workflow-runs"), "");
    const found = { unmigrated: true, directories: ["data"] };

    const config: DatastoreConfig = { type: "filesystem", path: dir };
    assertEquals(await findUnmigratedData(config), CLEAN);
    assertEquals(
      await findUnmigratedData({ ...config, namespace: "team" }),
      found,
    );

    const elsewhere = join(dir, "elsewhere");
    const bucket = { type: "@test/bucket", config: {}, namespace: "team" };
    assertEquals(
      await findUnmigratedData({ ...bucket, datastorePath: dir }),
      found,
    );
    assertEquals(
      await findUnmigratedData({
        ...bucket,
        datastorePath: elsewhere,
        cachePath: dir,
      }),
      found,
    );
    assertEquals(
      await findUnmigratedData({
        ...bucket,
        datastorePath: dir,
        cachePath: elsewhere,
      }),
      CLEAN,
    );
  });
});
