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
import { z } from "zod";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { ResourceOutputSpec } from "../src/domain/models/model.ts";
import {
  createResourceReader,
  createResourceWriter,
} from "../src/domain/models/data_writer.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";

const modelType = ModelType.create("test/marker-lag");

const RESOURCES: Record<string, ResourceOutputSpec> = {
  run: {
    schema: z.object({ stage: z.string() }),
    lifetime: "infinite",
    garbageCollection: 10,
  },
};

Deno.test("readResource: a run whose latest marker lags the catalog reads, and writes on, the version data query shows", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-marker-lag-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  try {
    const modelId = crypto.randomUUID();
    // the plain filesystem repository, where the latest marker drives reads
    const repo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
    const { writeResource } = createResourceWriter(
      repo,
      modelType,
      modelId,
      RESOURCES,
    );
    const readResource = createResourceReader(
      repo,
      modelType,
      modelId,
      undefined,
      undefined,
      RESOURCES,
    );
    const query = new DataQueryService(catalog, repo);
    const stageQueried = async () =>
      (await query.query(`modelId == "${modelId}" && name == "run"`, {
        select: "content.stage",
      }))[0];

    await writeResource("run", "run", { stage: "implement" });
    await writeResource("run", "run", { stage: "verify" });
    const nameDir = repo.getDataNameDir(modelType, modelId, "run");
    await Deno.writeTextFile(join(nameDir, "latest"), "1");

    assertEquals(await stageQueried(), "verify");
    assertEquals(await readResource("run"), { stage: "verify" });

    // what a precondition-checked method does: read, compare, write on
    const current = await readResource("run");
    assertEquals(current?.stage, "verify");
    const written = await writeResource("run", "run", { stage: "done" });
    assertEquals(written.version, 3);
    assertEquals(await Deno.readTextFile(join(nameDir, "latest")), "3");
    assertEquals(await stageQueried(), "done");
    assertEquals(await readResource("run"), { stage: "done" });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
