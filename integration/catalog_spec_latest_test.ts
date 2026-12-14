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
import { ensureDir } from "@std/fs";

import { z } from "zod";
import { Data } from "../src/domain/data/data.ts";
import { DataAccessService } from "../src/domain/data/data_access_service.ts";
import type { DefinitionRepository } from "../src/domain/definitions/repositories.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { ResourceOutputSpec } from "../src/domain/models/model.ts";
import {
  createResourceReader,
  createResourceWriter,
} from "../src/domain/models/data_writer.ts";
import type { DataRecord } from "../src/domain/data/data_record.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { computeDefinitionHash } from "../src/domain/models/model_output.ts";

import "../src/domain/models/models.ts";

const MODEL_TYPE = ModelType.create("repro/vm");
const MODEL_ID = "550e8400-e29b-41d4-a716-446655445783";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-spec-latest-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function catalogPath(dir: string): string {
  return join(dir, ".swamp", "data", "_catalog.db");
}

async function openRepo(dir: string) {
  await ensureDir(join(dir, ".swamp", "data"));
  const catalog = new CatalogStore(catalogPath(dir));
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
  );
  const query = new DataQueryService(catalog, dataRepo);
  return { catalog, dataRepo, query };
}

async function item(name: string, specName: string): Promise<Data> {
  return Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource", specName, modelName: "vm" },
    ownerDefinition: {
      definitionHash: await computeDefinitionHash({
        type: "model-method",
        ref: "vm:write",
      }),
      ownerType: "model-method",
      ownerRef: "vm:write",
    },
  });
}

function body(from: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ from }));
}

async function read(
  query: DataQueryService,
  predicate: string,
): Promise<[string, number, boolean, unknown][]> {
  return (await query.query(predicate) as DataRecord[])
    .map((r): [string, number, boolean, unknown] => [
      r.name,
      r.version,
      r.isLatest,
      r.attributes,
    ])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
}

async function writeTwoSpecs(
  dataRepo: FileSystemUnifiedDataRepository,
): Promise<void> {
  await dataRepo.save(
    MODEL_TYPE,
    MODEL_ID,
    await item("x", "metrics"),
    body("metrics"),
  );
  await dataRepo.save(
    MODEL_TYPE,
    MODEL_ID,
    await item("x", "server"),
    body("server"),
  );
  await dataRepo.save(
    MODEL_TYPE,
    MODEL_ID,
    await item("y", "metrics"),
    body("y"),
  );
}

Deno.test("spec latest: each spec of one data name reads its own newest version and content", async () => {
  await withTempDir(async (dir) => {
    const { catalog, dataRepo, query } = await openRepo(dir);
    try {
      catalog.markPopulated();
      await writeTwoSpecs(dataRepo);

      assertEquals(await read(query, 'specName == "metrics"'), [
        ["x", 1, false, { from: "metrics" }],
        ["y", 1, true, { from: "y" }],
      ]);
      assertEquals(
        await read(query, 'modelName == "vm" && specName == "server"'),
        [["x", 2, true, { from: "server" }]],
      );
      assertEquals(await read(query, 'modelName == "vm" && name == "x"'), [
        ["x", 2, true, { from: "server" }],
      ]);
      assertEquals(
        await read(query, 'specName == "metrics" && attributes.from != "y"'),
        [["x", 1, false, { from: "metrics" }]],
      );
    } finally {
      catalog.close();
    }
  });
});

Deno.test("spec latest: a newer version of the spec, then a deletion marker, each replace what the spec reads", async () => {
  await withTempDir(async (dir) => {
    const { catalog, dataRepo, query } = await openRepo(dir);
    try {
      catalog.markPopulated();
      await writeTwoSpecs(dataRepo);
      await dataRepo.save(
        MODEL_TYPE,
        MODEL_ID,
        await item("x", "metrics"),
        body("metrics again"),
      );
      assertEquals(
        await read(query, 'specName == "metrics" && name == "x"'),
        [["x", 3, true, { from: "metrics again" }]],
      );
      assertEquals(await read(query, 'specName == "server"'), [
        ["x", 2, false, { from: "server" }],
      ]);

      const latest = await dataRepo.findByName(MODEL_TYPE, MODEL_ID, "x");
      await dataRepo.save(
        MODEL_TYPE,
        MODEL_ID,
        latest!.withDeletionMarker({ version: latest!.version + 1 }),
        body("deleted"),
      );
      assertEquals(await read(query, 'specName == "server"'), []);
      assertEquals(
        (await read(query, 'specName == "metrics"')).map(([name, version]) => [
          name,
          version,
        ]),
        [["x", 4], ["y", 1]],
      );
    } finally {
      catalog.close();
    }
  });
});

