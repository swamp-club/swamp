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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  orphanedLogsFindingMessage,
  scanOrphanedLogs,
} from "./orphaned_logs.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import {
  BEHAVIOR_NAME,
  SHELL,
  shellNames,
  writeRun,
} from "./content_ref_pins_test_helpers.ts";

Deno.test("scanOrphanedLogs: reports a log whose result is gone, and only that log", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-orphans-" });
  const catalogStore = new CatalogStore(join(dir, "_catalog.db"));
  try {
    const repo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalogStore,
    );
    const modelId = crypto.randomUUID();
    const names = shellNames();
    await writeRun(repo, names, modelId, "kept");
    await writeRun(repo, names, modelId, "gone");
    assertEquals(await scanOrphanedLogs(repo), []);

    await repo.delete(SHELL, modelId, "result", 2);
    const orphans = await scanOrphanedLogs(repo);

    assertEquals(
      orphans.map((o) => [o.modelId, o.dataName, o.version, o.reason]),
      [[modelId, "log", 2, "mismatched"]],
    );
    assertEquals(orphans[0].modelName, BEHAVIOR_NAME);
    assertStringIncludes(
      orphanedLogsFindingMessage(orphans),
      "my-shell/log v2",
    );
  } finally {
    catalogStore.close();
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("orphanedLogsFindingMessage: passes with no orphans", () => {
  assertStringIncludes(orphanedLogsFindingMessage([]), "still finds it");
});