Deno.test("spec latest: a catalog rebuilt from disk reads each spec as the write-through catalog did", async () => {
  await withTempDir(async (dir) => {
    const first = await openRepo(dir);
    let before;
    try {
      first.catalog.markPopulated();
      await writeTwoSpecs(first.dataRepo);
      before = [
        await read(first.query, 'specName == "metrics"'),
        await read(first.query, 'specName == "server"'),
      ];
    } finally {
      first.catalog.close();
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.remove(catalogPath(dir) + suffix).catch(() => {});
    }

    const second = await openRepo(dir);
    try {
      assertEquals([
        await read(second.query, 'specName == "metrics"'),
        await read(second.query, 'specName == "server"'),
      ], before);
    } finally {
      await second.query.backfillsSettled();
      second.catalog.close();
    }
  });
});

const RESOURCES: Record<string, ResourceOutputSpec> = {
  metrics: {
    schema: z.object({ cpu: z.number() }),
    lifetime: "infinite",
    garbageCollection: 10,
  },
  server: {
    schema: z.object({ state: z.string() }),
    lifetime: "infinite",
    garbageCollection: 10,
  },
};

Deno.test("spec latest: two method runs writing different specs to one instance name leave both readable by spec", async () => {
  await withTempDir(async (dir) => {
    const { catalog, dataRepo, query } = await openRepo(dir);
    try {
      catalog.markPopulated();
      const definition = Definition.create({
        id: MODEL_ID,
        name: "vm",
        version: 1,
        tags: {},
        globalArguments: {},
      });
      // one writer is one method execution; a second spec for the name inside
      // one execution is already refused
      const warnings: Record<string, string[]> = {};
      const run = (methodName: string) =>
        createResourceWriter(
          dataRepo,
          MODEL_TYPE,
          MODEL_ID,
          RESOURCES,
          undefined,
          undefined,
          undefined,
          undefined,
          "vm",
          undefined,
          methodName,
          (event) => {
            if (event.type !== "data_spec_change_warning") return;
            (warnings[methodName] ??= []).push(event.message);
          },
        ).writeResource;
      await run("measure")("metrics", "x", { cpu: 42 });
      await run("status")("server", "x", { state: "running" });

      assertEquals(Object.keys(warnings), ["status"]);
      assertEquals(warnings.status.length, 1);
      assertStringIncludes(
        warnings.status[0],
        "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
      );

      assertEquals(
        dataRepo.findSpecLatestForModelSync(MODEL_TYPE, MODEL_ID)
          .map((d) => [d.version, d.tags["specName"]])
          .sort((a, b) => Number(a[0]) - Number(b[0])),
        [[1, "metrics"], [2, "server"]],
      );

      assertEquals(await read(query, 'specName == "metrics"'), [
        ["x", 1, false, { cpu: 42 }],
      ]);
      assertEquals(await read(query, 'specName == "server"'), [
        ["x", 2, true, { state: "running" }],
      ]);

      const access = new DataAccessService(
        {
          findByNameGlobal: () =>
            Promise.resolve({ definition, type: MODEL_TYPE }),
          findAll: () => Promise.resolve([definition]),
          findAllGlobal: () =>
            Promise.resolve([{ definition, type: MODEL_TYPE }]),
        } as unknown as DefinitionRepository,
        dataRepo,
        undefined,
        undefined,
        query,
      );
      assertEquals(
        (await access.readModelData("vm", "metrics")).map((r) => [
          r.version,
          r.attributes,
        ]),
        [[1, { cpu: 42 }]],
      );

      const readResource = createResourceReader(
        dataRepo,
        MODEL_TYPE,
        MODEL_ID,
        undefined,
        undefined,
        RESOURCES,
      );
      assertEquals(await readResource("x"), { state: "running" });
    } finally {
      catalog.close();
    }
  });
});
